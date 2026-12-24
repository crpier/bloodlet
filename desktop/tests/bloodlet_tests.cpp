#include <QBuffer>
#include <QDir>
#include <QFile>
#include <QJsonDocument>
#include <QJsonObject>
#include <QLocalServer>
#include <QLocalSocket>
#include <QQmlApplicationEngine>
#include <QQmlContext>
#include <QQuickItem>
#include <QQuickStyle>
#include <QQuickWindow>
#include <QRegularExpression>
#include <QTemporaryDir>
#include <QTcpServer>
#include <QTcpSocket>
#include <QtTest>

#include "backend.h"
#include "theme.h"
#include "translator.h"

namespace {

class Directory : public QTcpServer {
  public:
    QByteArray response = "401 Unauthorized\r\nWWW-Authenticate: Basic realm=\"Bloodlet\"";
    QByteArray publicStations = R"([{"id":"public","name":"Public"}])";
    bool mixed = false;
    QList<QByteArray> requests;
    QList<QByteArray> artRequests;
    QPointer<QTcpSocket> events;
    Directory() {
        connect(this, &QTcpServer::newConnection, this, [this] {
            auto *socket = nextPendingConnection();
            connect(socket, &QTcpSocket::readyRead, socket, [this, socket] {
                if (!socket->peek(16384).contains("\r\n\r\n"))
                    return;
                auto request = socket->readAll();
                auto path = request.split(' ').value(1);
                QByteArray status = "200 OK", body;
                if (path == "/api/stations") {
                    requests << request;
                    if (request.contains("Authorization: Basic " + QByteArray("guest:test").toBase64()))
                        body = R"([{"id":"members","name":"Members"}])";
                    else if (response == "200 OK")
                        body = publicStations;
                    else
                        status = response;
                } else if (path == "/api/me") {
                    body = mixed ? R"({"login":true})" : R"({"login":false})";
                } else if (path.contains("/art/")) {
                    artRequests << path;
                    if (response != "200 OK" &&
                        !request.contains("Authorization: Basic " + QByteArray("guest:test").toBase64()))
                        status = "401 Unauthorized";
                    else {
                        QImage image(16, 16, QImage::Format_RGB32);
                        image.fill(QColor::fromHsv(path.back() * 47 % 360, 170, 200));
                        QBuffer buffer(&body);
                        buffer.open(QIODevice::WriteOnly);
                        image.save(&buffer, "PNG");
                        status += "\r\nContent-Type: image/png";
                    }
                } else {
                    events = socket;
                    socket->write("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n: ready\n\n");
                    return;
                }
                socket->write("HTTP/1.1 " + status + "\r\nConnection: close\r\nContent-Length: " +
                              QByteArray::number(body.size()) + "\r\n\r\n" + body);
                socket->disconnectFromHost();
            });
        });
    }
    QString origin() const { return "http://127.0.0.1:" + QString::number(serverPort()); }
};

bool write(const QString &path, const QByteArray &contents) {
    QFile file(path);
    return file.open(QIODevice::WriteOnly) && file.write(contents) == contents.size();
}

int lines(const QString &path) {
    QFile file(path);
    return file.open(QIODevice::ReadOnly) ? file.readAll().count('\n') : 0;
}

// The window's item with this objectName. What a Repeater, ListView or Loader
// makes isn't a QObject child of the window, so findChild never finds it; walk
// the items instead. Popups aren't items: find those with findChild.
QQuickItem *item(QQuickItem *from, const QString &name) {
    for (auto *child : from->childItems()) {
        if (child->objectName() == name)
            return child;
        if (auto *found = item(child, name))
            return found;
    }
    return nullptr;
}

// A hyprctl that answers with response.json beside it and counts its calls.
QString fakeHyprctl(const QString &directory) {
    const QString command = directory + "/hyprctl";
    write(command, "#!/bin/bash\necho >> '" + directory.toUtf8() + "/calls'\ncat '" + directory.toUtf8() +
                       "/response.json'\n");
    QFile::setPermissions(command, QFile::ReadOwner | QFile::WriteOwner | QFile::ExeOwner);
    return command;
}

QJsonObject readCatalog(const QString &path) {
    QFile file(path);
    return file.open(QIODevice::ReadOnly) ? QJsonDocument::fromJson(file.readAll()).object() : QJsonObject();
}

// The placeholders in a text, sorted: %1 to %99, and the count (%n, %Ln).
QStringList placeholders(const QString &text) {
    static const QRegularExpression placeholder("%L?(?:[1-9][0-9]?|n)");
    QStringList found;
    for (auto it = placeholder.globalMatch(text); it.hasNext();)
        found << it.next().captured();
    found.sort();
    return found;
}

// Every text the sources hand to qsTr() or tr(), and whether a call passes it
// a count. It walks the code a token at a time, so a string never hides a
// comment or the other way round, C++'s adjacent literals join, and QML's
// single quotes count. A text that isn't a literal can't be in a catalog.
QMap<QString, bool> translatables(const QString &folder, QStringList *problems) {
    QMap<QString, bool> found;
    for (const QFileInfo &info : QDir(folder).entryInfoList({"*.qml", "*.js", "*.cpp", "*.h"}, QDir::Files)) {
        QFile file(info.filePath());
        if (!file.open(QIODevice::ReadOnly))
            continue;
        const QString code = QString::fromUtf8(file.readAll());
        qsizetype i = 0;
        auto literal = [&](QString *text) {
            const QChar quote = code[i++];
            for (; i < code.size() && code[i] != quote; ++i) {
                if (code[i] == '\\' && i + 1 < code.size()) {
                    const QChar escaped = code[++i];
                    const int digits = escaped == 'u' ? 4 : escaped == 'x' ? 2 : 0;
                    bool hex = false;
                    const ushort unit = code.mid(i + 1, digits).toUShort(&hex, 16);
                    if (digits && hex) {
                        *text += QChar(unit);
                        i += digits;
                    } else {
                        *text += escaped == 'n' ? QChar('\n') : escaped == 't' ? QChar('\t') : escaped;
                    }
                } else {
                    *text += code[i];
                }
            }
            ++i;
        };
        auto skipSpace = [&] {
            while (i < code.size() && code[i].isSpace())
                ++i;
        };
        while (i < code.size()) {
            const QChar c = code[i];
            if (code.mid(i, 2) == "//") {
                i = code.indexOf('\n', i);
                if (i < 0)
                    break;
            } else if (code.mid(i, 2) == "/*") {
                i = code.indexOf("*/", i + 2);
                if (i < 0)
                    break;
                i += 2;
            } else if (c == '"' || c == '\'') {
                QString skipped;
                literal(&skipped);
            } else if (c.isLetter() || c == '_') {
                const qsizetype start = i;
                while (i < code.size() && (code[i].isLetterOrNumber() || code[i] == '_'))
                    ++i;
                const QString word = code.mid(start, i - start);
                skipSpace();
                if ((word != "qsTr" && word != "tr") || i >= code.size() || code[i] != '(')
                    continue;
                ++i;
                skipSpace();
                if (i >= code.size() || (code[i] != '"' && code[i] != '\'')) {
                    *problems << info.fileName() + ": not a literal: " + code.mid(start, 40);
                    continue;
                }
                QString text;
                do {
                    literal(&text);
                    skipSpace();
                } while (i < code.size() && code[i] == '"');
                // The arguments after the text, to the call's closing parenthesis.
                int depth = 0, commas = 0;
                while (i < code.size()) {
                    const QChar d = code[i];
                    if (d == '"' || d == '\'') {
                        QString skipped;
                        literal(&skipped);
                        continue;
                    }
                    if (d == '(' || d == '[' || d == '{')
                        ++depth;
                    else if ((d == ')' || d == ']' || d == '}') && depth-- == 0)
                        break;
                    else if (d == ',' && depth == 0)
                        ++commas;
                    ++i;
                }
                found[text] = found.value(text) || commas >= 2;
            } else {
                ++i;
            }
        }
    }
    return found;
}

} // namespace

