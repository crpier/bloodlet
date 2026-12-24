#include "backend.h"
#include <QDBusConnection>
#include <QDateTime>
#include <QJsonArray>
#include <QJsonDocument>
#include <QNetworkInformation>
#include <QProcess>
#include <QPointer>
#include <QRandomGenerator>
#include <QRegularExpression>
#include <QStandardPaths>
#include <cmath>

Backend::Backend(const QString &path)
    : prefs(path.isEmpty()
                ? QStandardPaths::writableLocation(QStandardPaths::AppConfigLocation) + "/listener.ini"
                : path,
            QSettings::IniFormat) {
    bl_listener_init(&listener, 0, prefs.value("volume", 65).toUInt(), prefs.value("unmuted", 65).toUInt());
    retry.setSingleShot(true);
    connect(&retry, &QTimer::timeout, this, [this] { open(useBrp); });
    clock.setInterval(500);
    connect(&clock, &QTimer::timeout, this, &Backend::tick);
    if (QNetworkInformation::loadDefaultBackend()) {
        connect(QNetworkInformation::instance(), &QNetworkInformation::reachabilityChanged, this,
                [this](QNetworkInformation::Reachability state) {
                    if (state == QNetworkInformation::Reachability::Online && playing() >= 0 && !asleep &&
                        !audio && !fixture) {
                        stopAudio();
                        open(supports[playing()]);
                        watch();
                    }
                });
    }
    QDBusConnection::systemBus().connect("org.freedesktop.login1", "/org/freedesktop/login1",
                                         "org.freedesktop.login1.Manager", "PrepareForSleep", this,
                                         SLOT(suspend(bool)));
}

Backend::~Backend() {
    for (auto *r : feeds)
        r->disconnect(this);
}

void Backend::restore() {
    if (prefs.value("remember").toBool())
        discover(server(), true);
}

// Only the server origin and account name go in settings or command arguments.
// Passwords travel over pipes to the user's Secret Service.
void Backend::keyring(QString operation, QByteArray password) {
    auto *p = new QProcess(this);
    QStringList args{operation};
    if (operation == "store") {
        storing = true;
        args << "--label=Bloodlet";
    }
    args << "--" << "application" << "bloodlet" << "server" << server() << "username" << username();
    auto finish = [this, p, operation, token = generation](bool ok) {
        if (p->property("finished").toBool())
            return;
        p->setProperty("finished", true);
        p->deleteLater();
        if (operation == "store") {
            storing = false;
            if (token != generation) {
                if (ok)
                    keyring("clear");
                else {
                    connecting = false;
                    emit changed();
                }
                return;
            }
        }
        if (token != generation)
            return;
        if (operation == "clear")
            connecting = false;
        if (operation == "lookup") {
            connecting = false;
            if (ok) {
                auto pass = p->readAllStandardOutput();
                if (pass.endsWith('\n'))
                    pass.chop(1);
                if (!pass.isEmpty() && !challenge.isEmpty() && challenge == server())
                    return fetchStations({challenge, {}}, username(), QString::fromUtf8(pass), false, true);
            }
            resuming = false;
        } else if (operation == "store")
            prefs.setValue("remember", ok);
        if (!ok)
            notice = tr("Keyring unavailable. Sign in without saving your password.");
        emit changed();
    };
    connect(p, &QProcess::errorOccurred, this, [finish](QProcess::ProcessError) { finish(false); });
    connect(p, &QProcess::finished, this, [finish](int code, QProcess::ExitStatus status) {
        finish(code == 0 && status == QProcess::NormalExit);
    });
    p->start("/usr/bin/secret-tool", args);
    if (!password.isEmpty())
        p->write(password);
    p->closeWriteChannel();
    QTimer::singleShot(20000, p, [p] {
        if (p->state() != QProcess::NotRunning)
            p->kill();
    });
}

void Backend::connectServer(QString origin) { discover(origin, false); }

void Backend::discover(QString origin, bool restoring) {
    if (connecting || !ids.isEmpty() || !challenge.isEmpty())
        return;
    QUrl url(origin.trimmed(), QUrl::StrictMode);
    bool loopback = url.host() == "127.0.0.1" || url.host() == "::1";
    if (!url.isValid() || url.host().isEmpty() || !url.userInfo().isEmpty() ||
        (url.scheme() != "https" && !(loopback && url.scheme() == "http")) || url.hasQuery() ||
        url.hasFragment() || (!url.path().isEmpty() && url.path() != "/")) {
        notice = tr("Enter an HTTPS server address without a path.");
        emit changed();
        return;
    }
    url.setPath({});
    ++generation;
    resuming = restoring;
    offersLogin = false;
    net.clearAccessCache();
    fetchStations({url.toString(QUrl::FullyEncoded), {}}, {}, {}, false, restoring);
}

