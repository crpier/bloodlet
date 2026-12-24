import QtQuick
import QtQuick.Controls
import QtQuick.Layouts

AbstractButton {
    id: button

    enum Symbol { Forward, Back, Enter, Exit, Help, Show, Hide }
    required property int symbol
    readonly property bool primary: symbol === ActionButton.Forward
    readonly property bool reveal: symbol === ActionButton.Show || symbol === ActionButton.Hide
    readonly property bool iconOnly: reveal || symbol === ActionButton.Help
    readonly property color ink: primary ? "#321512" : theme.foreground
    readonly property color coral: theme.light ? "#b83225" : "#ff8c79"
    property real hover: enabled && hovered ? 1 : 0
    Behavior on hover { NumberAnimation { duration: 130 } }

    implicitWidth: iconOnly ? implicitHeight : implicitContentWidth + leftPadding + rightPadding
    implicitHeight: Math.max(primary ? 48 : 38, implicitContentHeight + 12)
    horizontalPadding: iconOnly ? 0 : 16
    focusPolicy: Qt.TabFocus
    hoverEnabled: true
    HoverHandler { cursorShape: Qt.PointingHandCursor }
    Keys.onShortcutOverride: event => {
        if (event.key === Qt.Key_Space)
            event.accepted = true;
    }
    ToolTip.text: text
    ToolTip.visible: iconOnly && hovered
    ToolTip.delay: 450

    // Keep the hit area still while the face settles under the pointer.
    background: Item {
        transform: Translate { y: button.down ? 1 : 0 }
        Rectangle {
            anchors.fill: parent
            anchors.topMargin: 1
            anchors.bottomMargin: -1
            radius: height / 2
            antialiasing: true
            color: Qt.alpha("#190908", button.primary ? 0.22 : 0.1)
            visible: !button.reveal && !button.down
        }
        Rectangle {
            id: surface
            anchors.fill: parent
            radius: height / 2
            antialiasing: true
            readonly property real tint: button.reveal ? 0.08 : 0.105
            readonly property color base: button.primary ? "#ff7966"
                : Qt.tint(theme.background, Qt.alpha(theme.foreground, tint))
            readonly property color face: Qt.tint(base, button.down ? "#16000000"
                : Qt.alpha(button.primary ? "white" : theme.foreground, 0.15 * button.hover))
            gradient: Gradient {
                GradientStop { position: 0; color: Qt.tint(surface.face, button.primary ? "#20ffffff" : "#09ffffff") }
                GradientStop { position: 1; color: surface.face }
            }
            border.color: button.primary ? "#35ffffff" : Qt.alpha(button.coral, 0.36 * button.hover)
            border.width: button.reveal ? 0 : 1
        }
        Rectangle {
            anchors.fill: parent
            anchors.margins: -3
            visible: button.visualFocus
            color: "transparent"
            border.width: 2
            border.color: button.coral
            radius: height / 2
        }
    }

    contentItem: Item {
        implicitWidth: row.implicitWidth
        implicitHeight: row.implicitHeight
        RowLayout {
            id: row
            anchors.centerIn: parent
            anchors.verticalCenterOffset: button.down ? 1 : 0
            width: Math.min(implicitWidth, parent.width)
            spacing: 8
            layoutDirection: button.primary ? Qt.RightToLeft : Qt.LeftToRight

            Image {
                Layout.preferredWidth: 20
                Layout.preferredHeight: 20
                mirror: button.mirrored && !button.iconOnly
                transform: Translate { x: button.primary ? (button.mirrored ? -2 : 2) * button.hover : 0 }

                // Render at double size for smooth strokes on the software backend.
                sourceSize: Qt.size(40, 40)
                readonly property color stroke: button.primary || button.iconOnly ? button.ink : button.coral
                readonly property string path: {
                    switch (button.symbol) {
                    case ActionButton.Forward: return "M3 10H17 M11 4L17 10L11 16";
                    case ActionButton.Back: return "M12 4L6 10L12 16";
                    case ActionButton.Enter: return "M12 3H16Q18 3 18 5V15Q18 17 16 17H12 M2 10H13 M9 6L13 10L9 14";
                    case ActionButton.Exit: return "M8 3H4Q2 3 2 5V15Q2 17 4 17H8 M7 10H18 M14 6L18 10L14 14";
                    case ActionButton.Help: return "M6.5 6.5C6.5 2 14 2 14 6.5C14 9.5 10 9 10 12 M10 15.8V16.2";
                    case ActionButton.Show: return "M1 10Q10 -3 19 10Q10 23 1 10Z M13 10A3 3 0 1 1 7 10A3 3 0 1 1 13 10";
                    case ActionButton.Hide: return "M2 2L18 18 M8 4Q14 2 19 10L16.5 13 M4 6L1 10Q7 19 14 15 M7.9 7.9A3 3 0 0 0 12.1 12.1";
                    }
                    return "";
                }
                source: "data:image/svg+xml," + encodeURIComponent(
                    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20">
                     <path d="${path}" fill="none" stroke="${stroke}" stroke-width="${button.primary ? 1.9 : 1.6}"
                           stroke-linecap="round" stroke-linejoin="round"/></svg>`)
            }
            Text {
                visible: !button.iconOnly
                Layout.fillWidth: true
                Layout.minimumWidth: 0
                text: button.text
                textFormat: Text.PlainText
                elide: Text.ElideRight
                color: button.ink
                font.weight: button.primary ? Font.Bold : Font.DemiBold
                font.pixelSize: button.primary ? 15 : 14
            }
        }
    }
}
