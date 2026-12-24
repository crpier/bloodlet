#include <libsoup/soup.h>
#include "stream.h"
#include <QJsonDocument>
#include <QJsonObject>
#include <QPointer>
#include <QRegularExpression>
#include <cmath>

QNetworkReply *Endpoint::get(QNetworkAccessManager &net, const QString &path, const QByteArray &session,
                             int timeout) const {
    QNetworkRequest r(QUrl(origin + path));
    r.setAttribute(QNetworkRequest::RedirectPolicyAttribute, QNetworkRequest::ManualRedirectPolicy);
    r.setAttribute(QNetworkRequest::AuthenticationReuseAttribute, QNetworkRequest::Manual);
    r.setAttribute(QNetworkRequest::CookieLoadControlAttribute, QNetworkRequest::Manual);
    r.setAttribute(QNetworkRequest::CookieSaveControlAttribute, QNetworkRequest::Manual);
    r.setTransferTimeout(timeout);
    r.setRawHeader("Accept-Encoding", "identity");
    if (!authorization.isEmpty())
        r.setRawHeader("Authorization", authorization);
    if (!session.isEmpty())
        r.setRawHeader("BRP-Session", session);
    return net.get(r);
}

Stream::Stream(Endpoint ep, QString id, bool useBrp)
    : brp(useBrp), endpoint(std::move(ep)), station(std::move(id)) {
    bl_receiver_init(&receiver);
    connect(&output, &Output::interrupted, this, [this] { fail(Lost); }, Qt::QueuedConnection);
    ping.setSingleShot(true);
    deadline.setSingleShot(true);
    connect(&ping, &QTimer::timeout, this, &Stream::probe);
    connect(&deadline, &QTimer::timeout, this, [this] { fail(Lost); });
    connect(&output, &Output::failed, this, [this] { fail(Device); }, Qt::QueuedConnection);
}

Stream::~Stream() {
    done = true;
    if (cancel) {
        g_cancellable_cancel(cancel);
        g_object_unref(cancel);
    }
    if (ws) {
        g_signal_handlers_disconnect_by_data(ws, this);
        if (soup_websocket_connection_get_state(ws) == SOUP_WEBSOCKET_STATE_OPEN)
            soup_websocket_connection_close(ws, 1000, nullptr);
        g_object_unref(ws);
    }
    if (opus)
        opus_decoder_destroy(opus);
    if (mp3)
        mpg123_delete(mp3);
}

void Stream::start() {
    if (!output.open())
        return fail(Device);
    QTimer::singleShot(4000, this, [this] {
        if (!output.rendered.load())
            fail(Device);
    });
    if (brp)
        control();
    else
        native();
}

void Stream::fail(Failure reason) {
    if (done)
        return;
    done = true;
    emit failed(reason);
}

void Stream::handle(int code, bool joining) {
    switch (bl_failure(joining, code)) {
    case 1:
        fail(code == 429 ? Limit : Denied);
        break;
    case 2:
        fail(Unavailable);
        break;
    default:
        fail(Lost);
    }
}

