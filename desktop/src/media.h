#pragma once
#include "backend.h"
#include <QDBusAbstractAdaptor>
#include <QWindow>

class Tray : public QObject {
    Q_OBJECT
    Q_CLASSINFO("D-Bus Interface", "org.kde.StatusNotifierItem")
    Q_PROPERTY(QString Category READ category CONSTANT)
    Q_PROPERTY(QString Id READ id CONSTANT)
    Q_PROPERTY(QString Title READ title CONSTANT)
    Q_PROPERTY(QString IconName READ id CONSTANT)
    Q_PROPERTY(QString Status READ status CONSTANT)
    Q_PROPERTY(bool ItemIsMenu READ isMenu CONSTANT)
  public:
    Tray(Backend *backend, QWindow *window);
    QString category() const { return "ApplicationStatus"; }
    QString id() const { return "bloodlet"; }
    QString title() const { return "Bloodlet"; }
    QString status() const { return "Active"; }
    bool isMenu() const { return false; }
  public slots:
    void Activate(int, int);
    void SecondaryActivate(int, int) { b->transport(3); }
    void ContextMenu(int x, int y) { Activate(x, y); }
    void Scroll(int delta, const QString &) { b->setVolume(b->volume() + (delta > 0 ? 5 : -5)); }

  private:
    Backend *b;
    QWindow *window;
};

class MediaRoot : public QDBusAbstractAdaptor {
    Q_OBJECT
    Q_CLASSINFO("D-Bus Interface", "org.mpris.MediaPlayer2")
    Q_PROPERTY(bool CanQuit READ yes CONSTANT)
    Q_PROPERTY(bool CanRaise READ yes CONSTANT)
    Q_PROPERTY(bool HasTrackList READ no CONSTANT)
    Q_PROPERTY(QString Identity READ identity CONSTANT)
    Q_PROPERTY(QString DesktopEntry READ desktop CONSTANT)
    Q_PROPERTY(QStringList SupportedUriSchemes READ empty CONSTANT)
    Q_PROPERTY(QStringList SupportedMimeTypes READ empty CONSTANT)
  public:
    MediaRoot(Backend *b, QWindow *w) : QDBusAbstractAdaptor(b), window(w) {}
    bool yes() const { return true; }
    bool no() const { return false; }
    QString identity() const { return "Bloodlet"; }
    QString desktop() const { return "bloodlet"; }
    QStringList empty() const { return {}; }
  public slots:
    void Raise() {
        window->showNormal();
        window->requestActivate();
    }
    void Quit();

  private:
    QWindow *window;
};

class Media : public QDBusAbstractAdaptor {
    Q_OBJECT
    Q_CLASSINFO("D-Bus Interface", "org.mpris.MediaPlayer2.Player")
    Q_PROPERTY(QString PlaybackStatus READ status)
    Q_PROPERTY(QVariantMap Metadata READ metadata)
    Q_PROPERTY(double Volume READ volume WRITE setVolume)
    Q_PROPERTY(bool CanPlay READ available)
    Q_PROPERTY(bool CanPause READ available)
    Q_PROPERTY(bool CanControl READ available)
    Q_PROPERTY(bool CanSeek READ no)
    Q_PROPERTY(bool CanGoNext READ no)
    Q_PROPERTY(bool CanGoPrevious READ no)
    Q_PROPERTY(double Rate READ rate)
    Q_PROPERTY(double MinimumRate READ rate)
    Q_PROPERTY(double MaximumRate READ rate)
    Q_PROPERTY(qlonglong Position READ position)
  public:
    explicit Media(Backend *backend);
    bool no() const { return false; }
    bool available() const { return b->shown() >= 0; }
    double rate() const { return 1; }
    double volume() const { return b->volume() / 100.; }
    void setVolume(double v);
    qlonglong position() const { return 0; }
    QString status() const;
    QVariantMap metadata() const;
  public slots:
    void Play() { b->transport(2); }
    void Pause() { b->transport(1); }
    void Stop() { Pause(); }
    void PlayPause() { b->transport(3); }
    void Next() {}
    void Previous() {}

  private:
    Backend *b;
    QVariantMap last;
};
