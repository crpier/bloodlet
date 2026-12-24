#include "stream.h"
#include "backend.h"
#include "media.h"
#include "theme.h"
#include "translator.h"
#include <QDBusConnection>
#include <QQmlApplicationEngine>
#include <QQmlContext>
#include <QQuickStyle>
#include <QQuickWindow>
#include <QTcpServer>
#include <QTcpSocket>
#include <QUrl>
#include <QQuickItem>
#include <ctime>
#include <QtTest>

class Playback : public QObject {
    Q_OBJECT
    const QString origin = qEnvironmentVariable("BLOODLET_STAGING_ORIGIN");
    bool hasStagingOrigin() const {
        const QUrl url(origin, QUrl::StrictMode);
        return url.isValid() && url.scheme() == "https" && !url.host().isEmpty() &&
               !origin.contains('@') && origin == "https://" + url.authority();
    }

    void command(QString action) {
        QProcess p;
        p.start("busctl", {"--user", "call", "org.mpris.MediaPlayer2.bloodletTest", "/org/mpris/MediaPlayer2",
                           "org.mpris.MediaPlayer2.Player", action});
        QTRY_COMPARE_WITH_TIMEOUT(p.state(), QProcess::NotRunning, 3000);
        QCOMPARE(p.exitCode(), 0);
    }