void Backend::requestLogin() {
    if (connecting || !offersLogin || !challenge.isEmpty())
        return;
    beginLogin(endpoint.origin, prefs.value("remember").toBool());
    emit changed();
}

void Backend::beginLogin(const QString &origin, bool useKeyring) {
    challenge = origin;
    notice.clear();
    if (useKeyring && challenge == server() && !username().isEmpty()) {
        connecting = true;
        keyring("lookup");
    }
}

void Backend::cancelLogin() {
    if (connecting)
        return;
    challenge.clear();
    notice.clear();
    emit changed();
}

void Backend::signIn(QString user, QString password, bool remember) {
    if (connecting || challenge.isEmpty())
        return;
    if (user.contains(':') || user.isEmpty() || password.isEmpty()) {
        notice = tr("Enter both a username and a password.");
        emit changed();
        return;
    }
    fetchStations({challenge, {}}, user, password, remember);
}

// Credentials can only go to the server that requested them. Keep an existing
// public session intact until an optional account switch succeeds.
void Backend::fetchStations(Endpoint candidate, QString user, QString password, bool remember,
                            bool restoring) {
    if (!user.isEmpty())
        candidate.authorization = "Basic " + (user + ":" + password).toUtf8().toBase64();
    notice.clear();
    connecting = true;
    emit changed();
    auto *reply = candidate.get(net, "/api/stations");
    reply->setReadBufferSize(512001);
    connect(reply, &QNetworkReply::readyRead, reply, [reply] {
        if (reply->bytesAvailable() > 512000)
            reply->abort();
    });
    connect(reply, &QNetworkReply::finished, this,
            [this, reply, candidate, user, password, remember, restoring] {
                reply->deleteLater();
                connecting = false;
                int code = reply->attribute(QNetworkRequest::HttpStatusCodeAttribute).toInt();
                if (code == 401 && user.isEmpty()) {
                    static const QRegularExpression basic(R"((?:^|,)\s*Basic(?:\s|$))",
                                                          QRegularExpression::CaseInsensitiveOption);
                    if (!basic.match(QString::fromLatin1(reply->rawHeader("WWW-Authenticate"))).hasMatch()) {
                        notice = tr("This server requires an unsupported sign-in method.");
                    } else
                        beginLogin(candidate.origin, restoring);
                } else if (code == 401)
                    notice = tr("Sign-in failed. Check your listener login.");
                else if (code == 403)
                    notice = tr("Access denied. Check your account.");
                else if (code == 429)
                    notice = tr("Too many attempts. Try again in a minute.");
                else if (code != 200 || reply->error())
                    notice = tr("Could not reach this Bloodlet server.");
                else if (loadDirectory(reply->readAll(), user.isEmpty())) {
                    endpoint = candidate;
                    if (server() != endpoint.origin || (!restoring && username() != user))
                        prefs.remove("lastStation");
                    if (!restoring)
                        prefs.setValue("remember", false);
                    prefs.setValue("server", endpoint.origin);
                    if (!restoring || !user.isEmpty())
                        prefs.setValue("username", user);
                    if (remember && !user.isEmpty())
                        keyring("store", password.toUtf8());
                    if (!ids.isEmpty()) {
                        // Resolve the saved ID against this session's authorized directory.
                        const int last = ids.indexOf(prefs.value("lastStation").toString());
                        if (resuming && volume() == 0)
                            setVolume(listener.unmuted);
                        const bool autoplay = resuming;
                        resuming = false;
                        select(last < 0 ? 0 : last, autoplay);
                    } else
                        notice = tr("No public stations are available.");
                    if (user.isEmpty())
                        checkOptionalLogin();
                }
                // A Basic challenge may still be waiting on the keyring.
                if (!connecting)
                    resuming = false;
                emit changed();
            });
}