class BloodletTests : public QObject {
    Q_OBJECT

  private slots:
    void initTestCase() { QQuickStyle::setStyle("Material"); }

    void listenerState() {
        QTemporaryDir dir;
        Backend b(dir.filePath("test.ini"));
        b.connectServer("http://server.invalid");
        QVERIFY(!b.busy() && !b.message().isEmpty());
        b.connectServer("https://example.org/other");
        QVERIFY(!b.busy());
        b.demo();
        QCOMPARE(b.playing(), 0);
        b.select(1);
        QCOMPARE(b.playing(), 0);
        QCOMPARE(b.shown(), 1);
        b.transport(1);
        QCOMPARE(b.playing(), -1);
        b.transport(2);
        QCOMPARE(b.playing(), 0);
        b.transport(0);
        QCOMPARE(b.playing(), 1);
        QCOMPARE(b.bars(576, 60, 5000).size(), 578);
        b.signOut();
        QCOMPARE(b.playing(), -1);
        QVERIFY(b.stations().isEmpty());
    }

    void publicServerSkipsCredentialsEvenOnRestore() {
        QTemporaryDir dir;
        Directory server;
        QVERIFY(server.listen(QHostAddress::LocalHost));
        server.response = "200 OK";
        const auto path = dir.filePath("test.ini");
        QSettings prefs(path, QSettings::IniFormat);
        prefs.setValue("remember", true);
        prefs.setValue("server", server.origin());
        prefs.setValue("username", "guest");
        Backend b(path);
        b.suspend(true); // Exercise startup without needing an audio device.
        b.restore();
        QTRY_COMPARE(b.shown(), 0);
        QCOMPARE(b.playing(), 0);
        QCOMPARE(b.stations(), QStringList{"Public"});
        QVERIFY(!b.authenticated() && b.loginServer().isEmpty());
        QCOMPARE(server.requests.size(), 1);
        QVERIFY(!server.requests.first().toLower().contains("authorization:"));
        b.signOut();
        server.mixed = true;
        b.connectServer(server.origin());
        QTRY_VERIFY(b.optionalLogin());
        QVERIFY(b.loginServer().isEmpty());
        b.requestLogin();
        QCOMPARE(b.loginServer(), server.origin());
        b.cancelLogin();
        QCOMPARE(b.stations(), QStringList{"Public"});
        b.requestLogin();
        b.signIn("guest", "test", false);
        QTRY_VERIFY(b.authenticated());
        QCOMPARE(b.stations(), QStringList{"Members"});
        QVERIFY(!b.optionalLogin());
    }

