#include "media.h"
#include <QCoreApplication>
#include <QDBusConnection>
#include <QDBusMessage>
#include <QDBusObjectPath>
#include <QDBusServiceWatcher>
#include <cmath>

Tray::Tray(Backend *backend, QWindow *w) : QObject(backend), b(backend), window(w) {
    auto bus = QDBusConnection::sessionBus();
    QString watcher = "org.kde.StatusNotifierWatcher";
    if (!bus.registerObject("/StatusNotifierItem", this,
                            QDBusConnection::ExportAllProperties | QDBusConnection::ExportAllSlots))
        return;
    auto announce = [bus, watcher] {
        auto msg = QDBusMessage::createMethodCall(watcher, "/StatusNotifierWatcher", watcher,
                                                  "RegisterStatusNotifierItem");
        msg << QString("/StatusNotifierItem");
        bus.send(msg);
    };
    auto *service = new QDBusServiceWatcher(watcher, bus, QDBusServiceWatcher::WatchForRegistration, this);
    connect(service, &QDBusServiceWatcher::serviceRegistered, this, announce);
    announce();
}

void Tray::Activate(int, int) {
    if (window->isActive() && window->isVisible())
        window->hide();
    else {
        window->showNormal();
        window->requestActivate();
    }
}

void MediaRoot::Quit() { QCoreApplication::quit(); }
QString Media::status() const { return !available() ? "Stopped" : b->playing() >= 0 ? "Playing" : "Paused"; }
void Media::setVolume(double v) {
    if (std::isfinite(v))
        b->setVolume(qRound(std::clamp(v, 0., 1.) * 100));
}
QVariantMap Media::metadata() const {
    if (b->playing() < 0)
        return {};
    auto track = b->audible();
    auto station = b->stations().value(b->playing());
    return {{"mpris:trackid", QVariant::fromValue(QDBusObjectPath("/bloodlet/live"))},
            {"xesam:title", track["title"].toString(station)},
            {"xesam:artist", QStringList{track["artist"].toString()}},
            {"xesam:album", station}};
}
Media::Media(Backend *backend) : QDBusAbstractAdaptor(backend), b(backend) {
    connect(b, &Backend::changed, this, [this] {
        QVariantMap props{{"PlaybackStatus", status()}, {"Volume", volume()},
                          {"Metadata", metadata()},     {"CanPlay", available()},
                          {"CanPause", available()},    {"CanControl", available()}};
        if (last == props)
            return;
        last = props;
        auto msg = QDBusMessage::createSignal("/org/mpris/MediaPlayer2", "org.freedesktop.DBus.Properties",
                                              "PropertiesChanged");
        msg << QString("org.mpris.MediaPlayer2.Player") << props << QStringList{};
        QDBusConnection::sessionBus().send(msg);
    });
}