bool Backend::loadDirectory(const QByteArray &list, bool guest) {
    const auto directory = QJsonDocument::fromJson(list);
    static const QRegularExpression slug("^[a-z][a-z0-9-]{0,127}$");
    QStringList newIds, newNames;
    QList<bool> newSupports;
    for (QJsonValue item : directory.array()) {
        auto id = item["id"].toString();
        if (!slug.match(id).hasMatch() || newIds.contains(id))
            continue;
        newIds << id;
        newNames << item["name"].toString(id);
        newSupports << item["brp"].toBool();
    }
    if (!directory.isArray() || (newIds.isEmpty() && !directory.array().isEmpty())) {
        notice = tr("Could not reach this Bloodlet server.");
        return false;
    }
    if (newIds.isEmpty() && !guest) {
        notice = tr("No stations are available for this account.");
        return false;
    }
    resetStations();
    ids = newIds;
    names = newNames;
    supports = newSupports;
    bl_listener_init(&listener, ids.size(), listener.volume, listener.unmuted);
    return true;
}

void Backend::checkOptionalLogin() {
    // A public directory can coexist with restricted stations. This check
    // never delays the public player or triggers a keyring lookup.
    auto *reply = endpoint.get(net, "/api/me");
    reply->setReadBufferSize(8193);
    connect(reply, &QNetworkReply::readyRead, reply, [reply] {
        if (reply->bytesAvailable() > 8192)
            reply->abort();
    });
    connect(reply, &QNetworkReply::finished, this, [this, reply, g = generation] {
        reply->deleteLater();
        if (g != generation || connecting || reply->error() ||
            reply->attribute(QNetworkRequest::HttpStatusCodeAttribute).toInt() != 200)
            return;
        offersLogin = QJsonDocument::fromJson(reply->readAll()).object().value("login").toBool();
        emit changed();
    });
}

void Backend::signOut() {
    if (connecting)
        return;
    const bool clear = !fixture && authenticated() && (storing || prefs.value("remember").toBool());
    if (!fixture) {
        prefs.setValue("remember", false);
        prefs.remove("lastStation");
    }
    resetStations();
    if (clear) {
        connecting = true;
        if (!storing)
            keyring("clear");
    }
    net.clearAccessCache();
    emit changed();
}

void Backend::resetStations() {
    ++generation;
    stopAudio();
    notice.clear();
    challenge.clear();
    offersLogin = false;
    bl_listener_init(&listener, 0, listener.volume, listener.unmuted);
    ids.clear();
    names.clear();
    supports.clear();
    tracks.clear();
    offsets.clear();
    endpoint = {};
    fixture = false;
    watch();
}

void Backend::select(int index, bool tune) {
    if (index < 0 || index >= ids.size())
        return;
    int old = playing();
    bl_route(&listener, index + 1, tune);
    apply(old);
}

void Backend::transport(int action) {
    if (ids.isEmpty())
        return;
    int old = playing();
    bl_transport(&listener, action);
    apply(old);
}

void Backend::apply(int previous) {
    if (playing() != previous) {
        stopAudio();
        notice.clear();
        if (previous >= 0 && playing() >= 0) {
            useBrp = supports[playing()];
            retry.start(250);
        } else if (playing() >= 0)
            open(supports[playing()]);
    }
    watch();
    emit changed();
    emit tick();
}

void Backend::stopAudio() {
    retry.stop();
    audio.reset();
    attempts = 0;
    started = false;
}

void Backend::open(bool brp) {
    if (asleep || fixture || playing() < 0)
        return;
    useBrp = brp;
    audio = std::make_unique<Stream>(endpoint, ids[playing()], brp);
    audio->output.gain = volume() / 100.f;
    connect(audio.get(), &Stream::ready, this, [this] {
        // A preview or failed tune-in must never replace a working station.
        prefs.setValue("lastStation", ids[playing()]);
        started = true;
        attempts = 0;
        notice.clear();
        emit changed();
    });
    connect(
        audio.get(), &Stream::failed, this,
        [this, s = QPointer<Stream>(audio.get())](Stream::Failure reason) {
            if (s && audio.get() == s)
                failed(reason);
        },
        Qt::QueuedConnection);
    audio->start();
}

void Backend::failed(Stream::Failure reason) {
    audio.reset();
    double delay = bl_retry(!useBrp, started, attempts++, QRandomGenerator::global()->generateDouble());
    auto *network = QNetworkInformation::instance();
    if (reason == Stream::Lost && network &&
        network->reachability() == QNetworkInformation::Reachability::Disconnected) {
        // Wait for a network event. Also recover if the platform misses the event.
        useBrp = supports[playing()];
        attempts = 0;
        retry.start(30000);
    } else if (reason == Stream::Lost && delay >= 0) {
        retry.start(int(delay));
    } else if (useBrp && (reason == Stream::Lost || reason == Stream::Unavailable)) {
        attempts = 0;
        started = false;
        open(false);
    } else {
        transport(1);
        if (reason == Stream::Limit)
            notice = tr("Listener limit reached.");
        else if (reason == Stream::Device)
            notice = tr("Audio output interrupted. Check PipeWire and tune in again.");
        else if (reason == Stream::Denied || reason == Stream::Ended)
            notice = tr("Disconnected by the station.");
        else
            notice = tr("Stream unavailable. Tune in to retry.");
    }
    emit changed();
}