    void startupFollowsStationIdAndSkipsTheLoginForm_data() {
        QTest::addColumn<bool>("slow");
        QTest::newRow("direct") << false;
        QTest::newRow("delayed metadata") << true;
    }

    void startupFollowsStationIdAndSkipsTheLoginForm() {
        QFETCH(bool, slow);
        QTemporaryDir dir;
        Directory server;
        QVERIFY(server.listen(QHostAddress::LocalHost));
        server.response = "200 OK";
        server.publicStations = R"([{"id":"first"},{"id":"saved"},{"id":"third"}])";
        const auto path = dir.filePath("test.ini");
        QSettings prefs(path, QSettings::IniFormat);
        prefs.setValue("remember", true);
        prefs.setValue("server", server.origin());
        prefs.setValue("lastStation", "saved");
        prefs.setValue("volume", 0);
        prefs.setValue("unmuted", 32);
        {
            Backend b(path);
            b.suspend(true);
            b.restore();
            QVERIFY(b.restoring());
            Theme theme(dir.path());
            Translator translator(dir.filePath("language"));
            QQmlApplicationEngine engine;
            engine.rootContext()->setContextProperty("backend", &b);
            engine.rootContext()->setContextProperty("theme", &theme);
            engine.rootContext()->setContextProperty("translator", &translator);
            engine.load(QUrl("qrc:/Main.qml"));
            QVERIFY(!engine.rootObjects().isEmpty());
            auto *window = qobject_cast<QQuickWindow *>(engine.rootObjects().first());
            auto *root = window->contentItem();
            QVERIFY(!window->isVisible());
            QSignalSpy visibility(window, &QWindow::visibleChanged);
            connect(window, &QWindow::visibleChanged, window, [&b, slow](bool visible) {
                if (visible && !slow)
                    QCOMPARE(b.covers().size(), 1);
            });
            QVERIFY(!item(root, "server"));
            QVERIFY(!item(root, "password"));
            QTRY_VERIFY(!b.restoring());
            QVERIFY(!window->isVisible());
            QVERIFY(!window->property("inPlayer").toBool());
            QVERIFY(!item(root, "server"));
            QCOMPARE(b.shown(), 1);
            QCOMPARE(b.playing(), 1);
            QCOMPARE(b.volume(), 32);
            // Resume just the metadata feed. No real audio device is needed.
            b.transport(1);
            b.suspend(false);
            QTRY_VERIFY(server.events);
            QVERIFY(visibility.isEmpty());
            if (slow) {
                QTRY_VERIFY(window->isVisible());
                QVERIFY(item(root, "restoring")->isVisible());
                QVERIFY(!window->property("inPlayer").toBool());
            }
            server.events->write("data: {\"station\":\"saved\",\"track\":{\"title\":\"First\","
                                 "\"artwork\":\"/api/stations/saved/art/one\"}}\n\n");
            QTRY_COMPARE(b.covers().size(), 1);
            QTRY_VERIFY(window->isVisible());
            QCOMPARE(visibility.size(), 1);
            QVERIFY(window->property("inPlayer").toBool());
            QVERIFY(!item(root, "restoring")->isVisible());
            window->hide();
            b.suspend(true);
            b.transport(2);
            b.select(2);
            QCOMPARE(b.shown(), 2);
            QCOMPARE(b.playing(), 1);
            b.transport(1);
            QVERIFY(!window->isVisible());
        }
        QCOMPARE(prefs.value("lastStation").toString(), "saved");
        server.publicStations = R"([{"id":"first"},{"id":"third"},{"id":"saved"}])";
        {
            Backend b(path);
            b.suspend(true);
            b.restore();
            QTRY_COMPARE(b.playing(), 2);
            QCOMPARE(b.shown(), 2);
            QCOMPARE(b.volume(), 32);
        }
        server.publicStations = R"([{"id":"first"},{"id":"third"}])";
        Backend b(path);
        b.suspend(true);
        b.restore();
        QTRY_COMPARE(b.playing(), 0);
        b.signOut();
        QVERIFY(!prefs.contains("lastStation"));
        b.restore();
        QVERIFY(!b.restoring() && !b.busy());
        QCOMPARE(b.playing(), -1);
    }

