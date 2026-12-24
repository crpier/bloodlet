import QtQuick
import QtQuick.Controls
import QtQuick.Controls.Basic as Basic
import QtQuick.Controls.Material
import QtQuick.Layouts

ApplicationWindow {
    id: win

    readonly property bool rtl: Qt.locale(translator.language).textDirection === Qt.RightToLeft
    readonly property bool needsLogin: backend.loginServer !== ""
    readonly property bool inPlayer: backend.shown >= 0 && !needsLogin && !startup.pending
    readonly property bool keys: inPlayer && !help.visible
    readonly property color ink: theme.light ? "#b83225" : "#ff7966"
    readonly property color sub: Qt.alpha(theme.foreground, 0.72)
    readonly property color rule: Qt.alpha(theme.foreground, 0.12)
    readonly property real controlRadius: Math.max(10, Math.min(16, theme.radius))
    readonly property var song: backend.data.track || ({
    })
    readonly property bool tuned: backend.shown >= 0 && backend.playing === backend.shown

    width: 900
    height: 600
    minimumWidth: 790
    minimumHeight: 552
    // Audio starts independently. Skip intermediate screens on fast logins.
    visible: false
    Component.onCompleted: {
        if (backend.restoring)
            startup.pending = true;
        else
            show();
    }

    Timer {
        id: startup
        property bool pending: false
        running: pending && !win.visible
        interval: 1000
        readonly property bool ready: !backend.restoring &&
            (backend.shown < 0 || backend.message !== "" || (!!backend.data.track && !backend.loadingCovers))
        onReadyChanged: {
            if (pending && ready)
                finish();
        }
        function finish() {
            pending = false;
            if (!win.visible)
                win.show();
        }
        onTriggered: win.show()
    }

    // Keep a slow login on Connecting until the player is populated, but
    // let the user operate the player if metadata or artwork stalls.
    Timer {
        running: startup.pending && win.visible && !backend.restoring
        interval: 1000
        onTriggered: startup.finish()
    }

    title: "Bloodlet"
    color: theme.background
    Material.theme: theme.light ? Material.Light : Material.Dark
    Material.accent: theme.accent
    Material.background: theme.background
    Material.foreground: theme.foreground
    onVisibilityChanged: {
        if (!win.visible)
            startup.pending = false; // Respect a hide from the tray during startup.
        backend.setVisible(win.visible && win.visibility !== Window.Minimized);
    }

    Shortcut {
        sequence: "Ctrl+Q"
        onActivated: Qt.quit()
    }

    Shortcut {
        sequence: "Q"
        enabled: win.keys
        onActivated: Qt.quit()
    }

    Shortcut {
        sequence: "F1"
        onActivated: help.opened ? help.close() : help.open()
    }

    Shortcut {
        sequence: "?"
        enabled: win.inPlayer
        onActivated: help.opened ? help.close() : help.open()
    }

    Shortcut {
        sequence: "Space"
        enabled: win.keys
        onActivated: backend.transport(0)
    }

    Shortcut {
        sequence: "Up"
        enabled: win.keys
        onActivated: backend.select(backend.shown - 1, false)
    }

    Shortcut {
        sequence: "Down"
        enabled: win.keys
        onActivated: backend.select(backend.shown + 1, false)
    }

    Shortcut {
        sequence: "Left"
        enabled: win.keys
        onActivated: backend.setVolume(backend.volume - 5)
    }

    Shortcut {
        sequence: "Right"
        enabled: win.keys
        onActivated: backend.setVolume(backend.volume + 5)
    }

    Shortcut {
        sequence: "Ctrl+W"
        onActivated: win.showMinimized()
    }

    Item {
        anchors.fill: parent
        LayoutMirroring.enabled: win.rtl
        LayoutMirroring.childrenInherit: true

        Column {
            objectName: "restoring"
            anchors.centerIn: parent
            visible: startup.pending
            spacing: 14

            Image {
                anchors.horizontalCenter: parent.horizontalCenter
                source: "qrc:/bloodlet.svg"
                sourceSize: Qt.size(48, 48)
            }
            Line {
                text: qsTr("Connecting…")
                color: win.sub
            }
        }

        Loader {
            anchors.fill: parent
            active: !backend.restoring && (backend.shown < 0 || backend.loginServer !== "")
            focus: active

            sourceComponent: RowLayout {
                spacing: 0

                Record {
                    poster: true
                    detail: qsTr("Internet radio")
                    Layout.fillHeight: true
                    Layout.preferredWidth: Math.round(win.width * 0.455)
                }

                ColumnLayout {
                    id: form

                    signal submitLogin()

                    Layout.fillWidth: true
                    Layout.leftMargin: 44
                    Layout.rightMargin: 44
                    Layout.alignment: Qt.AlignVCenter
                    spacing: 10
                    enabled: !backend.busy

                    RowLayout {
                        Image {
                            source: "qrc:/bloodlet.svg"
                            sourceSize: Qt.size(42, 42)
                        }
                        Item { Layout.fillWidth: true }
                        ActionButton {
                            visible: win.needsLogin
                            objectName: "back"
                            symbol: ActionButton.Back
                            text: qsTr("Back")
                            onClicked: backend.cancelLogin()
                        }
                    }

                    Line {
                        Layout.fillWidth: true
                        text: win.needsLogin ? qsTr("Sign in") : qsTr("Connect to a server")
                        font.pixelSize: 28
                        font.bold: true
                        Layout.bottomMargin: 6
                        wrapMode: Text.Wrap
                    }

                    FieldLabel {
                        visible: !win.needsLogin
                        text: qsTr("Server")
                    }

                    FormField {
                        id: address

                        objectName: "server"
                        visible: !win.needsLogin
                        Component.onCompleted: text = backend.server
                        Accessible.name: qsTr("Server")
                        onAccepted: backend.connectServer(text)
                    }

                    Loader {
                        id: credentials

                        active: win.needsLogin
                        visible: active
                        focus: active
                        Layout.fillWidth: true
                        sourceComponent: ColumnLayout {
                            spacing: 10
                            Connections {
                                target: form
                                function onSubmitLogin() {
                                    reveal.checked = false;
                                    backend.signIn(user.text, password.text, remember.checked);
                                    password.clear();
                                }
                            }
                            Line {
                                text: backend.loginServer
                                Layout.fillWidth: true
                                color: win.sub
                                wrapMode: Text.WrapAnywhere
                            }
                            FieldLabel { text: qsTr("Username") }
                            FormField {
                                id: user
                                objectName: "username"
                                Component.onCompleted: {
                                    text = backend.server === backend.loginServer ? backend.username : "";
                                    (text ? password : user).forceActiveFocus();
                                }
                                Accessible.name: qsTr("Username")
                                onAccepted: password.forceActiveFocus()
                            }
                            FieldLabel { text: qsTr("Password") }
                            Item {
                                Layout.fillWidth: true
                                implicitHeight: password.implicitHeight

                                FormField {
                                    id: password
                                    objectName: "password"
                                    anchors.fill: parent
                                    Accessible.name: qsTr("Password")
                                    leftPadding: win.rtl ? 54 : 16
                                    rightPadding: win.rtl ? 16 : 54
                                    echoMode: reveal.checked ? TextInput.Normal : TextInput.Password
                                    inputMethodHints: Qt.ImhSensitiveData | Qt.ImhNoPredictiveText | Qt.ImhNoAutoUppercase
                                    onAccepted: form.submitLogin()
                                }

                                ActionButton {
                                    id: reveal
                                    objectName: "revealPassword"
                                    anchors.right: parent.right
                                    anchors.rightMargin: 6
                                    anchors.verticalCenter: parent.verticalCenter
                                    checkable: true
                                    symbol: checked ? ActionButton.Hide : ActionButton.Show
                                    text: checked ? qsTr("Hide password") : qsTr("Show password")
                                    onClicked: password.forceActiveFocus()
                                }
                            }
                            CheckBox {
                                id: remember
                                text: qsTr("Remember in system keyring")
                                hoverEnabled: true
                                HoverHandler { cursorShape: Qt.PointingHandCursor }
                                background: Rectangle {
                                    radius: win.controlRadius
                                    color: Qt.alpha(theme.foreground, 0.075)
                                    opacity: remember.hovered ? 1 : 0
                                    Behavior on opacity { NumberAnimation { duration: 120 } }
                                }
                            }
                        }
                    }

                    ActionButton {
                        objectName: "submit"
                        Layout.fillWidth: true
                        Layout.topMargin: 6
                        symbol: ActionButton.Forward
                        text: backend.busy ? qsTr("Connecting…") : win.needsLogin ? qsTr("Sign in") : qsTr("Connect")
                        onClicked: win.needsLogin ? form.submitLogin() : backend.connectServer(address.text)
                    }

                    ActionButton {
                        visible: !win.needsLogin && backend.optionalLogin && address.text.trim().replace(/\/$/, "") === backend.server
                        symbol: ActionButton.Enter
                        Layout.fillWidth: true
                        text: qsTr("Sign in")
                        onClicked: backend.requestLogin()
                    }

                    Line {
                        Layout.fillWidth: true
                        Layout.preferredHeight: 38
                        text: backend.message
                        color: win.ink
                        wrapMode: Text.Wrap
                        maximumLineCount: 2
                    }

                }

            }

        }

        RowLayout {
            anchors.fill: parent
            visible: win.inPlayer
            spacing: 0

            Rectangle {
                Layout.fillHeight: true
                Layout.preferredWidth: Math.min(280, Math.round(win.width * 0.27))
                color: Qt.tint(theme.background, Qt.alpha(theme.foreground, 0.042))

                ColumnLayout {
                    anchors.fill: parent
                    anchors.margins: 16
                    spacing: 10

                    RowLayout {
                        Layout.topMargin: 6
                        Layout.leftMargin: 6

                        Image {
                            source: "qrc:/bloodlet.svg"
                            sourceSize: Qt.size(34, 34)
                        }

                        Line {
                            text: "bloodlet"
                            font.pixelSize: 24
                            font.weight: Font.Black
                            font.letterSpacing: -1
                        }

                    }

                    Line {
                        Layout.topMargin: 24
                        Layout.leftMargin: 10
                        text: qsTr("Stations")
                        color: win.sub
                        font.capitalization: Font.AllUppercase
                        font.letterSpacing: 1.4
                        font.bold: true
                        font.pixelSize: 11
                    }

                    ListView {
                        id: list

                        Layout.fillWidth: true
                        Layout.fillHeight: true
                        clip: true
                        model: backend.stations
                        currentIndex: backend.shown
                        spacing: 3

                        delegate: AbstractButton {
                            id: station

                            required property int index
                            required property string modelData
                            readonly property bool selected: index === backend.shown
                            readonly property bool playing: index === backend.playing
                            property real highlight: down ? 1.5 : hovered ? 1 : 0
                            Behavior on highlight { NumberAnimation { duration: 130 } }

                            objectName: "station" + index
                            width: list.width
                            height: 43
                            focusPolicy: Qt.NoFocus
                            hoverEnabled: true
                            HoverHandler { cursorShape: Qt.PointingHandCursor }
                            text: modelData
                            onClicked: backend.select(index)

                            background: Rectangle {
                                radius: win.controlRadius
                                color: station.selected ? Qt.alpha(win.ink, 0.14 + 0.09 * station.highlight)
                                    : Qt.alpha(theme.foreground, 0.09 * station.highlight)
                            }

                            contentItem: RowLayout {
                                Line {
                                    Layout.leftMargin: 10
                                    Layout.fillWidth: true
                                    text: station.modelData
                                    color: station.selected ? win.ink : theme.foreground
                                    font.weight: Font.DemiBold
                                }

                                Item {
                                    Layout.rightMargin: 10
                                    implicitWidth: 12
                                    implicitHeight: 16
                                    Rectangle {
                                        objectName: "playingDot"
                                        anchors.centerIn: parent
                                        visible: station.playing
                                        width: 7
                                        height: 7
                                        radius: 4
                                        color: win.ink
                                        scale: 1 + station.highlight * 0.25
                                    }
                                    Line {
                                        anchors.centerIn: parent
                                        visible: !station.playing
                                        opacity: Math.min(1, station.highlight)
                                        text: win.rtl ? "‹" : "›"
                                        font.pixelSize: 20
                                        color: station.selected ? win.ink : win.sub
                                    }
                                }

                            }

                        }

                    }

                    Rectangle {
                        Layout.fillWidth: true
                        implicitHeight: 1
                        color: win.rule
                    }

                    ActionButton {
                        visible: backend.optionalLogin
                        symbol: ActionButton.Enter
                        Layout.fillWidth: true
                        text: qsTr("Sign in")
                        onClicked: backend.requestLogin()
                    }

                    RowLayout {
                        ActionButton {
                            objectName: "signOut"
                            symbol: ActionButton.Exit
                            text: backend.authenticated ? qsTr("Sign out") : qsTr("Disconnect")
                            onClicked: backend.signOut()
                        }

                        Item {
                            Layout.fillWidth: true
                        }

                        ActionButton {
                            symbol: ActionButton.Help
                            text: qsTr("Keyboard shortcuts")
                            onClicked: help.open()
                        }

                    }

                }

            }

            ColumnLayout {
                id: player
                readonly property bool compact: win.height < 600
                Layout.fillWidth: true
                Layout.fillHeight: true
                Layout.margins: 26
                spacing: compact ? 9 : 14

                Line {
                    Layout.fillWidth: true
                    text: backend.stations[backend.shown] || ""
                    font.pixelSize: 19
                    font.bold: true
                }

                Item {
                    visible: !player.compact
                    Layout.fillHeight: true
                    Layout.maximumHeight: 50
                }

                RowLayout {
                    spacing: 24

                    Record {
                        Layout.preferredWidth: Math.min(300, Math.round(win.width * 0.26), Math.round(win.height * 0.39))
                        Layout.preferredHeight: Layout.preferredWidth
                        label: win.song.album || win.song.title || "bloodlet"
                        detail: win.song.artist || ""
                        cover: backend.covers[win.song.artwork] || ""
                    }

                    ColumnLayout {
                        Layout.fillWidth: true
                        spacing: 4

                        Line {
                            Layout.fillWidth: true
                            text: win.song.title || qsTr("Loading station…")
                            font.pixelSize: 26
                            font.weight: Font.Bold
                            wrapMode: Text.Wrap
                            maximumLineCount: 2
                        }

                        Line {
                            Layout.fillWidth: true
                            text: win.song.artist || ""
                            font.pixelSize: 16
                            color: win.ink
                        }

                        Line {
                            Layout.fillWidth: true
                            text: win.song.album || ""
                            color: win.sub
                        }

                        Canvas {
                            id: wave

                            property int position: backend.progress

                            Layout.fillWidth: true
                            Layout.preferredHeight: 49
                            Layout.topMargin: 6
                            onPositionChanged: requestPaint()
                            onPaint: {
                                const c = getContext("2d");
                                c.reset();
                                const bars = backend.bars(width, height, position);
                                c.lineCap = "round";
                                c.lineWidth = bars[0];
                                for (let i = 2; i < bars.length; i += 4) {
                                    c.strokeStyle = bars[i + 3] ? win.ink : Qt.alpha(theme.foreground, 0.35);
                                    c.beginPath();
                                    c.moveTo(bars[i], bars[i + 1]);
                                    c.lineTo(bars[i], bars[i + 2]);
                                    c.stroke();
                                }
                                c.fillStyle = theme.foreground;
                                c.fillRect(bars[1], 0, 2, height);
                            }
                        }

                        RowLayout {
                            LayoutMirroring.enabled: false
                            Line {
                                text: backend.elapsed
                                color: win.sub
                                font.pixelSize: 11
                            }

                            Item {
                                Layout.fillWidth: true
                            }

                            Line {
                                text: backend.duration
                                color: win.sub
                                font.pixelSize: 11
                            }

                        }

                        RowLayout {
                            Layout.topMargin: 8
                            spacing: 8

                            Drop {
                                objectName: "tune"
                                tuned: win.tuned
                                ink: win.ink
                                onClicked: backend.transport(0)
                            }

                            Slider {
                                id: volume
                                objectName: "volume"
                                Accessible.name: qsTr("Adjust volume")
                                hoverEnabled: true
                                HoverHandler { cursorShape: Qt.PointingHandCursor }
                                readonly property bool highlighted: hovered || pressed
                                handle: Rectangle {
                                    implicitWidth: 13
                                    implicitHeight: 13
                                    x: volume.leftPadding + volume.visualPosition * (volume.availableWidth - width)
                                    y: (volume.height - height) / 2
                                    radius: width / 2
                                    color: theme.accent
                                    scale: volume.pressed ? 1.35 : volume.hovered ? 1.2 : 1
                                    Behavior on scale { NumberAnimation { duration: 120 } }
                                    Rectangle {
                                        anchors.fill: parent
                                        anchors.margins: -5
                                        radius: width / 2
                                        color: Qt.alpha(theme.accent, 0.2)
                                        opacity: volume.highlighted ? 1 : 0
                                        Behavior on opacity { NumberAnimation { duration: 120 } }
                                    }
                                }
                                Layout.fillWidth: true
                                Layout.minimumWidth: 58
                                Layout.preferredWidth: 120
                                focusPolicy: Qt.NoFocus
                                from: 0
                                to: 100
                                stepSize: 1
                                value: backend.volume
                                onMoved: backend.setVolume(value)
                            }

                            Line {
                                Layout.preferredWidth: 40
                                horizontalAlignment: Text.AlignRight
                                color: volume.highlighted ? theme.accent : theme.foreground
                                Behavior on color { ColorAnimation { duration: 120 } }
                                text: backend.volume.toLocaleString(Qt.locale(), "f", 0) + "%"
                                font.pixelSize: 12
                            }

                        }

                    }

                }

                Line {
                    Layout.fillWidth: true
                    Layout.preferredHeight: player.compact && !text ? 0 : 20
                    text: backend.message
                    color: win.ink
                    font.pixelSize: 12
                }

                Rectangle {
                    Layout.fillWidth: true
                    implicitHeight: 1
                    color: win.rule
                }

                RowLayout {
                    Layout.fillWidth: true
                    Layout.fillHeight: true
                    Layout.alignment: Qt.AlignTop
                    spacing: 32

                    Tracks {
                        objectName: "upcoming"
                        heading: qsTr("Up next")
                        rows: backend.data.upcoming || []
                    }

                    Tracks {
                        objectName: "recent"
                        heading: qsTr("Recently played")
                        rows: backend.data.recent || []
                    }

                }

            }

        }

    }

    Popup {
        id: help

        objectName: "help"
        anchors.centerIn: Overlay.overlay
        modal: true
        focus: true
        padding: 28

        ColumnLayout {
            LayoutMirroring.enabled: win.rtl
            LayoutMirroring.childrenInherit: true
            spacing: 14

            Line {
                text: qsTr("Keyboard shortcuts")
                font.pixelSize: 20
                font.bold: true
                Layout.bottomMargin: 8
            }

            Repeater {
                model: [["Space", qsTr("Tune in or out")], ["↑  ↓", qsTr("Preview stations")], ["←  →", qsTr("Adjust volume")], ["Ctrl+W", qsTr("Minimize")], ["? · F1", qsTr("Keyboard shortcuts")], ["Q · Ctrl+Q", qsTr("Quit")]]

                delegate: RowLayout {
                    required property var modelData

                    Line {
                        Layout.preferredWidth: 110
                        text: modelData[0]
                        color: theme.accent
                        font.bold: true
                        horizontalAlignment: Text.AlignLeft
                    }

                    Line {
                        text: modelData[1]
                    }

                }

            }

        }

        background: Rectangle {
            color: theme.background
            border.color: win.rule
            radius: win.controlRadius + 4
        }

    }

    component Line: Label {
        textFormat: Text.PlainText
        font.pixelSize: 14
        elide: Text.ElideRight
        color: theme.foreground
    }

    component FieldLabel: Line {
        Layout.topMargin: 4
        font.pixelSize: 13
        font.weight: Font.DemiBold
        color: win.sub
    }

    component FormField: Basic.TextField {
        id: field
        Layout.fillWidth: true
        implicitWidth: 200
        implicitHeight: 50
        hoverEnabled: true
        leftPadding: 16
        rightPadding: 16
        color: theme.foreground
        font.pixelSize: 15
        selectionColor: theme.accent
        selectedTextColor: theme.accentForeground

        background: Rectangle {
            radius: win.controlRadius + 4
            antialiasing: true
            color: Qt.alpha(theme.foreground, field.hovered ? 0.08 : 0.045)
            Behavior on color { ColorAnimation { duration: 100 } }
            border.color: field.activeFocus ? win.ink : Qt.alpha(theme.foreground, field.hovered ? 0.36 : 0.2)
            Behavior on border.color { ColorAnimation { duration: 100 } }
        }
    }

    component Tracks: ColumnLayout {
        id: group

        required property string heading
        required property var rows

        spacing: 10
        Layout.fillWidth: true
        Layout.preferredWidth: 1
        Layout.alignment: Qt.AlignTop

        Line {
            text: group.heading
            font.bold: true
            font.pixelSize: 17
            Layout.bottomMargin: 6
        }

        Repeater {
            model: group.rows.slice(0, 3)

            delegate: RowLayout {
                required property var modelData
                required property int index

                readonly property var track: modelData.track
                spacing: 10
                Layout.fillWidth: true

                Record {
                    objectName: group.objectName + "Cover" + index
                    Layout.preferredWidth: 36
                    Layout.preferredHeight: 36
                    thumbnail: true
                    label: track.album || track.title || "bloodlet"
                    cover: backend.covers[track.artwork] || ""
                }

                ColumnLayout {
                    Layout.fillWidth: true
                    Layout.minimumWidth: 0
                    Layout.preferredWidth: 1
                    spacing: 1

                    Line {
                        text: track.title || ""
                        Layout.fillWidth: true
                        font.bold: true
                    }

                    Line {
                        text: track.artist || track.album || "—"
                        Layout.fillWidth: true
                        color: win.sub
                        font.pixelSize: 12
                    }

                }

                Line {
                    visible: !!modelData.start
                    text: visible ? new Date(modelData.start / 48).toLocaleTimeString(Qt.locale(), Locale.ShortFormat) : ""
                    color: win.sub
                    font.pixelSize: 11
                }

            }

        }

        Line {
            visible: group.rows.length === 0
            text: "—"
            color: win.sub
        }

    }

}