void Backend::suspend(bool sleep) {
    if (asleep == sleep)
        return;
    asleep = sleep;
    stopAudio();
    watch();
    if (!sleep && playing() >= 0)
        open(supports[playing()]);
    emit changed();
}

void Backend::setVolume(int value) {
    bl_volume(&listener, std::clamp(value, 0, 100));
    if (audio)
        audio->output.gain = volume() / 100.f;
    if (!fixture) {
        prefs.setValue("volume", listener.volume);
        prefs.setValue("unmuted", listener.unmuted);
    }
    emit changed();
}

void Backend::setVisible(bool value) {
    visible = value;
    if (value && shown() >= 0)
        clock.start();
    else
        clock.stop();
}

void Backend::watch() {
    setVisible(visible);
    for (int i : feeds.keys()) {
        if (!asleep && (i == shown() || i == playing()))
            continue;
        auto *r = feeds.take(i);
        r->disconnect(this);
        r->abort();
        r->deleteLater();
        tracks.remove(i);
        offsets.remove(i);
    }
    if (!fixture && !asleep) {
        for (int i : {shown(), playing()})
            if (i >= 0 && !feeds.contains(i))
                subscribe(i);
    }
    loadCovers();
}

void Backend::subscribe(int i) {
    auto *reply = endpoint.get(net, "/api/stations/" + ids[i] + "/events", {}, 24000);
    feeds.insert(i, reply);
    reply->setReadBufferSize(262144);
    connect(reply, &QNetworkReply::readyRead, this, [this, i, reply] {
        while (reply->canReadLine()) {
            auto line = reply->readLine();
            if (!line.startsWith("data:"))
                continue;
            auto record = QJsonDocument::fromJson(line.mid(5)).object();
            if (record["station"] != ids[i] || !record["track"].isObject())
                continue;
            offsets[i] = record["tick"].toInteger() - qint64(Output::ticks());
            tracks[i] = record;
            if (i == shown())
                loadCovers();
            emit changed();
            emit tick();
        }
        if (reply->bytesAvailable() >= 262144)
            reply->abort();
    });
    connect(reply, &QNetworkReply::finished, this, [this, i, reply] {
        feeds.remove(i);
        reply->deleteLater();
        int status = reply->attribute(QNetworkRequest::HttpStatusCodeAttribute).toInt();
        if (status == 401 || status == 403 || status == 429) {
            if (playing() == i) {
                stopAudio();
                bl_transport(&listener, 1);
            }
            tracks.remove(i);
            offsets.remove(i);
            loadCovers();
            notice = tr("Access denied. Check your account.");
            emit changed();
            return;
        }
        QTimer::singleShot(2500, this, [this, g = generation] {
            if (g == generation)
                watch();
        });
    });
}

void Backend::loadCovers() {
    // Keep only the displayed station's seven visible records. Reuse an
    // upcoming cover as it moves through now playing and into history.
    const auto schedule = tracks.value(shown());
    const auto prefix = "/api/stations/" + ids.value(shown()) + "/art/";
    QStringList paths;
    auto add = [&](const QJsonValue &play) {
        static const QRegularExpression valid(R"(^[a-zA-Z0-9_-]+\z)");
        const auto path = play["track"]["artwork"].toString();
        if (path.startsWith(prefix) && valid.match(path.mid(prefix.size())).hasMatch() && !paths.contains(path))
            paths << path;
    };
    add(schedule);
    for (auto key : {"upcoming", "recent"}) {
        const auto rows = schedule[key].toArray();
        for (int i = 0; i < 3 && i < rows.size(); ++i)
            add(rows.at(i));
    }

    const bool wasLoading = loadingCovers();
    for (const auto &path : coverReplies.keys()) {
        if (paths.contains(path))
            continue;
        auto *reply = coverReplies.take(path);
        reply->disconnect(this);
        reply->abort();
        reply->deleteLater();
    }
    const auto removed = artwork.removeIf([&](QVariantMap::iterator it) { return !paths.contains(it.key()); });
    for (const auto &path : paths)
        if (!artwork.contains(path) && !coverReplies.contains(path))
            fetchCover(path);
    if (removed || wasLoading != loadingCovers())
        emit coversChanged();
}

