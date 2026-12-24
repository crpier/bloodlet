import QtQuick

// A printed sleeve with an oversized vinyl disc for records without a cover.
Rectangle {
    id: sleeve

    property string label: "bloodlet"
    property string detail: ""
    property string cover: ""
    property bool poster: false
    property bool thumbnail: false

    readonly property color tint: {
        if (!thumbnail)
            return "#fa715a";
        const hues = [12, 195, 338, 258, 160, 29, 216, 315];
        let hash = 0;
        for (const ch of label)
            hash = (hash * 31 + ch.codePointAt(0)) >>> 0;
        return Qt.hsla(hues[hash % 8] / 360, 0.63, 0.53, 1);
    }

    clip: true
    color: "#ff785f"
    radius: theme.radius

    Canvas {
        anchors.fill: parent
        visible: art.status !== Image.Ready
        onPaint: {
            const c = getContext("2d");
            c.reset();
            const radius = width * (sleeve.thumbnail ? 0.46 : 0.64);
            c.translate(width * (sleeve.thumbnail ? 0.5 : 0.62), height * (sleeve.thumbnail ? 0.5 : 0.895));
            for (let i = 0; !sleeve.thumbnail && i < 120; ++i) {
                c.beginPath();
                const angle = 3.4 + i * 0.027;
                c.moveTo(0, 0);
                c.arc(0, 0, radius * 1.4, angle, angle + 0.028);
                c.closePath();
                c.fillStyle = i % 2 ? Qt.rgba(0.15, 0.06, 0.12, 0.08) : Qt.rgba(1, 0.79, 0.69, 0.08);
                c.fill();
            }
            const g = c.createLinearGradient(-radius, -radius, radius, radius);
            g.addColorStop(0, "#090a12");
            g.addColorStop(0.24, "#272432");
            g.addColorStop(0.46, "#101017");
            g.addColorStop(0.72, "#080810");
            g.addColorStop(0.89, "#302a36");
            g.addColorStop(1, "#13121c");
            c.beginPath();
            c.arc(0, 0, radius, 0, Math.PI * 2);
            c.fillStyle = g;
            c.fill();
            for (let j = 0; j < 35; j += sleeve.thumbnail ? 6 : 1) {
                c.beginPath();
                c.arc(0, 0, radius * (0.985 - j * 0.0185), 0, Math.PI * 2);
                c.strokeStyle = Qt.rgba(1, 1, 1, j % 9 === 0 ? 0.19 : 0.075);
                c.lineWidth = 0.85;
                c.stroke();
            }
            for (let k = 0; k < 4; k++) {
                c.beginPath();
                c.arc(0, 0, radius * [0.325, 0.308, 0.21, 0.036][k], 0, Math.PI * 2);
                c.fillStyle = ["#ffdbb0", sleeve.tint, "#ff9c6d", "#16121c"][k];
                c.fill();
            }
        }
    }

    Column {
        visible: !sleeve.thumbnail && art.status !== Image.Ready
        width: parent.width * 0.84
        anchors.horizontalCenter: parent.horizontalCenter
        y: width * 0.09
        spacing: 5

        Text {
            width: parent.width
            textFormat: Text.PlainText
            text: sleeve.label
            font.pixelSize: Math.round(width * (sleeve.poster ? 0.205 : 0.12))
            font.weight: Font.Black
            font.letterSpacing: -1.5
            color: "#21131c"
            maximumLineCount: 1
            elide: Text.ElideRight
            wrapMode: Text.Wrap
        }

        Text {
            width: parent.width
            textFormat: Text.PlainText
            text: sleeve.detail
            font.pixelSize: Math.round(width * 0.061)
            font.bold: true
            color: "#311d25"
            elide: Text.ElideRight
        }

    }

    Image {
        id: art
        objectName: "artwork"

        anchors.fill: parent
        source: sleeve.cover
        sourceSize: sleeve.thumbnail ? Qt.size(96, 96) : Qt.size(512, 512)
        fillMode: Image.PreserveAspectCrop
        cache: false
    }

    gradient: Gradient {
        GradientStop {
            position: 0
            color: sleeve.thumbnail ? Qt.lighter(sleeve.tint, 1.3) : "#ff9271"
        }

        GradientStop {
            position: 1
            color: sleeve.thumbnail ? Qt.darker(sleeve.tint, 1.25) : "#e4453b"
        }

    }

}
