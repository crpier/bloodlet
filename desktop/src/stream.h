#pragma once
#include "output.h"
#include "radio.h"
#include <QNetworkAccessManager>
#include <QNetworkReply>
#include <QTimer>
#include <opus/opus.h>
#include <mpg123.h>

struct Endpoint {
    QString origin;
    QByteArray authorization;
    QNetworkReply *get(QNetworkAccessManager &net, const QString &path, const QByteArray &session = {},
                       int timeout = 10000) const;
};

// Each attempt owns its network requests, decoder, timers and device queue.
// Destruction cancels everything before a different station can take over.
class Stream : public QObject {
    Q_OBJECT
  public:
    Stream(Endpoint endpoint, QString station, bool brp);
    ~Stream() override;
    void start();
    Output output;
    const bool brp;
    bool started = false;
    qint64 clockOffset() const { return receiver.offset; }
    enum Failure { Lost, Denied, Unavailable, Device, Limit, Ended };
  signals:
    void ready();
    void failed(Stream::Failure reason);

  private:
    void fail(Failure reason);
    void handle(int code, bool join);
    void control();
    void probe();
    void state(const QByteArray &data);
    void request();
    void decode(QNetworkReply *reply);
    void native();
    void feed(QNetworkReply *reply);
    void accepted();
    Endpoint endpoint;
    QString station;
    bloodlet_Receiver receiver{};
    QNetworkAccessManager net;
    QTimer deadline, ping;
    QByteArray session;
    quint64 pending = 0, tail = 0;
    bool done = false;
    struct _SoupWebsocketConnection *ws = nullptr;
    struct _GCancellable *cancel = nullptr;
    OpusDecoder *opus = nullptr;
    mpg123_handle *mp3 = nullptr;
};