void Backend::fetchCover(const QString &path) {
    auto *reply = endpoint.get(net, path);
    coverReplies.insert(path, reply);
    reply->setReadBufferSize(2097153);
    connect(reply, &QNetworkReply::readyRead, reply, [reply] {
        if (reply->bytesAvailable() > 2097152)
            reply->abort();
    });
    connect(reply, &QNetworkReply::finished, this, [this, path, reply] {
        coverReplies.remove(path);
        reply->deleteLater();
        auto type = reply->header(QNetworkRequest::ContentTypeHeader).toString();
        if (!reply->error() && reply->attribute(QNetworkRequest::HttpStatusCodeAttribute).toInt() == 200 &&
            (type == "image/webp" || type == "image/png" || type == "image/jpeg"))
            artwork.insert(path, "data:" + type + ";base64," + QString::fromLatin1(reply->readAll().toBase64()));
        emit coversChanged();
    });
}

quint64 Backend::now() const {
    qint64 offset = offsets.value(shown());
    if (shown() == playing() && live() && usingBrp())
        offset = audio->clockOffset();
    return Output::ticks() + offset;
}
int Backend::progress() const {
    auto d = tracks.value(shown());
    return bl_progress(now(), d["start"].toInteger(), d["end"].toInteger());
}
static QString timeText(qint64 ticks) {
    auto seconds = std::max<qint64>(ticks, 0) / 48000;
    return QString("%1:%2").arg(seconds / 60).arg(seconds % 60, 2, 10, QChar('0'));
}
QString Backend::elapsed() const {
    auto d = tracks.value(shown());
    return timeText(std::min<qint64>(now(), d["end"].toInteger()) - d["start"].toInteger());
}
QString Backend::duration() const {
    auto d = tracks.value(shown());
    return timeText(d["end"].toInteger() - d["start"].toInteger());
}

QVariantList Backend::bars(int width, int height, int progress) const {
    const auto levels = QByteArray::fromBase64(
        tracks.value(shown()).value("track").toObject().value("waveform").toString().toLatin1());
    double input[144]{}, out[578]{};
    int bins = levels.size() == 144 ? 144 : 0;
    for (int i = 0; i < bins; i++)
        input[i] = quint8(levels[i]);
    auto n = bl_waveform(input, bins, width, height, progress, out, 578);
    QVariantList result;
    for (unsigned i = 0; i < 2 + 4 * n; i++)
        result << out[i];
    return result;
}

QVariantList Backend::drop(bool active, double ms, double from) const {
    double out[37]{};
    bl_drop(active, ms, from, 1, out, 37);
    QVariantList frame;
    for (auto x : out)
        frame << x;
    return frame;
}

// Offline fixture for offscreen layout tests. It never creates a connection.
void Backend::demo() {
    fixture = true;
    names = {"Solar Flare", "Velvet Current", "Moon Lake", "Late Shift",
             "Slow Orbit",  "Signal Room",    "The Cut"};
    ids = names;
    bl_listener_init(&listener, names.size(), 65, 65);
    auto play = [](const QString &title, int minute) {
        const auto start = QDateTime(QDate(2025, 1, 1), QTime(14, minute));
        return QJsonObject{{"track", QJsonObject{{"title", title}, {"artist", "Wavelength"}}},
                           {"start", start.toMSecsSinceEpoch() * 48}};
    };
    const QJsonArray upcoming{play("Mirror Lake", 34), play("Desert Sun", 38), play("After Rain", 43)};
    const QJsonArray recent{play("Night Bloom", 26), play("Stone Garden", 21), play("Half Light", 17)};
    QByteArray wave;
    for (int i = 0; i < 144; i++)
        wave.append(char(155 + 50 * sin(i * .14) + 45 * cos(i * 4.15)));
    for (int i = 0; i < names.size(); i++) {
        supports << true;
        tracks[i] = {{"track", QJsonObject{{"title", i ? "Long Shadows" : "Violet Horizon"},
                                           {"artist", "Sea of Glass"},
                                           {"album", "Prism Coast"},
                                           {"waveform", QString::fromLatin1(wave.toBase64())}}},
                     {"start", 1000000},
                     {"end", 14000000},
                     {"upcoming", upcoming},
                     {"recent", recent}};
        offsets[i] = qint64(6250000) - qint64(Output::ticks());
    }
    select(0);
}