// Linux Qt uses the GLib event dispatcher. libsoup performs a TLS-verified
// upgrade on that same loop. Native clients can authenticate the upgrade
// directly, without putting a password or ticket in a URL.
void Stream::control() {
    auto *client = soup_session_new();
    auto url = QUrl(endpoint.origin + "/brp/1/" + station + "/control");
    url.setScheme(url.scheme() == "https" ? "wss" : "ws");
    auto *msg = soup_message_new("GET", url.toEncoded().constData());
    if (!msg) {
        g_object_unref(client);
        return fail(Unavailable);
    }
    soup_message_add_flags(msg, SOUP_MESSAGE_NO_REDIRECT);
    if (!endpoint.authorization.isEmpty())
        soup_message_headers_replace(soup_message_get_request_headers(msg), "Authorization",
                                     endpoint.authorization.constData());
    cancel = g_cancellable_new();
    deadline.start(6000);
    soup_session_websocket_connect_async(
        client, msg, endpoint.origin.toUtf8().constData(), nullptr, G_PRIORITY_DEFAULT, cancel,
        [](GObject *object, GAsyncResult *result, gpointer data) {
            std::unique_ptr<QPointer<Stream>> handle(static_cast<QPointer<Stream> *>(data));
            auto *client = SOUP_SESSION(object);
            auto *msg = soup_session_get_async_result_message(client, result);
            int status = msg ? int(soup_message_get_status(msg)) : 0;
            auto *socket = soup_session_websocket_connect_finish(client, result, nullptr);
            Stream *s = handle->data();
            if (!s || s->done) {
                if (socket)
                    g_object_unref(socket);
                return;
            }
            if (!socket)
                return s->handle(status, true);
            s->ws = socket;
            soup_websocket_connection_set_max_incoming_payload_size(socket, 16384);
            g_signal_connect(
                socket, "message",
                G_CALLBACK(+[](SoupWebsocketConnection *, int type, GBytes *bytes, gpointer data) {
                    if (type != SOUP_WEBSOCKET_DATA_TEXT)
                        return;
                    gsize n = 0;
                    auto *p = static_cast<const char *>(g_bytes_get_data(bytes, &n));
                    static_cast<Stream *>(data)->state(QByteArray::fromRawData(p, n));
                }),
                s);
            g_signal_connect(socket, "closed", G_CALLBACK(+[](SoupWebsocketConnection *ws, gpointer data) {
                                 static_cast<Stream *>(data)->handle(
                                     soup_websocket_connection_get_close_code(ws), false);
                             }),
                             s);
            s->probe();
        },
        new QPointer<Stream>(this));
    g_object_unref(msg);
    g_object_unref(client);
}

void Stream::probe() {
    if (done || soup_websocket_connection_get_state(ws) != SOUP_WEBSOCKET_STATE_OPEN)
        return;
    pending = Output::ticks();
    soup_websocket_connection_send_text(ws, QByteArray::number(pending).constData());
    deadline.start(1800);
}

static quint64 number(const QJsonValue &v) {
    auto n = v.toInteger(-1);
    return n >= 0 && n <= 9007199254740991LL ? quint64(n) : UINT64_MAX;
}

void Stream::state(const QByteArray &data) {
    if (done)
        return;
    auto received = Output::ticks();
    auto o = QJsonDocument::fromJson(data).object();
    if (!pending || o["echo"].toString() != QString::number(pending))
        return;
    auto id = o["session"].toString().toLatin1();
    static const QRegularExpression valid("^[a-zA-Z0-9-]{1,128}$");
    auto rev = number(o["rev"]), until = number(o["until"]), arrived = number(o["received"]),
         sent = number(o["sent"]);
    if (o["type"] != "state" || !o["cut"].isNull() || !valid.match(QString::fromLatin1(id)).hasMatch() ||
        rev == UINT64_MAX || until == UINT64_MAX || sent == UINT64_MAX || arrived == UINT64_MAX ||
        (!session.isEmpty() && (session != id || receiver.revision != rev)))
        return fail(Lost);
    auto delay = bl_probe(&receiver, pending, arrived, sent, received, rev, until);
    if (!delay)
        return fail(Lost);
    pending = 0;
    deadline.stop();
    ping.start(delay);
    if (session.isEmpty()) {
        session = id;
        request();
    }
}

void Stream::request() {
    if (done)
        return;
    quint64 now = Output::ticks() + receiver.offset;
    int count = bl_request(&receiver, now);
    if (count < 0)
        return fail(Lost);
    if (!count)
        return QTimer::singleShot(bl_wait(&receiver, now), Qt::PreciseTimer, this, &Stream::request);
    auto path = QString("/brp/1/%1/music?at=%2&rev=%3&count=%4&warm=%5")
                    .arg(station)
                    .arg(quint64(receiver.at))
                    .arg(receiver.revision)
                    .arg(count)
                    .arg(receiver.warm);
    auto *reply = endpoint.get(net, path, session, 3500);
    reply->setReadBufferSize(60001);
    connect(reply, &QNetworkReply::readyRead, this, [reply] {
        if (reply->bytesAvailable() > 60000)
            reply->abort();
    });
    connect(reply, &QNetworkReply::finished, this, [this, reply] {
        reply->deleteLater();
        if (!done)
            decode(reply);
    });
}