    void measure() {
        QEventLoop loop;
        QTimer::singleShot(8000, Qt::PreciseTimer, &loop, &QEventLoop::quit);
        auto start = std::clock();
        loop.exec();
        qInfo() << "CPU % of one core:" << (std::clock() - start) * 100.0 / CLOCKS_PER_SEC / 8;
        QFile mem("/proc/self/smaps_rollup");
        if (mem.open(QIODevice::ReadOnly)) {
            for (auto line : mem.readAll().split('\n'))
                if (line.startsWith("Rss:") || line.startsWith("Pss:") || line.startsWith("Private_Dirty:"))
                    qInfo() << line;
        }
    }
  private slots:
    void listener() {
        QVERIFY2(hasStagingOrigin(), "Set BLOODLET_STAGING_ORIGIN to an HTTPS origin without a trailing slash");
        QTemporaryDir dir;
        const auto path = dir.filePath("test.ini");
        const auto password = qgetenv("STAGING_LISTENER");
        QVERIFY(!password.isEmpty());
        Backend b(path);
        QQuickStyle::setStyle("Material");
        Theme theme(dir.path());
        Translator translator(dir.filePath("language"));
        QQmlApplicationEngine engine;
        QSignalSpy warnings(&engine, &QQmlEngine::warnings);
        engine.rootContext()->setContextProperty("backend", &b);
        engine.rootContext()->setContextProperty("theme", &theme);
        engine.rootContext()->setContextProperty("translator", &translator);
        engine.load(QUrl("qrc:/Main.qml"));
        QVERIFY(!engine.rootObjects().isEmpty());
        auto *window = qobject_cast<QQuickWindow *>(engine.rootObjects().first());
        QVERIFY(window);
        auto bus = QDBusConnection::sessionBus();
        Media media(&b);
        MediaRoot root(&b, window);
        Tray tray(&b, window);
        QVERIFY(bus.registerService("org.mpris.MediaPlayer2.bloodletTest"));
        QVERIFY(bus.registerObject("/org/mpris/MediaPlayer2", &b, QDBusConnection::ExportAdaptors));
        b.setVolume(0);
        const auto address = window->findChild<QObject *>("server");
        QVERIFY(address);
        QVERIFY(!window->findChild<QObject *>("password"));
        address->setProperty("text", origin);
        QVERIFY(QMetaObject::invokeMethod(address, "accepted"));
        QTRY_VERIFY_WITH_TIMEOUT(!b.busy(), 13000);
        QVERIFY2(!b.loginServer().isEmpty(), qPrintable(b.message()));
        const auto login = window->findChild<QObject *>("username");
        const auto secret = window->findChild<QObject *>("password");
        QVERIFY(login && secret);
        login->setProperty("text", "listener");
        secret->setProperty("text", QString::fromUtf8(password));
        QVERIFY(QMetaObject::invokeMethod(secret, "accepted"));
        QTRY_VERIFY_WITH_TIMEOUT(!b.busy(), 13000);
        QVERIFY2(b.shown() == 0, qPrintable(b.message()));
        QCOMPARE(b.playing(), -1);
        QTRY_VERIFY_WITH_TIMEOUT(b.data().contains("track"), 7000);
        auto start = b.data()["start"].toLongLong();
        command("Play");
        QTRY_VERIFY_WITH_TIMEOUT(b.live(), 9000);
        QCOMPARE(QSettings(path, QSettings::IniFormat).value("lastStation").toString(), "signal-check");
        QVERIFY(b.usingBrp());
        QCOMPARE(media.status(), "Playing");
        QCOMPARE(media.metadata()["xesam:album"].toString(), "Signal check");
        QTRY_VERIFY_WITH_TIMEOUT(b.data()["start"].toLongLong() > start, 14000);
        measure();
        QVERIFY(b.live() && b.usingBrp());
        command("Pause");
        QCOMPARE(b.playing(), -1);
        QTest::qWait(500);
        command("PlayPause");
        QTRY_VERIFY_WITH_TIMEOUT(b.live(), 9000);
        QVERIFY(b.usingBrp());
        window->hide();
        measure();
        QVERIFY(b.live() && b.usingBrp());
        b.suspend(true);
        QVERIFY(!b.live());
        QTest::qWait(500);
        b.suspend(false);
        QTRY_VERIFY_WITH_TIMEOUT(b.live(), 9000);
        QVERIFY(b.usingBrp());
        b.signOut();
        QCOMPARE(media.status(), "Stopped");
        QTest::qWait(500);
        QFile file(path);
        QVERIFY(file.open(QIODevice::ReadOnly));
        auto text = file.readAll();
        QVERIFY(!text.contains(password));
        QVERIFY(!text.contains(("listener:" + password).toBase64()));
        QCOMPARE(warnings.count(), 0);
    }
    void fallback_data() {
        QTest::addColumn<int>("code");
        QTest::newRow("companion unavailable") << 404;
        QTest::newRow("denied") << 403;
        QTest::newRow("listener limit") << 429;
    }
    void fallback() {
        QFETCH(int, code);
        QTemporaryDir dir;
        QTcpServer server;
        QVERIFY(server.listen(QHostAddress::LocalHost));
        int upgrades = 0, streams = 0;
        connect(&server, &QTcpServer::newConnection, this, [&] {
            auto *socket = server.nextPendingConnection();
            connect(socket, &QTcpSocket::readyRead, socket, [&, socket] {
                if (!socket->peek(16384).contains("\r\n\r\n"))
                    return;
                auto path = socket->readAll().split(' ').value(1);
                if (path == "/api/stations") {
                    socket->write("HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n"
                                  "[{\"id\":\"test\",\"name\":\"Test\",\"brp\":true}]");
                } else if (path.endsWith("/events")) {
                    socket->write("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n"
                                  "data: {\"station\":\"test\",\"tick\":8,\"track\":{\"title\":\"A\","
                                  "\"artwork\":\"/api/stations/test/art/one\"}}\n\n");
                    return;
                } else if (path.endsWith("/art/one")) {
                    socket->write("HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nConnection: close\r\n\r\n");
                    QImage img(2, 2, QImage::Format_RGB32);
                    img.fill(Qt::red);
                    img.save(socket, "PNG");
                } else {
                    if (path.endsWith("/control"))
                        ++upgrades;
                    if (path == "/test.mp3")
                        ++streams;
                    socket->write("HTTP/1.1 " + QByteArray::number(path.endsWith("/control") ? code : 403) +
                                  " Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                }
                socket->disconnectFromHost();
            });
        });
        Backend b(dir.filePath("test.ini"));
        b.connectServer("http://127.0.0.1:" + QString::number(server.serverPort()));
        QTRY_COMPARE(b.shown(), 0);
        QTRY_VERIFY(b.covers().value("/api/stations/test/art/one").toString().startsWith("data:image/png;base64,"));
        b.select(0);
        QTRY_COMPARE_WITH_TIMEOUT(b.playing(), -1, 6000);
        QCOMPARE(upgrades, 1);
        QCOMPARE(streams, code == 404 ? 1 : 0);
    }
    void staging_data() {
        QTest::addColumn<bool>("brp");
        QTest::newRow("BRP") << true;
        QTest::newRow("MP3") << false;
    }
    void staging() {
        QFETCH(bool, brp);
        QVERIFY2(hasStagingOrigin(), "Set BLOODLET_STAGING_ORIGIN to an HTTPS origin without a trailing slash");
        auto pw = qgetenv("STAGING_LISTENER");
        QVERIFY(!pw.isEmpty());
        Endpoint ep{origin, "Basic " + ("listener:" + pw).toBase64()};
        Stream s(ep, "signal-check", brp);
        s.output.gain = 0;
        QSignalSpy failure(&s, &Stream::failed);
        s.start();
        QTRY_VERIFY_WITH_TIMEOUT(s.started || !failure.isEmpty(), 15000);
        if (!failure.isEmpty())
            qWarning() << failure.first();
        QVERIFY(s.started);
        auto start = s.output.rendered.load();
        auto delivered = s.output.delivered.load();
        QTRY_VERIFY_WITH_TIMEOUT(s.output.rendered.load() > start + 48000 * 12 || !failure.isEmpty(), 16000);
        if (!failure.isEmpty())
            qWarning() << failure.first();
        QVERIFY(failure.isEmpty());
        auto frames = s.output.delivered.load() - delivered;
        qInfo() << "Seconds of decoded frames delivered:" << frames / 48000.;
        QVERIFY(frames >= 48000 * 11);
        if (brp)
            QVERIFY(s.clockOffset() > 0);
    }
};
QTEST_MAIN(Playback)
#include "playback.moc"
