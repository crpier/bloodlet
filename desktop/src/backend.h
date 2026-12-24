#pragma once
#include "stream.h"
#include <QJsonObject>
#include <QSettings>
#include <QVariantList>

class Backend : public QObject {
    Q_OBJECT
    Q_PROPERTY(QString server READ server NOTIFY changed)
    Q_PROPERTY(QString username READ username NOTIFY changed)
    Q_PROPERTY(QString loginServer READ loginServer NOTIFY changed)
    Q_PROPERTY(bool optionalLogin READ optionalLogin NOTIFY changed)
    Q_PROPERTY(bool authenticated READ authenticated NOTIFY changed)
    Q_PROPERTY(bool busy READ busy NOTIFY changed)
    Q_PROPERTY(bool restoring READ restoring NOTIFY changed)
    Q_PROPERTY(QString message READ message NOTIFY changed)
    Q_PROPERTY(QStringList stations READ stations NOTIFY changed)
    Q_PROPERTY(int shown READ shown NOTIFY changed)
    Q_PROPERTY(int playing READ playing NOTIFY changed)
    Q_PROPERTY(bool live READ live NOTIFY changed)
    Q_PROPERTY(int volume READ volume NOTIFY changed)
    Q_PROPERTY(QVariantMap data READ data NOTIFY changed)
    Q_PROPERTY(QVariantMap covers READ covers NOTIFY coversChanged)
    Q_PROPERTY(bool loadingCovers READ loadingCovers NOTIFY coversChanged)
    Q_PROPERTY(int progress READ progress NOTIFY tick)
    Q_PROPERTY(QString elapsed READ elapsed NOTIFY tick)
    Q_PROPERTY(QString duration READ duration NOTIFY changed)
  public:
    explicit Backend(const QString &path = {});
    ~Backend() override;
    QString server() const { return prefs.value("server").toString(); }
    QString username() const { return prefs.value("username").toString(); }
    QString loginServer() const { return challenge; }
    bool optionalLogin() const { return offersLogin; }
    bool authenticated() const { return fixture || !endpoint.authorization.isEmpty(); }
    QString message() const { return notice; }
    bool busy() const { return connecting; }
    bool restoring() const { return resuming; }
    QStringList stations() const { return names; }
    int shown() const { return int(listener.shown) - 1; }
    int playing() const { return int(listener.playing) - 1; }
    int volume() const { return listener.volume; }
    bool live() const { return (fixture && playing() >= 0) || (audio && audio->started); }
    bool usingBrp() const { return audio && audio->brp; }
    QVariantMap data() const { return tracks.value(shown()).toVariantMap(); }
    QJsonObject audible() const { return tracks.value(playing())["track"].toObject(); }
    QVariantMap covers() const { return artwork; }
    bool loadingCovers() const { return !coverReplies.isEmpty(); }
    int progress() const;
    QString elapsed() const;
    QString duration() const;
    void restore();
    void demo();
    Q_INVOKABLE void connectServer(QString origin);
    Q_INVOKABLE void requestLogin();
    Q_INVOKABLE void cancelLogin();
    Q_INVOKABLE void signIn(QString user, QString password, bool remember);
    Q_INVOKABLE void signOut();
    Q_INVOKABLE void select(int index, bool tune = true);
    Q_INVOKABLE void transport(int action);
    Q_INVOKABLE void setVolume(int value);
    Q_INVOKABLE void setVisible(bool visible);
    Q_INVOKABLE QVariantList bars(int width, int height, int progress) const;
    Q_INVOKABLE QVariantList drop(bool active, double ms, double from) const;
  public slots:
    void suspend(bool asleep);
  signals:
    void changed();
    void coversChanged();
    void tick();

  private:
    void keyring(QString operation, QByteArray password = {});
    void discover(QString origin, bool restoring);
    void beginLogin(const QString &origin, bool useKeyring);
    bool loadDirectory(const QByteArray &list, bool guest);
    void fetchStations(Endpoint candidate, QString user = {}, QString password = {}, bool remember = false,
                       bool restoring = false);
    void checkOptionalLogin();
    void resetStations();
    void apply(int previous);
    void open(bool brp);
    void failed(Stream::Failure reason);
    void stopAudio();
    void watch();
    void subscribe(int index);
    void loadCovers();
    void fetchCover(const QString &path);
    quint64 now() const;
    QSettings prefs;
    QNetworkAccessManager net;
    Endpoint endpoint;
    bloodlet_Listener listener{};
    QStringList ids, names;
    QList<bool> supports;
    QHash<int, QNetworkReply *> feeds;
    QHash<QString, QNetworkReply *> coverReplies;
    QVariantMap artwork;
    QHash<int, QJsonObject> tracks;
    QHash<int, qint64> offsets;
    QString notice, challenge;
    bool offersLogin = false;
    bool resuming = false;
    bool connecting = false, visible = true, asleep = false, fixture = false;
    bool storing = false;
    std::unique_ptr<Stream> audio;
    QTimer retry, clock;
    int attempts = 0, generation = 0;
    bool useBrp = false, started = false;
};