    void failedRestoreAllowsManualLogin() {
        QTemporaryDir dir;
        Directory server;
        QVERIFY(server.listen(QHostAddress::LocalHost));
        const auto path = dir.filePath("test.ini");
        QSettings prefs(path, QSettings::IniFormat);
        prefs.setValue("remember", true);
        prefs.setValue("server", server.origin());
        Backend b(path);
        b.restore();
        QVERIFY(b.restoring());
        QTRY_VERIFY(!b.restoring());
        QCOMPARE(b.loginServer(), server.origin());
        QVERIFY(!b.busy());
        QCOMPARE(b.playing(), -1);
        b.cancelLogin();
        server.response = "503 Service Unavailable";
        b.restore();
        QTRY_VERIFY(!b.restoring());
        QVERIFY(!b.busy() && b.loginServer().isEmpty() && !b.message().isEmpty());
    }

    void onlyBasicChallengePrompts() {
        Directory server;
        QVERIFY(server.listen(QHostAddress::LocalHost));
        QTemporaryDir dir;
        Backend b(dir.filePath("test.ini"));
        for (auto response :
             {"401 Unauthorized\r\nWWW-Authenticate: Bearer", "403 Forbidden", "429 Too Many Requests",
              "503 Service Unavailable", "302 Found\r\nLocation: /elsewhere"}) {
            server.response = response;
            b.connectServer(server.origin());
            QTRY_VERIFY(!b.busy());
            QVERIFY(b.loginServer().isEmpty() && !b.message().isEmpty());
        }
        b.signIn("guest", "test", false);
        QVERIFY(!b.busy());
        QCOMPARE(server.requests.size(), 5);
        for (const auto &request : server.requests)
            QVERIFY(!request.toLower().contains("authorization:"));
    }

    void remembersVolume() {
        QTemporaryDir dir;
        const auto path = dir.filePath("listener.ini");
        {
            Backend b(path);
            b.setVolume(32);
            b.setVolume(0);
        }
        Backend b(path);
        QCOMPARE(b.volume(), 0);
        QCOMPARE(QSettings(path, QSettings::IniFormat).value("unmuted").toInt(), 32);
    }

    void themeFallsBack() {
        QTemporaryDir dir;
        Theme theme(dir.path());
        QCOMPARE(theme.accent(), QColor("#FFD60A"));
        QCOMPARE(theme.accentForeground(), QColor("black"));
        QVERIFY(!theme.light());
        QCOMPARE(theme.radius(), 0);
    }

    void themeReadsThePalette() {
        QTemporaryDir dir;
        QVERIFY(QDir(dir.path()).mkpath("theme"));
        QVERIFY(write(dir.path() + "/theme/colors.toml", "mode = \"light\"\n"
                                                         "theme_type = \"dark\"\n"
                                                         "accent = \"#112233\"\n"
                                                         "bg = #fafafa # paper\n"
                                                         "foreground = '#202020'\n"
                                                         "color1 = \"#aa0000\"\n"));

        Theme theme(dir.path());
        QCOMPARE(theme.accent(), QColor("#112233"));
        QCOMPARE(theme.accentForeground(), QColor("white"));
        QCOMPARE(theme.background(), QColor("#fafafa"));
        QCOMPARE(theme.foreground(), QColor("#202020"));
        QCOMPARE(theme.colors().value("red").value<QColor>(), QColor("#aa0000"));
        QVERIFY(theme.light());
    }