void Stream::decode(QNetworkReply *reply) {
    int status = reply->attribute(QNetworkRequest::HttpStatusCodeAttribute).toInt();
    if (status != 200 || reply->error())
        return handle(status, false);
    auto cue = QJsonDocument::fromJson(reply->rawHeader("BRP-Cue")).object();
    for (auto key : {"rev", "start", "samples", "skip", "first", "count", "bytes"})
        if (number(cue[key]) == UINT64_MAX)
            return fail(Lost);
    auto raw = reply->readAll();
    auto count = number(cue["count"]);
    auto action = bl_cue(&receiver, number(cue["rev"]), number(cue["start"]), number(cue["samples"]),
                         number(cue["skip"]), number(cue["first"]), count, number(cue["bytes"]), raw.size());
    if (!action)
        return fail(Lost);
    if (!opus)
        opus = opus_decoder_create(48000, 2, nullptr);
    if (!opus)
        return fail(Unavailable);
    if (action == 2)
        opus_decoder_ctl(opus, OPUS_RESET_STATE);
    std::vector<float> pcm(count * 1920);
    for (quint64 i = 0; i < count; i++) {
        auto *packet = reinterpret_cast<const unsigned char *>(raw.constData()) + i * 400;
        if (opus_decode_float(opus, packet, 400, pcm.data() + i * 1920, 960, 0) != 960)
            return fail(Unavailable);
    }
    double local = Output::ticks();
    if (bl_schedule(&receiver, local + receiver.offset, local / 48000, output.latency.load())) {
        auto skip = std::llround(receiver.from * 48000), frames = std::llround(receiver.length * 48000);
        if (skip < 0 || frames <= 0 || quint64(skip + frames) > count * 960 ||
            !output.enqueue(std::llround(receiver.when * 48000), pcm.data() + skip * 2, frames))
            return fail(Lost);
        accepted();
    }
    request();
}

void Stream::accepted() {
    if (started)
        return;
    started = true;
    emit ready();
}

void Stream::native() {
    mp3 = mpg123_new(nullptr, nullptr);
    if (!mp3)
        return fail(Unavailable);
    mpg123_param(mp3, MPG123_ADD_FLAGS, MPG123_FORCE_STEREO | MPG123_QUIET, 0);
    mpg123_param(mp3, MPG123_FORCE_RATE, 48000, 0);
    mpg123_format_none(mp3);
    mpg123_format(mp3, 48000, MPG123_STEREO, MPG123_ENC_FLOAT_32);
    if (mpg123_open_feed(mp3) != MPG123_OK)
        return fail(Unavailable);
    auto *reply = endpoint.get(net, "/" + station + ".mp3", {}, 7000);
    reply->setReadBufferSize(65536);
    connect(reply, &QNetworkReply::readyRead, this, [this, reply] { feed(reply); });
    connect(reply, &QNetworkReply::finished, this, [this, reply] {
        int status = reply->attribute(QNetworkRequest::HttpStatusCodeAttribute).toInt();
        if (status == 200 && !reply->error())
            fail(Ended);
        else
            handle(status, false);
    });
}

void Stream::feed(QNetworkReply *reply) {
    if (done || reply->attribute(QNetworkRequest::HttpStatusCodeAttribute).toInt() != 200)
        return;
    auto raw = reply->readAll();
    if (mpg123_feed(mp3, reinterpret_cast<const unsigned char *>(raw.constData()), raw.size()) != MPG123_OK)
        return fail(Unavailable);
    float pcm[4096];
    for (;;) {
        size_t bytes = 0;
        int result = mpg123_read(mp3, pcm, sizeof(pcm), &bytes);
        if (result == MPG123_NEW_FORMAT) {
            long rate;
            int channels, format;
            if (mpg123_getformat(mp3, &rate, &channels, &format) != MPG123_OK || rate != 48000 ||
                channels != 2 || format != MPG123_ENC_FLOAT_32)
                return fail(Unavailable);
        }
        if (bytes) {
            auto now = Output::ticks();
            if (tail < now)
                tail = now + 4800;
            if (!output.enqueue(tail, pcm, bytes / 8))
                return fail(Lost);
            tail += bytes / 8;
            accepted();
        }
        if (result == MPG123_NEED_MORE)
            break;
        if (result != MPG123_OK && result != MPG123_NEW_FORMAT)
            return fail(Unavailable);
    }
}
