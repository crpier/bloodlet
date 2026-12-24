import QtQuick
import QtQuick.Controls

AbstractButton {
    id: button

    property bool tuned: false
    property color ink
    property real ms: 1200
    property real fill: 0
    property real from: 0

    implicitWidth: 54
    implicitHeight: 54
    focusPolicy: Qt.NoFocus
    hoverEnabled: true
    HoverHandler { cursorShape: Qt.PointingHandCursor }
    Accessible.name: tuned ? qsTr("Tune out") : qsTr("Tune in")
    background: Rectangle {
        radius: width / 2
        color: Qt.alpha(button.ink, 0.2)
        opacity: button.hovered || button.down ? 1 : 0
        scale: button.down ? 1.08 : button.hovered ? 1.22 : 1
        Behavior on opacity { NumberAnimation { duration: 120 } }
        Behavior on scale { NumberAnimation { duration: 140; easing.type: Easing.OutCubic } }
    }
    onTunedChanged: {
        from = fill;
        // Set the endpoint before restarting; a binding can still hold the
        // previous direction's duration when this handler runs.
        animation.to = tuned ? 810 : 1160;
        animation.duration = animation.to;
        animation.restart();
    }
    onMsChanged: paint.requestPaint()
    onInkChanged: paint.requestPaint()

    NumberAnimation {
        id: animation

        target: button
        property: "ms"
        from: 0
    }

    Canvas {
        id: paint

        width: 84
        height: 94
        x: -15
        y: -3
        onPaint: {
            const c = getContext("2d");
            c.reset();
            const p = backend.drop(button.tuned, button.ms, button.from);
            button.fill = p[0];
            c.translate(15, 3);
            c.scale(0.9, 0.9);
            c.fillStyle = button.ink;
            c.strokeStyle = button.ink;
            c.save();
            c.translate(30, 30);
            c.scale(p[6], p[6]);
            c.translate(-30, -30);
            c.beginPath();
            c.arc(30, 30, 29, 0, Math.PI * 2);
            c.lineWidth = 1.6;
            c.stroke();
            c.clip();
            c.beginPath();
            c.moveTo(-2, p[1]);
            c.bezierCurveTo(15, p[2], 42, p[3], 62, p[4]);
            c.lineTo(62, 65);
            c.lineTo(-2, 65);
            c.fill();
            c.strokeStyle = p[0] > 0.5 ? "#24141a" : button.ink;
            c.lineWidth = 2.6;
            c.beginPath();
            c.moveTo(30, 12);
            c.bezierCurveTo(26, 20, 18, 26, 18, 34);
            c.bezierCurveTo(18, 50, 42, 50, 42, 34);
            c.bezierCurveTo(42, 26, 34, 20, 30, 12);
            c.closePath();
            c.stroke();
            c.globalAlpha = p[5];
            c.lineCap = "round";
            c.beginPath();
            for (let i = 0; i < 4; i++) {
                const h = [2, 6, 4, 2][i];
                c.moveTo(24 + i * 4, 33 - h);
                c.lineTo(24 + i * 4, 33 + h);
            }
            c.stroke();
            c.restore();
            if (p[8] > 0) {
                c.save();
                c.globalAlpha = p[8];
                c.lineWidth = 2;
                c.beginPath();
                c.arc(30, 30, p[7], 0, Math.PI * 2);
                c.stroke();
                c.restore();
            }
            c.beginPath();
            c.moveTo(p[9], 58);
            c.quadraticCurveTo(p[9], 58.6, p[10], 59.7);
            c.bezierCurveTo(p[11], 61, p[12], p[13], 30, p[14]);
            c.bezierCurveTo(p[15], p[13], p[16], 61, p[17], 59.7);
            c.quadraticCurveTo(p[18], 58.6, p[18], 58);
            c.fill();
            if (p[19] > 0) {
                c.beginPath();
                c.arc(30, p[20], p[19], 0, Math.PI * 2);
                c.fill();
            }
            if (p[27] > 0) {
                c.globalAlpha = p[27];
                c.lineWidth = p[30];
                c.beginPath();
                c.ellipse(30 - p[28], 86 - p[29], p[28] * 2, p[29] * 2);
                c.stroke();
                for (let j = 31; j < 37; j += 2) {
                    c.beginPath();
                    c.arc(p[j], p[j + 1], 2, 0, Math.PI * 2);
                    c.fill();
                }
            }
        }
    }

}