    void themeAsksHyprlandAgainOnlyWhenItReloads() {
        // The fake Hyprland lives outside the theme directory, whose changes
        // the Theme also follows.
        QTemporaryDir dir, hypr;
        const QString command = fakeHyprctl(hypr.path());
        QVERIFY(write(hypr.filePath("response.json"), "{\"int\":4}"));
        QLocalServer events;
        QVERIFY(events.listen(hypr.filePath("events.sock")));

        // Once on start, and once more when the event socket connects.
        Theme theme(dir.path(), nullptr, command, events.fullServerName());
        QTRY_VERIFY(events.hasPendingConnections());
        QLocalSocket *hyprland = events.nextPendingConnection();
        QTRY_COMPARE(lines(hypr.filePath("calls")), 2);
        QTRY_COMPARE(theme.radius(), 4);

        QVERIFY(write(hypr.filePath("response.json"), "{\"int\":10}"));
        QTest::qWait(300);
        QCOMPARE(lines(hypr.filePath("calls")), 2);
        // Events arrive in pieces; only a whole configreloaded line counts.
        hyprland->write("activewindow>>kitty,~\nconfigrel");
        hyprland->flush();
        QTest::qWait(100);
        QCOMPARE(lines(hypr.filePath("calls")), 2);
        hyprland->write("oaded>>\n");
        QTRY_COMPARE(theme.radius(), 10);
        QCOMPARE(lines(hypr.filePath("calls")), 3);
    }

    void themeReachesHyprlandOnceItListens() {
        QTemporaryDir dir, hypr;
        const QString command = fakeHyprctl(hypr.path());
        QVERIFY(write(hypr.filePath("response.json"), "{\"int\":4}"));
        Theme theme(dir.path(), nullptr, command, hypr.filePath("events.sock"));
        QTRY_COMPARE(theme.radius(), 4);

        QVERIFY(write(hypr.filePath("response.json"), "{\"int\":8}"));
        QLocalServer events;
        QVERIFY(events.listen(hypr.filePath("events.sock")));
        QTRY_VERIFY_WITH_TIMEOUT(events.hasPendingConnections(), 5000);
        QTRY_COMPARE(theme.radius(), 8);
    }

    void translatorFallsBackToEnglish() {
        QTemporaryDir dir;
        Translator translator(dir.path() + "/language", dir.path());
        QCOMPARE(translator.language(), QString("en"));
        QVERIFY(translator.translate("Main", "Save").isNull());
    }

    void translatorFollowsTheLanguageFile() {
        QTemporaryDir dir;
        QVERIFY(write(dir.path() + "/language", "pt-BR\n"));
        QVERIFY(write(dir.path() + "/pt.json", R"({"Save": "Guardar", "Open": "Abrir"})"));
        QVERIFY(write(dir.path() + "/pt-BR.json", R"({"Save": "Salvar"})"));

        Translator translator(dir.path() + "/language", dir.path());
        QCOMPARE(translator.language(), QString("pt-BR"));
        QCOMPARE(translator.translate("Main", "Save"), QString("Salvar"));
        QCOMPARE(translator.translate("Main", "Open"), QString("Abrir"));
        QVERIFY(translator.translate("Main", "Quit").isNull());
    }

    void translatorSeesAFirstPick() {
        // Before the first pick there is no ~/.config/omarchy to watch.
        QTemporaryDir dir;
        QVERIFY(write(dir.path() + "/da.json", R"({"Save": "Gem"})"));
        Translator translator(dir.path() + "/omarchy/language", dir.path());
        QVERIFY(QDir(dir.path()).mkpath("omarchy"));
        QVERIFY(write(dir.path() + "/omarchy/language", "da\n"));
        QTRY_COMPARE(translator.translate("Main", "Save"), QString("Gem"));
    }

    void translatorPicksPluralForms() {
        QTemporaryDir dir;
        QVERIFY(write(dir.path() + "/language", "ru\n"));
        QVERIFY(write(dir.path() + "/en.json", R"({"%n clips": {"one": "%n clip", "other": "%n clips"},
                                                   "%n files": {"one": "%n file", "other": "%n files"}})"));
        QVERIFY(write(
            dir.path() + "/ru.json",
            R"({"%n clips": {"one": "%n клип", "few": "%n клипа", "many": "%n клипов", "other": "%n клипа"}})"));

        Translator translator(dir.path() + "/language", dir.path());
        QCOMPARE(translator.translate("Main", "%n clips", nullptr, 21), QString("%n клип"));
        QCOMPARE(translator.translate("Main", "%n clips", nullptr, 22), QString("%n клипа"));
        QCOMPARE(translator.translate("Main", "%n clips", nullptr, 25), QString("%n клипов"));
        // An untranslated counted string falls back to English, with English rules.
        QCOMPARE(translator.translate("Main", "%n files", nullptr, 21), QString("%n files"));
    }

