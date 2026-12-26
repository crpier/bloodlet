#!/usr/bin/env python3
"""Verify the native BRP TLS boundary using a process-local CA on Linux."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import base64
import hashlib
import ssl
import subprocess
import sys
import tempfile
import threading

root = Path(__file__).resolve().parents[1]
core = Path(sys.argv[1] if len(sys.argv) > 1 else root / "build/core").resolve()


class Station(BaseHTTPRequestHandler):
    seen = []
    upgrade = False

    def control(self):
        key = self.headers["Sec-WebSocket-Key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
        accept = base64.b64encode(hashlib.sha1(key.encode()).digest()).decode()
        self.protocol_version = "HTTP/1.1"
        self.send_response(101)
        self.send_header("Connection", "Upgrade")
        self.send_header("Upgrade", "websocket")
        self.send_header("Sec-WebSocket-Accept", accept)
        self.end_headers()
        self.close_connection = True
        self.connection.settimeout(4)
        state = (b'{"echo":"100","type":"state","session":"test","rev":2,'
                 b'"received":1100,"sent":1100,"until":50000,"cut":null}')
        for _ in range(3):
            assert self.rfile.read(2) == b"\x81\x83"
            mask = self.rfile.read(4)
            assert bytes(x ^ y for x, y in zip(self.rfile.read(3), mask)) == b"100"
            self.wfile.write(bytes([0x81, len(state)]) + state)
        self.wfile.write(b"\x88\x02\x0f\xa3")  # BRP 4003
        self.rfile.read(2)

    def do_GET(self):
        self.seen.append((self.path, self.connection.version()))
        if self.path == "/api/stations":
            auth = self.headers.get("Authorization")
            if auth is None:
                self.send_response(401)
                self.send_header("WWW-Authenticate", 'Basic realm="Bloodlet"')
                self.send_header("Content-Length", "0")
                self.end_headers()
            else:
                assert auth == "Basic dTpw"
                self.send_response(200)
                self.send_header("Content-Length", "2")
                self.end_headers()
                self.wfile.write(b"[]")
        elif self.path.endswith("/control"):
            if self.upgrade:
                return self.control()
            self.send_response(403)
            self.send_header("Content-Length", "0")
            self.end_headers()
        else:
            self.send_response(200)
            self.send_header("BRP-Cue", "test")
            self.send_header("Content-Length", "1")
            self.end_headers()
            self.wfile.write(b"x")


def verify(tmp):
    def run(*cmd):
        return subprocess.run(cmd, check=True, cwd=tmp, stdout=subprocess.PIPE, text=True, timeout=16).stdout

    run("openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
        "-nodes", "-days", "1", "-subj", "/CN=Bloodlet Test Root", "-addext", "basicConstraints=critical,CA:TRUE",
        "-keyout", "ca.key", "-out", "ca.pem")
    run("openssl", "req", "-new", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
        "-nodes", "-subj", "/CN=station.invalid", "-keyout", "server.key", "-out", "server.csr")
    (tmp / "extensions").write_text("subjectAltName=IP:127.0.0.1,DNS:station.invalid\n"
                                    "basicConstraints=critical,CA:FALSE\nextendedKeyUsage=serverAuth\n")
    run("openssl", "x509", "-req", "-in", "server.csr", "-days", "1", "-extfile", "extensions",
        "-CA", "ca.pem", "-CAkey", "ca.key", "-out", "server.pem")
    run("cc", "-std=c17", "-I", core, "-I", root.parent / "brp", root / "tests/transport_tls.c",
        core / "radio.a", "-Wl,--gc-sections", "-lopus", *run("pkg-config", "--cflags", "--libs", "gio-2.0", "libpipewire-0.3",
                                         "libmpg123", "libsecret-1", "libpng", "libturbojpeg", "libwebp").split(),
        "-lpthread", "-lm", "-ldl", "-o", "probe")
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(tmp / "server.pem", tmp / "server.key")
    with ThreadingHTTPServer(("127.0.0.1", 0), Station) as server:
        server.socket = ctx.wrap_socket(server.socket, server_side=True)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        probe = [tmp / "probe", f"https://127.0.0.1:{server.server_port}"]
        # Never change machine trust. Only the child sees the temporary CA.
        trusted = [*probe, tmp / "ca.pem"]
        try:
            assert run(*probe).strip() == "0 0 0 0" and not Station.seen
            mismatch = [probe[0], f"https://localhost:{server.server_port}", tmp / "ca.pem"]
            assert run(*mismatch).strip() == "0 0 0 0" and not Station.seen
            result = run(*trusted).strip()
            assert result == "403 262145 -1401 2", (result, Station.seen)
            assert Station.seen == [(path, "TLSv1.3") for path in
                                    ("/brp/1/test/control", "/brp/1/test/music?at=1", "/api/stations", "/api/stations")]
            Station.upgrade = True
            result = run(*trusted).strip()
            assert result == "4003 262145 -1401 2", (result, Station.seen)
            assert Station.seen[4:] == Station.seen[:4]
            ctx.maximum_version = ssl.TLSVersion.TLSv1_2
            assert run(*trusted).strip() == "4003 262145 -1401 2"
            assert Station.seen[8:] == [(path, "TLSv1.2") for path, _ in Station.seen[:4]]
        finally:
            server.shutdown()


with tempfile.TemporaryDirectory(dir=core.parent) as directory:
    verify(Path(directory))
print("PASS: TLS 1.2/1.3 control, clock refresh, revocation and music; rejected untrusted CA and wrong host")