    void englishCatalogListsEveryString() {
        // en.json is what translators work from: every text the sources
        // translate is in it, as itself or, when counted, as its English
        // plural forms, and nothing else is.
        const QString sources = QFileInfo(QFINDTESTDATA("../src/Main.qml")).absolutePath();
        QStringList problems;
        const QMap<QString, bool> used = translatables(sources, &problems);
        const QJsonObject english = readCatalog(sources + "/i18n/en.json");
        for (auto it = used.begin(); it != used.end(); ++it) {
            const QJsonValue value = english.value(it.key());
            if (value.isUndefined())
                problems << "missing from en.json: " + it.key();
            else if (it.value() && (value.toObject().keys() != QStringList{"one", "other"} ||
                                    value.toObject().value("other").toString() != it.key()))
                problems << "counted, so needs its one and other forms: " + it.key();
            else if (!it.value() && value.toString() != it.key())
                problems << "should be itself: " + it.key();
        }
        for (const QString &key : english.keys())
            if (!used.contains(key))
                problems << "in en.json but no source translates it: " + key;
        QVERIFY2(problems.isEmpty(), qPrintable(problems.join('\n')));
    }

    void catalogsMatchTheEnglishOne() {
        // A catalog may lack a string (it shows in English meanwhile), but what
        // it has translates something in en.json, with the same placeholders,
        // and a counted string has every form its language uses.
        const QString folder = QFileInfo(QFINDTESTDATA("../src/i18n/en.json")).absolutePath();
        const QJsonObject english = readCatalog(folder + "/en.json");
        QStringList problems;
        for (const QFileInfo &file : QDir(folder).entryInfoList({"*.json"}, QDir::Files)) {
            const QString code = file.completeBaseName();
            const QJsonObject catalog = readCatalog(file.filePath());
            if (catalog.isEmpty())
                problems << code + ": not a JSON object, or empty";
            // Some languages reach a form only at a million ("many" in French).
            QSet<QString> categories{"other", Translator::pluralCategory(code, 1000000)};
            for (long long n = 0; n <= 1000; ++n)
                categories << Translator::pluralCategory(code, n);
            for (auto it = catalog.begin(); it != catalog.end(); ++it) {
                const QString where = code + ": " + it.key() + ": ";
                const QJsonValue source = english.value(it.key());
                if (source.isUndefined()) {
                    problems << where + "not in en.json";
                } else if (source.isString()) {
                    if (!it.value().isString() || it.value().toString().isEmpty())
                        problems << where + "needs a translation";
                    else if (placeholders(it.value().toString()) != placeholders(it.key()))
                        problems << where + "has other placeholders than the English";
                } else {
                    const QJsonObject forms = it.value().toObject();
                    const QStringList wanted = placeholders(source.toObject().value("other").toString());
                    for (const QString &category : categories)
                        if (forms.value(category).toString().isEmpty())
                            problems << where + "needs its " + category + " form";
                    // A form other than "other" may say its number in words.
                    for (auto form = forms.begin(); form != forms.end(); ++form) {
                        const QStringList has = placeholders(form.value().toString());
                        QStringList needed = wanted;
                        if (form.key() != "other")
                            needed.removeIf(
                                [&](const QString &p) { return p.endsWith('n') && !has.contains(p); });
                        if (has != needed)
                            problems << where + form.key() + " has other placeholders than the English";
                    }
                }
            }
        }
        QVERIFY2(problems.isEmpty(), qPrintable(problems.join('\n')));
    }

    void windowLoadsAndAnswersTheKeyboard() {
        // A temp language and theme, so the test never depends on the desktop's.
        QTemporaryDir dir;
        Translator translator(dir.path() + "/language");
        QCoreApplication::installTranslator(&translator);
        Theme theme(dir.path());
        Backend backend(dir.filePath("listener.ini"));

        QQmlApplicationEngine engine;
        QStringList warnings;
        connect(&engine, &QQmlEngine::warnings, this, [&](const QList<QQmlError> &errors) {
            for (const auto &error : errors)
                warnings << error.toString();
        });
        engine.rootContext()->setContextProperty("translator", &translator);
        engine.rootContext()->setContextProperty("theme", &theme);
        engine.rootContext()->setContextProperty("backend", &backend);
        engine.load(QUrl("qrc:/Main.qml"));
        QVERIFY(!engine.rootObjects().isEmpty());
        auto *window = qobject_cast<QQuickWindow *>(engine.rootObjects().first());
        QVERIFY(window);
        QVERIFY(QTest::qWaitForWindowExposed(window));
        window->requestActivate();
        QVERIFY(QTest::qWaitForWindowActive(window));

        Directory server;
        QVERIFY(server.listen(QHostAddress::LocalHost));
        auto *address = item(window->contentItem(), "server");
        QVERIFY(address);
        QVERIFY(address->property("text").toString().isEmpty());
        QVERIFY(!item(window->contentItem(), "password"));
        address->setProperty("text", server.origin());
        auto *submit = item(window->contentItem(), "submit");
        QVERIFY(submit && submit->isVisible());
        auto center = [](QQuickItem *button) {
            return button->mapToScene(button->boundingRect().center()).toPoint();
        };
        // Check the actual rendered fill. A contrasting label alone can end
        // up black on the dark window if the style skips the background.
        auto fill = [window](QQuickItem *button, int x = 12) {
            const auto image = window->grabWindow();
            const auto point = button->mapToScene(QPointF(x, button->height() / 2));
            return image.pixelColor(qRound(point.x() * image.width() / window->width()),
                                    qRound(point.y() * image.height() / window->height()));
        };
        QTRY_VERIFY(fill(submit).lightness() > 140);
        QTest::mouseClick(window, Qt::LeftButton, Qt::NoModifier, center(submit));
        QTRY_COMPARE(backend.loginServer(), server.origin());
        QVERIFY(!address->isVisible());
        QVERIFY(item(window->contentItem(), "password"));
        QTRY_VERIFY(fill(submit).lightness() > 140);
        if (const auto shot = qEnvironmentVariable("OMARCHY_LOOK_SCREENSHOT"); !shot.isEmpty()) {
            QTest::qWait(300);
            QVERIFY(window->grabWindow().save(shot));
        }
        QVERIFY(!server.requests.first().toLower().contains("authorization:"));
        auto *back = item(window->contentItem(), "back");
        QVERIFY(back && QMetaObject::invokeMethod(back, "clicked"));
        QTRY_VERIFY(!item(window->contentItem(), "password"));
        QVERIFY(address->isVisible());
        QVERIFY(QMetaObject::invokeMethod(address, "accepted"));
        QTRY_COMPARE(backend.loginServer(), server.origin());
        auto *login = item(window->contentItem(), "username");
        auto *secret = item(window->contentItem(), "password");
        auto *reveal = item(window->contentItem(), "revealPassword");
        QVERIFY(login && secret && reveal && reveal->isVisible());
        login->setProperty("text", "guest");
        secret->setProperty("text", "invalid");
        const auto masked = secret->property("displayText").toString();
        QVERIFY(!masked.isEmpty() && masked != "invalid");
        QTest::mouseClick(window, Qt::LeftButton, Qt::NoModifier, center(reveal));
        QCOMPARE(secret->property("displayText").toString(), "invalid");
        QVERIFY(secret->hasActiveFocus());
        QTest::mouseClick(window, Qt::LeftButton, Qt::NoModifier, center(reveal));
        QCOMPARE(secret->property("displayText").toString(), masked);
        QCOMPARE(secret->property("text").toString(), "invalid");
        reveal->forceActiveFocus(Qt::TabFocusReason);
        QTest::keyClick(window, Qt::Key_Space);
        QCOMPARE(secret->property("displayText").toString(), "invalid");
        QTest::keyClick(window, Qt::Key_Return);
        QTRY_VERIFY(!backend.busy());
        QCOMPARE(backend.loginServer(), server.origin());
        QVERIFY(!backend.message().isEmpty());
        QVERIFY(secret->property("text").toString().isEmpty());
        QVERIFY(!reveal->property("checked").toBool());
        secret->setProperty("text", "test");
        submit->forceActiveFocus(Qt::TabFocusReason);
        QTest::keyClick(window, Qt::Key_Space);
        QTRY_VERIFY(backend.authenticated());
        QCOMPARE(backend.stations(), QStringList{"Members"});
        QTRY_VERIFY(server.events);
        auto schedule = [](const QStringList &ids) {
            QJsonArray rows;
            for (const auto &id : ids) {
                const auto path = id.startsWith('/') ? id : "/api/stations/members/art/" + id;
                rows.append(QJsonObject{{"start", 85000000000000LL},
                                        {"track", QJsonObject{{"title", id}, {"artwork", path}}}});
            }
            auto data = rows.takeAt(0).toObject();
            data["station"] = "members";
            data["upcoming"] = QJsonArray{rows[0], rows[1], rows[2]};
            data["recent"] = QJsonArray{rows[3], rows[4], rows[5]};
            return "data: " + QJsonDocument(data).toJson(QJsonDocument::Compact) + "\n\n";
        };
        server.events->write(schedule({"a", "b", "c", "d", "e", "f", "g"}));
        QTRY_COMPARE(backend.covers().size(), 7);
        auto verifyCover = [&](QString name, QString id) {
            auto *record = item(window->contentItem(), name);
            QVERIFY(record && record->isVisible());
            const auto url = backend.covers().value("/api/stations/members/art/" + id).toString();
            QVERIFY(url.startsWith("data:image/png;base64,"));
            QCOMPARE(record->property("cover").toString(), url);
            auto *image = item(record, "artwork");
            QVERIFY(image);
            QTRY_COMPARE(image->property("status").toInt(), 1); // Image.Ready
        };
        verifyCover("upcomingCover0", "b");
        verifyCover("recentCover2", "g");
        server.events->write(schedule({"b", "c", "d", "h", "a", "e", "f"}));
        QTRY_VERIFY(backend.covers().contains("/api/stations/members/art/h"));
        QCOMPARE(server.artRequests.size(), 8);
        QCOMPARE(backend.covers().size(), 7);
        verifyCover("recentCover0", "a");
        verifyCover("upcomingCover2", "h");
        server.events->write(schedule({"b", "b", "b", "b", "/api/stations/other/art/a", "b", "b"}));
        QTRY_COMPARE(backend.covers().size(), 1);
        QCOMPARE(server.artRequests.size(), 8);
        QVERIFY(item(window->contentItem(), "recentCover0")->property("cover").toString().isEmpty());
        auto *signOut = item(window->contentItem(), "signOut");
        QVERIFY(signOut && signOut->isVisible());
        QVERIFY(fill(signOut) != fill(signOut, -8));
        QTest::mouseClick(window, Qt::LeftButton, Qt::NoModifier, center(signOut));
        QVERIFY(!backend.authenticated());
        QVERIFY(backend.covers().isEmpty());
        QTRY_VERIFY(item(window->contentItem(), "server"));
        QVERIFY(!item(window->contentItem(), "password"));
        backend.demo();
        QTRY_VERIFY(item(window->contentItem(), "tune"));
        QTest::keyClick(window, Qt::Key_Space);
        QCOMPARE(backend.playing(), -1);
        auto *drop = item(window->contentItem(), "tune");
        QTRY_COMPARE(drop->property("ms").toInt(), 1160);
        QTest::keyClick(window, Qt::Key_Space);
        QCOMPARE(backend.playing(), 0);
        QTest::keyClick(window, Qt::Key_M);
        QCOMPARE(backend.volume(), 65);
        QTest::keyClick(window, Qt::Key_Left);
        QCOMPARE(backend.volume(), 60);
        auto *volume = item(window->contentItem(), "volume");
        QVERIFY(volume && volume->isVisible());
        auto *station = item(window->contentItem(), "station1");
        QVERIFY(station);
        QTest::mouseMove(window, center(station));
        QTRY_VERIFY(station->property("highlight").toReal() > 0);
        QCOMPARE(backend.shown(), 0);
        QTest::mouseMove(window, center(drop));
        QTRY_VERIFY(drop->property("hovered").toBool());
        QTRY_COMPARE(station->property("highlight").toReal(), 0);
        QTest::mouseMove(window, center(volume));
        QTRY_VERIFY(volume->property("highlighted").toBool());
        QVERIFY(!drop->property("hovered").toBool());
        QCOMPARE(backend.volume(), 60);
        QCOMPARE(backend.playing(), 0);
        auto point = volume->mapToScene(QPointF(1, volume->height() / 2)).toPoint();
        QTest::mouseClick(window, Qt::LeftButton, Qt::NoModifier, point);
        QCOMPARE(backend.volume(), 0);
        QCOMPARE(backend.playing(), 0);
        QTest::keyClick(window, Qt::Key_Right);
        QCOMPARE(backend.volume(), 5);
        QTest::keyClick(window, Qt::Key_Down);
        QCOMPARE(backend.shown(), 1);
        QCOMPARE(backend.playing(), 0);
        auto *current = item(window->contentItem(), "station0");
        QVERIFY(current);
        auto *currentDot = item(current, "playingDot");
        auto *previewDot = item(station, "playingDot");
        QVERIFY(currentDot && currentDot->isVisible());
        QVERIFY(previewDot && !previewDot->isVisible());
        QTest::mouseClick(window, Qt::LeftButton, Qt::NoModifier, center(currentDot));
        QCOMPARE(backend.shown(), 0);
        QCOMPARE(backend.playing(), 0);

        auto *help = window->findChild<QObject *>("help");
        QTest::keyClick(window, '?');
        QTRY_VERIFY(help->property("opened").toBool());
        // A Material popup animates out: `opened` drops at once, `visible` after.
        QTest::keyClick(window, Qt::Key_Escape);
        QTRY_VERIFY(!help->property("visible").toBool());

        QVERIFY2(warnings.isEmpty(), qPrintable(warnings.join('\n')));
        QCoreApplication::removeTranslator(&translator);
    }
};

QTEST_MAIN(BloodletTests)
#include "bloodlet_tests.moc"
