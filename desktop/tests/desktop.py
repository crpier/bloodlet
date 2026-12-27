"""Loopback peers for the real Linux backend. No display or personal preferences."""
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import select
import signal
import socket
import struct
import subprocess as sp
import sys
import tempfile
import time
import unittest
import zlib

DRIVER = Path(sys.argv.pop(1)).resolve()
ROOT = Path(__file__).resolve().parents[1]


def png(width=12, height=8):
    def chunk(name, body):
        return struct.pack(">I", len(body)) + name + body + struct.pack(">I", zlib.crc32(name + body))
    header = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    data = zlib.compress((b"\0" + b"\xff\0\0" * width) * height)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(b"IDAT", data) + chunk(b"IEND", b"")


def reply(peer, status="200 OK", body=b"", headers=""):
    peer.sendall(f"HTTP/1.1 {status}\r\n{headers}Content-Length: {len(body)}\r\nConnection: close\r\n\r\n".encode() + body)
    peer.close()


class Fixture(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.ini = self.home / "listener.ini"
        self.env = dict(os.environ, HOME=temp.name, XDG_CONFIG_HOME=temp.name,
                        XDG_STATE_HOME=temp.name, XDG_DATA_HOME=temp.name, GIO_USE_VFS="local")
        for key in ("DISPLAY", "WAYLAND_DISPLAY", "HYPRLAND_INSTANCE_SIGNATURE"):
            self.env.pop(key, None)
        self.listen()

    def listen(self, v6=False):
        self.server = socket.socket(socket.AF_INET6 if v6 else socket.AF_INET)
        self.addCleanup(self.server.close)
        try:
            self.server.bind(("::1" if v6 else "127.0.0.1", 0))
        except OSError:
            if v6:
                self.skipTest("IPv6 loopback unavailable")
            raise
        self.server.listen()
        self.server.settimeout(3)
        host = "[::1]" if v6 else "127.0.0.1"
        self.origin = f"http://{host}:{self.server.getsockname()[1]}"

    def start(self, *args):
        self.p = sp.Popen([DRIVER, *args], cwd=self.home, env=self.env, text=True,
                          stdin=sp.PIPE, stdout=sp.PIPE)
        self.addCleanup(self.stop, self.p)

    def stop(self, p):
        if p.stdin.closed:
            return
        p.stdin.close()
        try:
            self.assertEqual(p.wait(timeout=4), 0)
        finally:
            if p.poll() is None:
                p.kill()
                p.wait()
            p.stdout.close()

    def ask(self, cmd="state"):
        self.p.stdin.write(cmd + "\n")
        self.p.stdin.flush()
        self.assertTrue(select.select([self.p.stdout], [], [], 4)[0], "driver timeout")
        answer = self.p.stdout.readline()
        self.assertTrue(answer, "driver exited")
        return answer.rstrip()

    def view(self, cmd="state"):
        result = json.loads(self.ask(cmd))
        return result.pop("view") | result

    def wait(self, test, read=None, seconds=3):
        deadline = time.monotonic() + seconds
        while True:
            value = (read or self.view)()
            if test(value):
                return value
            if time.monotonic() >= deadline:
                self.fail(f"timeout, last result: {str(value)[:500]}")
            time.sleep(.025)

    def accept(self, expected=None):
        peer, _ = self.server.accept()
        self.addCleanup(peer.close)
        peer.settimeout(2)
        request = b""
        while b"\r\n\r\n" not in request:
            part = peer.recv(16384)
            self.assertTrue(part)
            request += part
        path = request.split()[1].decode()
        if expected:
            self.assertEqual(path, expected)
        self.assertIn(b"\r\nhost: " + self.origin[7:].encode() + b"\r\n", request.lower())
        return peer, path, request

    def directory(self, rows=None, status="200 OK", signed=False):
        peer, _, request = self.accept("/api/stations")
        if signed:
            self.assertIn(b"Authorization: Basic " + base64.b64encode(b"guest:test"), request)
        else:
            self.assertNotIn(b"authorization:", request.lower())
        reply(peer, status, json.dumps(rows).encode() if rows is not None else b"")

    def public(self, rows, optional=False, paused=False):
        self.directory(rows)
        feed = None
        for _ in range(1 if paused else 2):
            peer, path, _ = self.accept()
            if path == "/api/me":
                reply(peer, body=json.dumps({"login": optional}).encode())
            else:
                self.assertTrue(path.endswith("/events"))
                feed = peer
                self.events(feed)
        return feed

    @staticmethod
    def events(peer):
        peer.sendall(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n: ready\n\n")

    @staticmethod
    def schedule(peer, station, ids, title="Song"):
        rows = [{"start": 85000000000000, "track": {"title": title, "artwork":
                 key if key.startswith("/") else f"/api/stations/{station}/art/{key}"}} for key in ids]
        body = dict(rows[0], station=station, upcoming=rows[1:4], recent=rows[4:7])
        peer.sendall(b"data: " + json.dumps(body).encode() + b"\n\n")

    def images(self, count, signed=False):
        keys = set()
        for _ in range(count):
            peer, path, request = self.accept()
            if signed:
                self.assertIn(b"Authorization: Basic " + base64.b64encode(b"guest:test"), request)
            key = path.split("/")[-1]
            self.assertNotIn(key, keys)
            keys.add(key)
            if key == "missing":
                reply(peer, "404 Not Found")
            else:
                reply(peer, body=png(), headers="Content-Type: image/png\r\n")
                self.wait(lambda ready: ready == "1", lambda: self.ask("cover " + path))
        self.assertFalse(select.select([self.server], [], [], .08)[0])
        return keys


class Network(Fixture):
    def test_music(self):
        ok = b"200 OK\r\nBRP-Cue: test\r\nContent-Length: "
        chunks = b"200 OK\r\nBRP-Cue: test\r\nTransfer-Encoding: chunked\r\n\r\n"
        for response, code in [
            (ok + b"60000\r\n\r\n" + b"a"*60000, 200),
            (chunks + b"ea60\r\n" + b"a"*60000 + b"\r\n0\r\n\r\n", 200),
            (chunks + b"ea61\r\n" + b"a"*60001 + b"\r\n0\r\n\r\n", 0),
            (chunks + b"2\r\nab\r\n", 0),
            (ok + b"60001\r\n\r\n" + b"a"*60001, 0),
            (ok + b"9\r\n\r\nabc", 0),
            (b"200 OK\r\nContent-Length: 1\r\n\r\na", 0),
            (ok + b"1\r\nbrp-cue: another\r\n\r\na", 0),
            (b"302 Found\r\nLocation: /other\r\nContent-Length: 0\r\n\r\n", 302),
            (b"403 Forbidden\r\nContent-Length: 0\r\n\r\n", 403),
        ]:
            with self.subTest(header=response[:70]):
                self.start("network", self.origin)
                self.assertEqual(self.ask("read"), "1")
                peer, _, data = self.accept("/brp/1/test/music?at=1")
                self.assertIn(b"\r\nbrp-session: session\r\n", data.lower())
                self.assertIn(b"\r\nauthorization: basic dtpw\r\n", data.lower())
                peer.sendall(b"HTTP/1.1 " + response)
                peer.close()
                self.assertEqual(self.wait(bool, self.ask, 1.5), "200:test:60000;" if code == 200 else f"{code}::0;")
                self.assertFalse(select.select([self.server], [], [], 0)[0])
                self.stop(self.p)

    def fragmented(self, heartbeat):
        self.start("network", self.origin)
        self.ask("events")
        peer, _, _ = self.accept("/api/stations/test/events")
        for part in [b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r",
                     b"\n8\r\ndata: on", b"\r\nb\r\ne\ndata: two\r\n", b"2\r\n\n\n\r\n"]:
            self.assertEqual(self.ask(), "")
            peer.sendall(part)
            time.sleep(.015)
        expected = base64.b64encode(b"one\ntwo").decode() + ";"
        self.assertEqual(self.wait(bool, self.ask), expected)
        if heartbeat:
            time.sleep(6.2)
            self.assertTrue(self.ask("status").startswith("-1 "))
            peer.sendall(b"9\r\ndata: x\n\n\r\n")
            self.wait(lambda data: data == expected + "eA==;", self.ask)
        self.ask("cancel")
        peer.settimeout(1)
        self.assertEqual(peer.recv(1), b"")

    def test_heartbeat(self):
        self.fragmented(True)

    def test_ipv6(self):
        self.listen(True)
        self.fragmented(False)

    def test_bad_images(self):
        for header in ["image/svg+xml\r\nContent-Length: 1", "image/png\r\nContent-Length: 2097153"]:
            self.start("network", self.origin)
            self.ask("art")
            peer, _, _ = self.accept()
            peer.sendall(f"HTTP/1.1 200 OK\r\nContent-Type: {header}\r\n\r\nx".encode())
            self.assertEqual(self.wait(bool, self.ask, 1), "0:0")
            self.stop(self.p)

    def test_stalled_reads(self):
        self.start("network", self.origin)
        start = time.monotonic()
        for i in range(4):
            self.assertEqual(self.ask("read"), "1")
            peer, _, _ = self.accept()
            if i % 2:
                peer.sendall(b"HTTP/1.1 200 OK\r\nBRP-Cue: test\r\nContent-Length: 2\r\n\r\na")
        self.assertEqual(self.ask("read"), "0")
        self.wait(lambda s: s == "-1 0 1 " + "0::0;" * 4, lambda: self.ask("status"), 5)
        self.assertGreaterEqual(time.monotonic() - start, 3.4)
        self.assertFalse(select.select([self.server], [], [], 0)[0])

    def test_revocation_cancels_read(self):
        self.start("network", self.origin)
        self.assertEqual(self.ask("control"), "1")
        peer, _, data = self.accept()
        key = re.search(rb"(?i)sec-websocket-key: (\S+)", data)[1]
        accept = base64.b64encode(hashlib.sha1(key + b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest())
        peer.sendall(b"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n"
                     b"Connection: Upgrade\r\nSec-WebSocket-Accept: " + accept + b"\r\n\r\n")
        self.assertTrue(peer.recv(4096))
        self.assertEqual(self.ask("read"), "1")
        slow, _, _ = self.accept()
        peer.sendall(bytes.fromhex("88020fa3"))
        self.wait(lambda s: s.startswith("4003 1 "), lambda: self.ask("status"), 1)
        self.assertEqual(self.ask("next"), "1")
        fast, _, _ = self.accept()
        reply(fast, body=b"b", headers="BRP-Cue: new\r\n")
        self.wait(bool, self.ask)
        try:
            reply(slow, body=b"a", headers="BRP-Cue: old\r\n")
        except OSError:
            pass
        self.wait(lambda s: s == "4003 1 1 200:new:1;", lambda: self.ask("status"))


class Backend(Fixture):
    def test_controls(self):
        self.start()
        self.assertEqual(self.view("demo")["playing"], 1)
        self.assertEqual(self.view("transport 10")["shown"], 1)
        for command, playing, shown in [("11", 1, 2), ("5 2", 1, 2), ("1", 0, 2), ("2", 1, 2), ("0", 2, 2)]:
            v = self.view("transport " + command)
            self.assertEqual((v["playing"], v["shown"]), (playing, shown))
        self.view("transport 14 2")
        self.assertEqual(self.view("transport 12")["volume"], 0)
        self.assertEqual(self.view("transport 13")["volume"], 5)
        self.assertFalse(self.view("account 5")["stations"])

    def test_origins(self):
        self.start()
        for url in ["station.invalid/path", "station.invalid?query", "user@station.invalid",
                    "station.invalid:0", "ftp://station.invalid", "http://station.invalid", "https://station.invalid:0", "https://@station.invalid",
                    "https://user@station.invalid", "https://station.invalid/path",
                    "https://station.invalid/?query", "https://station.invalid/#fragment"]:
            v = self.view("connect " + url)
            self.assertTrue(v["notice"] and not v["busy"] and not v["challenge"])

    def test_bare_host_defaults_to_https(self):
        self.start()
        for address, expected in [("Radio.Example/", "https://radio.example"),
                                  ("radio.example:8443", "https://radio.example:8443"),
                                  ("https://radio.example", "https://radio.example")]:
            self.assertEqual(self.ask("origin " + address), expected)

    def test_only_basic_prompts(self):
        self.start()
        for status in ["401 Unauthorized\r\nWWW-Authenticate: Bearer", "403 Forbidden", "429 Too Many Requests",
                       "503 Service Unavailable", "302 Found\r\nLocation: /elsewhere"]:
            self.view("connect " + self.origin)
            self.directory(status=status)
            v = self.wait(lambda v: not v["busy"])
            self.assertTrue(v["notice"] and not v["challenge"])
        self.assertFalse(self.view("login guest test")["busy"])
        self.assertFalse(select.select([self.server], [], [], .1)[0])

    def test_cancel_slow_connection(self):
        self.start()
        for login in (False, True):
            v = self.view('connect ' + self.origin)
            if login:
                self.directory(status='401 Unauthorized\r\nWWW-Authenticate: Basic')
                self.wait(lambda v: v['challenge'])
                v = self.view('login guest test')
            peer, _, _ = self.accept('/api/stations')
            self.assertTrue(v['busy'] and v['connecting'])
            peer.sendall(b'HTTP/1.1 200 OK\r\nContent-Length: 15\r\n\r\n[')
            v = self.view('account 4')
            self.assertFalse(v['busy'] or v['connecting'])
            self.assertEqual(v['challenge'], self.origin if login else '')
            try:
                self.assertEqual(peer.recv(1), b'')
            except ConnectionResetError:
                pass  # Cancellation may reset a socket with unread data.
        self.view('login guest test')
        self.directory([{'id': 'recovered'}], signed=True)
        self.wait(lambda v: v['stations'] == ['recovered'])

    def test_slow_offline_server_leaves_other_station_alone(self):
        self.start()
        self.view('sleep 1')
        first = self.server, self.origin
        self.view('connect ' + self.origin)
        self.public([{'id': 'healthy'}], paused=True)
        self.view('manage 21')
        self.view('manage 22')
        self.listen()
        second = self.server, self.origin
        self.view('connect ' + self.origin)
        self.public([{'id': 'slow'}], paused=True)
        self.wait(lambda v: len(v['stations']) == 2)
        self.stop(self.p)
        self.start()
        self.view('restore')
        slow, _, _ = self.accept('/api/stations')
        self.server, self.origin = first
        self.directory([{'id': 'healthy'}])
        feed, _, _ = self.accept('/api/stations/healthy/events')
        self.events(feed)
        self.schedule(feed, 'healthy', ['cover'], 'Still here')
        art, _, _ = self.accept('/api/stations/healthy/art/cover')
        reply(art, body=png(), headers='Content-Type: image/png\r\n')
        self.wait(lambda v: v['startup'] == 2)
        reply(slow, '503 Unavailable')
        v = self.wait(lambda v: not v['servers'][1]['connecting'])
        self.assertEqual(v['data'].get('track', {}).get('title'), 'Still here')
        self.assertFalse(select.select([self.server], [], [], .1)[0])
        self.assertTrue(self.view('transport 4 2')['offline'])
        self.view('transport 4 1')
        feed, _, _ = self.accept('/api/stations/healthy/events')
        self.events(feed)
        self.schedule(feed, 'healthy', ['cover'], 'Still here')
        self.wait(lambda v: v['startup'] == 2)
        self.view('manage 21')
        self.server, self.origin = second
        retry = 'manage 25 ' + self.origin
        self.assertTrue(self.view(retry)['servers'][1]['connecting'])
        peer, _, _ = self.accept('/api/stations')
        self.view(retry)
        self.assertFalse(select.select([self.server], [], [], .2)[0])
        reply(peer, body=b'[{"id":"slow"}]')
        v = self.wait(lambda v: v['servers'][1]['online'])
        self.assertFalse(v['offline'] or v['servers'][1]['connecting'])
        self.assertEqual(v['data'].get('track', {}).get('title'), 'Still here')
        self.assertEqual(self.ask('cover ' + first[1] + '/api/stations/healthy/art/cover'), '1')

    def test_servers(self):
        first = self.server, self.origin
        self.start()
        self.view('sleep 1')
        self.view('connect ' + self.origin)
        self.public([{'id':'shared'}, {'id':'other'}], paused=True)
        self.assertTrue(self.view('manage 21')['managing'])
        self.assertTrue(self.view('manage 22')['configuring'])
        self.listen()
        second = self.server, self.origin
        self.view('connect ' + self.origin)
        self.directory(status='401 Unauthorized\r\nWWW-Authenticate: Basic')
        self.wait(lambda v: v['challenge'])
        self.view('login guest test')
        self.directory([{'id':'shared'}], signed=True)
        v = self.wait(lambda v: len(v['stations']) == 3)
        self.assertEqual(v['stations'], ['shared · ' + first[1], 'other', 'shared · ' + second[1]])
        self.assertFalse(v['configuring'])
        self.assertNotIn('guest:test', self.ini.read_text())
        self.view('transport 4 3')
        self.view('sleep 0')
        peer, _, req = self.accept('/api/stations/shared/events')
        self.assertIn(b'Authorization: Basic ' + base64.b64encode(b'guest:test'), req)
        self.events(peer)
        self.schedule(peer, 'shared', ['same'])
        path = '/api/stations/shared/art/same'
        pic, _, req = self.accept(path)
        self.assertIn(b'Authorization: Basic ' + base64.b64encode(b'guest:test'), req)
        reply(pic, body=png(), headers='Content-Type: image/png\r\n')
        self.wait(lambda v: v == '1', lambda: self.ask('cover ' + second[1] + path))
        self.server, self.origin = first
        self.view('transport 4 1')
        feed, _, req = self.accept('/api/stations/shared/events')
        self.assertNotIn(b'authorization:', req.lower())
        self.events(feed)
        self.schedule(feed, 'shared', ['same'])
        pic, _, req = self.accept(path)
        self.assertNotIn(b'authorization:', req.lower())
        reply(pic, body=png(), headers='Content-Type: image/png\r\n')
        self.wait(lambda v: v == '1', lambda: self.ask('cover ' + first[1] + path))
        self.stop(self.p)
        self.start()
        self.view('sleep 1')
        self.view('restore')
        slow, _, _ = self.accept('/api/stations')
        self.server, self.origin = second
        self.directory([{'id':'shared'}])
        v = self.wait(lambda v: len(v['stations']) == 3)
        self.assertEqual(v['shown'], 3)
        self.view('transport 5 3')
        reply(slow, '503 Unavailable')
        self.wait(lambda v: 'Offline' in v['stations'][0] and not v['servers'][0]['connecting'])
        self.server, self.origin = first
        self.view('manage 21')
        self.view('manage 25 ' + self.origin)
        self.directory([{'id':'new'}])
        v = self.wait(lambda v: v['stations'] == ['new', 'shared'])
        self.assertEqual(v['playing'], 2)
        v = self.view('manage 24 ' + self.origin)
        self.assertEqual((v['stations'], v['playing']), (['shared'], 1))
        v = self.view('manage 24 ' + second[1])
        self.assertEqual((v['stations'], v['playing']), ([], 0))

    def test_failed_restore(self):
        self.ini.write_text(f"[General]\nserver={self.origin}\nremember=true\n")
        self.start()
        for code, prompt in [('401 Unauthorized\r\nWWW-Authenticate: Basic realm="Radio"', True),
                             ("503 Service Unavailable", False)]:
            self.assertEqual(self.view("restore")["startup"], 0)
            self.directory(status=code)
            v = self.wait(lambda v: not v["busy"])
            self.assertEqual(v["challenge"], self.origin if prompt else "")
            self.assertTrue(v["notice"] or prompt)
            self.assertEqual(v["playing"], 0)
            self.view("account 4")

    def test_public_and_optional(self):
        self.ini.write_text(f"[General]\nserver={self.origin}\nremember=true\nusername=guest\n")
        self.start()
        self.view("sleep 1")
        self.view("restore")
        rows = [{"id": "public", "name": "Public"}]
        self.public(rows, paused=True)
        v = self.wait(lambda v: v["playing"] == 1)
        self.assertFalse(v["challenge"] or v["signedIn"])
        self.view("account 5")
        self.view("connect " + self.origin)
        self.public(rows, optional=True, paused=True)
        self.wait(lambda v: v["optional"])
        self.assertEqual(self.view("account 3")["challenge"], self.origin)
        self.assertEqual(self.view("account 4")["stations"], ["Public"])
        self.view("account 3")
        self.view("login guest test")
        self.directory([{"id": "members", "name": "Members"}], signed=True)
        v = self.wait(lambda v: v["signedIn"])
        self.assertEqual(v["stations"], ["Members"])
        self.assertFalse(v["optional"])

    def test_restore_and_reorder(self):
        for slow in (False, True):
            self.ini.write_text(f"[General]\nserver={self.origin}\nremember=true\nlastStation=saved\nvolume=0\nunmuted=32\n")
            for listing, handle in [("first saved third", 2), ("first third saved", 3), ("first third", 1)]:
                self.start()
                self.view("sleep 1")
                self.assertEqual(self.view("restore")["startup"], 0)
                self.public([{"id": name} for name in listing.split()], paused=True)
                v = self.wait(lambda v: not v["busy"])
                self.assertEqual((v["playing"], v["shown"], v["volume"], v["startup"]), (handle, handle, 32, 1))
                if handle == 2:
                    self.view("transport 1")
                    self.view("sleep 0")
                    feed, _, _ = self.accept("/api/stations/saved/events")
                    self.events(feed)
                    if slow:
                        time.sleep(1.1)
                    self.assertEqual(self.view()["startup"], 1)
                    self.schedule(feed, "saved", ["one"])
                    self.images(1)
                    self.assertEqual(self.view()["startup"], 2)
                    self.view("sleep 1")
                    self.view("transport 2")
                    v = self.view("transport 5 3")
                    self.assertEqual((v["playing"], v["shown"]), (2, 3))
                    self.view("transport 1")
                    self.assertIn("lastStation=saved", self.ini.read_text())
                if handle == 1:
                    self.view("account 5")
                    self.assertNotIn("lastStation", self.ini.read_text())
                    self.assertFalse(self.view("restore")["playing"])
                self.stop(self.p)

    def test_return_to_station_reuses_schedule_and_covers(self):
        self.start()
        self.view('connect ' + self.origin)
        feed = self.public([{'id': 'one'}, {'id': 'two'}])
        path = '/api/stations/one/art/'
        event = dict(station='one', tick=48000, start=0, end=48000 * 121,
                     track=dict(title='星空', artwork=path + 'a'),
                     upcoming=[dict(start=48000 * 121, track=dict(title='Next', artwork=path + 'b'))])
        feed.sendall(b'data: ' + json.dumps(event).encode() + b'\n\n')
        self.images(2)
        self.view('transport 4 2')
        other, _, _ = self.accept('/api/stations/two/events')
        self.events(other)
        self.schedule(other, 'two', ['c'])
        self.images(1)
        # The very first frame must be usable before the new feed replies.
        v = self.view('transport 4 1')
        self.assertEqual(v['data']['track']['title'], '星空')
        for key in 'ab':
            self.assertEqual(self.ask('cover ' + path + key), '1')
        fresh, _, _ = self.accept('/api/stations/one/events')
        self.events(fresh)
        event.update(tick=96000)
        fresh.sendall(b'data: ' + json.dumps(event).encode() + b'\n\n')
        self.wait(lambda v: v['data'].get('tick') == 96000)
        self.assertFalse(select.select([self.server], [], [], .15)[0])
        # Never present the previous song after its broadcast interval ends.
        event.update(tick=120000, end=120001)
        fresh.sendall(b'data: ' + json.dumps(event).encode() + b'\n\n')
        self.wait(lambda v: v['data'].get('tick') == 120000)
        self.view('transport 4 2')
        self.assertEqual(self.view('transport 4 1')['data'], {})
        self.view('account 5')
        self.assertEqual(self.ask('cover ' + path + 'a'), '0')

    def test_retire_disconnected_feed(self):
        self.start()
        self.view("connect " + self.origin)
        feed = self.public([{"id": "one"}, {"id": "two"}])
        feed.sendall(b'data: {"station":"one","track":{"title":"Old"}}\n\n')
        feed.close()
        self.wait(lambda v: v["data"].get("track", {}).get("title") == "Old")
        self.view("transport 4 2")
        self.assertEqual(self.view("transport 4 1")["data"], {})

    def test_signed_artwork_rotation(self):
        self.start()
        self.view("connect " + self.origin)
        self.directory(status="401 Unauthorized\r\nWWW-Authenticate: Basic")
        self.wait(lambda v: v["challenge"])
        self.view("login guest wrong")
        peer, _, _ = self.accept()
        reply(peer, "401 Unauthorized")
        v = self.wait(lambda v: not v["busy"])
        self.assertTrue(v["notice"] and not v["signedIn"])
        self.view("login guest test")
        self.directory([{"id": "members", "name": "Members"}], signed=True)
        peer, _, _ = self.accept("/api/stations/members/events")
        self.events(peer)
        for keys, expected in [("abcdefg", "abcdefg"), ("bcdhaef", "h"),
                               (["b"] * 4 + ["/api/stations/other/art/a", "b", "b"], ""),
                               (["missing", *"ijklmn"], "ijklmn"), (["missing", *"ijklmn"], "")]:
            self.schedule(peer, "members", keys)
            self.wait(lambda v: len(v["data"].get("covers", [])) == (1 if len(set(keys)) == 2 else 7))
            fetched = set(expected)
            if "missing" in keys:
                fetched.add("missing")
            self.assertEqual(self.images(len(fetched), signed=True), fetched)
            for key in "abcdefghijklmn":
                self.assertEqual(self.ask("cover /api/stations/members/art/" + key), str(int(key in keys)))
        self.assertFalse(self.view("account 5")["signedIn"])
        self.assertEqual(self.ask("cover /api/stations/members/art/n"), "0")


class Settings(Fixture):
    def test_persistence(self):
        self.start()
        self.view("volume 0.32")
        self.view("volume 0")
        self.stop(self.p)
        self.start()
        self.assertIn("unmuted=32", self.ini.read_text())
        for cmd, expected in [("state", 0), ("volume 0.725", 73), ("scroll -120", 68),
                              ("scroll 0", 68), ("volume nan", 68), ("volume inf", 68)]:
            self.assertEqual(self.view(cmd)["volume"], expected)
        self.stop(self.p)
        self.start()
        self.assertEqual(self.view()["volume"], 68)

    def test_live_settings(self):
        self.start()
        v = self.view()
        self.assertEqual(v["rounding"], 0)
        self.assertFalse(v["appearance"]["light"])
        self.assertEqual(v["appearance"]["labels"]["Back"], "Back")
        directory = self.home / "omarchy/current/theme"
        directory.mkdir(parents=True)
        (directory / "colors.toml").write_text("mode='light'\nbg=#fafafa # paper\nforeground='#202020'\n")
        lang = self.home / "omarchy/language"
        lang.write_text("da\n")
        v = self.wait(lambda v: v["appearance"]["labels"]["Back"] == "Tilbage" and v["appearance"]["light"])
        self.assertEqual(v["appearance"]["background"], 0xfafafa)
        self.assertEqual(v["appearance"]["foreground"], 0x202020)
        other = self.home / "new"
        other.write_text("da-DK\n")
        other.replace(lang)
        time.sleep(.25)
        self.assertEqual(self.view()["appearance"]["labels"]["Back"], "Tilbage")
        other.write_text("../bad\n")
        other.replace(lang)
        self.wait(lambda v: v["appearance"]["labels"]["Back"] == "Back")

    def hypr(self, late):
        # UNIX socket names are limited to 107 bytes, including build paths.
        sockdir = self.home / "hypr/a"
        sockdir.mkdir(parents=True)
        address = str(sockdir / ".socket2.sock")
        sock = socket.socket(socket.AF_UNIX)
        self.addCleanup(sock.close)
        sock.settimeout(5)
        command = self.home / "hyprctl"
        # Count completed reads: changing the response before the second
        # query reads it can make the reload test pass its wait too soon.
        command.write_text('#!/bin/sh\ncat response\necho x >> calls\n')
        command.chmod(0o700)
        response = self.home / "response"
        response.write_text('{"int":4}')
        self.env.update(XDG_RUNTIME_DIR=str(self.home), HYPRLAND_INSTANCE_SIGNATURE="a",
                        PATH=str(self.home) + ":" + os.environ["PATH"])
        if not late:
            sock.bind(address)
            sock.listen()
        self.start()
        self.wait(lambda v: v["rounding"] == 4)
        if late:
            response.write_text('{"int":8}')
            sock.bind(address)
            sock.listen()
        peer, _ = sock.accept()
        self.addCleanup(peer.close)
        if late:
            self.wait(lambda v: v["rounding"] == 8)
        calls = self.home / "calls"
        self.wait(lambda n: n == 2, lambda: calls.read_text().count("\n"))
        response.write_text('{"int":10}')
        time.sleep(.3)
        peer.sendall(b"activewindow>>kitty,~\nconfigrel")
        time.sleep(.1)
        self.assertEqual(calls.read_text().count("\n"), 2)
        peer.sendall(b"oaded>>\n")
        self.wait(lambda v: v["rounding"] == 10)
        self.assertEqual(calls.read_text().count("\n"), 3)

    def test_hyprland(self):
        self.hypr(False)

    def test_hyprland_late(self):
        self.hypr(True)

    def test_translations(self):
        self.start()
        directory = ROOT / "src/i18n"
        english = json.loads((directory / "en.json").read_text())
        for folder, pattern in [("src", "*.cpp"), ("panel", "*.blood"), ("core", "session.blood")]:
            for path in (ROOT / folder).glob(pattern):
                if not path.is_file():
                    continue
                source = path.read_text()
                for expr in re.findall(r"\btr\(([^)]*)\)", source):
                    if expr in ("message: str", "s.notice", "title"):
                        continue
                    keys = re.findall(r'"([^"]+)"', expr)
                    self.assertTrue(keys, expr)
                    for label in keys:
                        self.assertEqual(english[label], label)
        def placeholders(text):
            return sorted(re.findall(r"%L?(?:[1-9][0-9]?|n)", text))
        for file in directory.glob("*.json"):
            catalog = json.loads(file.read_text())
            self.assertTrue(catalog)
            forms = set(self.ask("forms " + file.stem).split())
            for key, translation in catalog.items():
                if isinstance(english[key], str):
                    self.assertIsInstance(translation, str)
                    self.assertTrue(translation)
                    self.assertEqual(placeholders(translation), placeholders(key))
                else:
                    self.assertTrue(forms <= translation.keys())
                    for form, value in translation.items():
                        self.assertTrue(value)
                        want = placeholders(english[key]["other"])
                        got = placeholders(value)
                        if form != "other":
                            want = [k for k in want if not k.endswith("n") or k in got]
                        self.assertEqual(want, got)

    def test_image_bounds(self):
        self.start()
        file = self.home / "test.png"
        for data, valid in [(png(), 1), (png(1, 1), 1), (png(4097, 1), 0),
                            (png(2049, 2049), 0), (png()[:25], 0), (b"not an image", 0)]:
            file.write_bytes(data)
            result = json.loads(self.ask("image test.png"))
            self.assertEqual(result[0], valid)
            if valid:
                self.assertEqual(result[1:], [255, 0, 0, 255])


class BusFixture(Fixture):
    service = "org.mpris.MediaPlayer2.bloodlet"
    root = ["/org/mpris/MediaPlayer2", "org.mpris.MediaPlayer2"]
    player = [root[0], root[1] + ".Player"]
    tray = ["/StatusNotifierItem", "org.kde.StatusNotifierItem"]

    def bus(self, verb, *params):
        return sp.check_output(["busctl", "--user", verb, self.service, *params], text=True, timeout=4)


class Media(BusFixture):
    def test_controls(self):
        self.start("bus")
        self.view()
        self.assertIn("Stopped", self.bus("get-property", *self.player, "PlaybackStatus"))
        sp.run([DRIVER.with_name("bloodlet"), "--server", "http://127.0.0.1:1"],
               env=self.env, check=True, timeout=4)
        self.assertEqual(self.view()["window"], 1)
        self.view("demo")
        for cmd, state in [("Pause", "Paused"), ("Play", "Playing")]:
            self.bus("call", *self.player, cmd)
            self.assertIn(state, self.bus("get-property", *self.player, "PlaybackStatus"))
        self.assertIn("Violet Horizon", self.bus("get-property", *self.player, "Metadata"))
        self.view("transport 4 2")
        self.assertIn("Solar Flare", self.bus("get-property", *self.player, "Metadata"))
        for cmd, station in [("Previous", "The Cut"), ("Next", "Solar Flare")]:
            self.assertIn("true", self.bus("get-property", *self.player, "CanGo" + cmd))
            self.bus("call", *self.player, cmd)
            self.assertIn(station, self.bus("get-property", *self.player, "Metadata"))
        self.bus("set-property", *self.player, "Volume", "d", "0.37")
        self.assertEqual(self.view()["volume"], 37)
        self.bus("call", *self.tray, "Scroll", "is", "120", "vertical")
        self.assertEqual(self.view()["volume"], 42)
        self.bus("call", *self.tray, "Activate", "ii", "0", "0")
        self.assertEqual(self.view()["window"], 2)
        self.bus("call", *self.tray, "SecondaryActivate", "ii", "0", "0")
        self.assertEqual(self.view()["playing"], 0)
        for method, code in [("Raise", 1), ("Quit", 3)]:
            self.bus("call", *self.root, method)
            self.assertEqual(self.view()["window"], code)


class Window(BusFixture):
    def setUp(self):
        super().setUp()
        os.mkfifo(self.home / "commands", 0o600)
        self.input = os.open(self.home / "commands", os.O_RDWR)
        self.addCleanup(os.close, self.input)
        self.p = sp.Popen([DRIVER.with_name("window_test"), "--server", self.origin],
                          cwd=self.home, env=self.env, stdout=sp.PIPE, text=True)
        self.addCleanup(self.cleanup_window)
        self.pid = int(self.read())
        self.directory(status="401 Unauthorized\r\nWWW-Authenticate: Basic")
        self.wait(lambda v: v["challenge"] == self.origin)

    def cleanup_window(self):
        if self.p.poll() is None:
            self.p.kill()
            self.p.wait()
        self.p.stdout.close()

    def read(self):
        self.assertTrue(select.select([self.p.stdout], [], [], 4)[0], "no window response")
        return self.p.stdout.readline().strip()

    def view(self, cmd="state"):
        os.write(self.input, (cmd + "\n").encode())
        return json.loads(self.read())

    def hidden(self):
        self.wait(lambda exists: not exists, lambda: Path(f"/proc/{self.pid}").exists())
        self.assertIsNone(self.p.poll())

    def test_restore(self):
        self.view("login")
        self.directory([{"id": "members", "name": "Members"}], signed=True)
        feed, _, _ = self.accept("/api/stations/members/events")
        self.events(feed)
        self.schedule(feed, "members", ["a"])
        peer, path, _ = self.accept("/api/stations/members/art/a")
        reply(peer, body=png(), headers="Content-Type: image/png\r\n")
        self.wait(lambda ready: ready == 1, lambda: self.view(path))
        self.view("volume")
        self.wait(lambda v: v["volume"] == 38)
        self.bus("call", *self.tray, "Activate", "ii", "0", "0")
        self.hidden()
        self.bus("set-property", *self.player, "Volume", "d", "0.42")
        self.schedule(feed, "members", ["b"], "New song")
        self.assertFalse(select.select([self.server], [], [], .2)[0])
        self.bus("call", *self.root, "Raise")
        self.assertNotEqual(int(self.read()), self.pid)
        peer, path, request = self.accept("/api/stations/members/art/b")
        self.assertIn(b"Authorization: Basic " + base64.b64encode(b"guest:test"), request)
        reply(peer, body=png(), headers="Content-Type: image/png\r\n")
        self.wait(lambda ready: ready == 1, lambda: self.view(path))
        v = self.view()
        self.assertEqual((v["volume"], v["signedIn"], v["data"]["track"]["title"]), (42, True, "New song"))
        os.write(self.input, b"close\n")
        self.assertEqual(self.p.wait(timeout=4), 0)

    def test_hide_and_quit(self):
        os.write(self.input, b"hide\n")
        self.hidden()
        self.bus("call", *self.tray, "Activate", "ii", "0", "0")
        self.pid = int(self.read())
        self.assertEqual(self.view()["challenge"], self.origin)
        os.kill(self.pid, signal.SIGKILL)
        self.hidden()
        self.bus("call", *self.root, "Quit")
        self.assertEqual(self.p.wait(timeout=4), 0)

    def test_raise_during_shutdown(self):
        # A stalled graphics driver must not block MPRIS or leave two windows.
        old = Path(f"/proc/{self.pid}")
        os.kill(self.pid, signal.SIGSTOP)
        try:
            self.bus("call", *self.tray, "Activate", "ii", "0", "0")
            self.bus("call", *self.root, "Raise")
            self.bus("set-property", *self.player, "Volume", "d", "0.61")
            self.assertTrue(old.exists())
            self.assertNotEqual(int(self.read()), self.pid)
            self.assertFalse(old.exists())
            self.assertEqual(self.view()["volume"], 61)
        finally:
            if old.exists():
                os.kill(self.pid, signal.SIGCONT)
        self.bus("call", *self.root, "Quit")
        self.assertEqual(self.p.wait(timeout=4), 0)


class Playback(BusFixture):
    # Helper for the optional PipeWire suites; all fixture media is silence.
    def audio(self, origin, password, station, protocol, fixture=None):
        self.start("audio", origin, station, protocol)
        self.assertEqual(self.ask(password), "started")
        def read():
            return json.loads(self.ask())
        first = self.wait(lambda v: v[0] >= 0 or v[1], read, 15)
        self.assertTrue(first[1], first)
        last = self.wait(lambda v: v[0] >= 0 or (v[2] > 12*48000 and v[3] > first[3] + 12*48000), read, 18)
        self.assertEqual(last[0], -1)
        self.assertGreaterEqual(last[2] - first[2], 11*48000)
        if protocol == "brp":
            self.assertGreater(last[4], 0)
        if fixture:
            fixture.stdin.write("disconnect\n")
            fixture.stdin.flush()
            self.assertTrue(json.loads(fixture.stdout.readline()))
            self.assertEqual(self.wait(lambda v: v[0] >= 0, read, 2)[0], 1)
        self.stop(self.p)


class Local(Playback):
    def test_brp_short_outage(self):
        # Real decoder, workers and PipeWire. Only the station is synthetic.
        def grant(session):
            peer, _, data = self.accept('/brp/1/test/control')
            key = re.search(rb"(?i)sec-websocket-key: (\S+)", data)[1]
            accept = base64.b64encode(hashlib.sha1(key + b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest())
            peer.sendall(b"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n"
                         b"Connection: Upgrade\r\nSec-WebSocket-Accept: " + accept + b"\r\n\r\n")
            head = peer.recv(6, socket.MSG_WAITALL)
            payload = peer.recv(head[1] & 127, socket.MSG_WAITALL)
            tick = int(bytes(b ^ head[2 + i % 4] for i, b in enumerate(payload)))
            state = json.dumps(dict(type='state', echo=str(tick), cut=None, rev=1, session=session,
                                    received=tick, sent=tick, until=tick + 60*48000)).encode()
            peer.sendall(b'\x81\x7e' + struct.pack('>H', len(state)) + state)
            return peer

        def music(session):
            peer, path, request = self.accept()
            self.assertIn(b'brp-session: ' + session.encode() + b'\r\n', request.lower())
            return peer, {k: int(v) for k, v in re.findall(r'(\w+)=(\d+)', path)}

        def block(peer, query):
            first = query['at'] // 960 - 8 * query['warm']
            count = query['count']
            cue = dict(rev=1, start=0, samples=2**52, skip=0, first=first, count=count, bytes=400)
            # One 20 ms Opus silence packet padded to the BRP packet size.
            packet = bytes.fromhex('fb41ff8cfffe') + bytes(394)
            reply(peer, body=packet * count, headers='BRP-Cue: ' + json.dumps(cue) + '\r\n')
            return (first + count) * 960

        self.start('audio', self.origin, 'test', 'brp')
        self.assertEqual(self.ask('test'), 'started')
        control = grant('old')
        tail = block(*music('old'))
        peer, query = music('old')
        self.assertEqual(query['at'], tail)
        reply(peer, '503 Unavailable')
        stalled, retry = music('old')
        self.assertEqual(query, retry)
        read = lambda: json.loads(self.ask())
        before = self.wait(lambda v: v[2] > 0, read)
        control.close()
        self.assertEqual(stalled.recv(1), b'')
        time.sleep(.15)
        control = grant('new')
        peer, resumed = music('new')
        self.assertEqual(query, resumed)
        block(peer, resumed)
        after = self.wait(lambda v: v[2] > 60000, read)
        self.assertEqual(after[2] - before[2], after[3] - before[3])
        control.sendall(bytes.fromhex('88020fa3'))  # admin disconnect
        self.assertEqual(self.wait(lambda v: v[0] >= 0, read)[0], 1)

    def test_prefetch_during_playback(self):
        # Play synthetic silence on one server; the other deliberately has
        # the same station ID but a different login and image content.
        with sp.Popen(['node', ROOT.parent / 'android/bin/fixture.mjs', '--ephemeral', '--pair'],
                      stdin=sp.PIPE, stdout=sp.PIPE, text=True) as fixture:
            try:
                config = json.loads(fixture.stdout.readline())
                self.start()
                self.view('volume 0')
                self.view('connect ' + config['origin'])
                self.wait(lambda v: v['challenge'])
                self.view('login listener ' + config['pass'])
                self.wait(lambda v: v['shown'] == 1 and 'track' in v['data'])
                self.view('manage 21')
                self.view('manage 22')
                self.view('connect ' + self.origin)
                self.directory(status='401 Unauthorized\r\nWWW-Authenticate: Basic')
                self.wait(lambda v: v['challenge'])
                self.view('login guest test')
                self.directory([{'id': 'north'}], signed=True)
                self.wait(lambda v: len(v['stations']) == 3)
                self.assertFalse(select.select([self.server], [], [], .45)[0])
                self.view('transport 5 1')
                self.assertFalse(self.wait(lambda v: v['live'], seconds=10)['tuning'])
                def authorized(path):
                    peer, _, req = self.accept(path)
                    self.assertIn(b'Authorization: Basic ' + base64.b64encode(b'guest:test'), req)
                    return peer
                folder = '/api/stations/north/art/'
                schedule = dict(station='north', tick=48000, start=0, end=48000 * 121,
                                track=dict(title='Prefetched', artwork=folder + 'a'),
                                upcoming=[dict(start=48000 * 121, track=dict(title='Next', artwork=folder + 'b'))])
                reply(authorized('/api/stations/north/now?schedule=1'), body=json.dumps(schedule).encode())
                for key in 'ab':
                    reply(authorized(folder + key), body=png(), headers='Content-Type: image/png\r\n')
                self.assertFalse(select.select([self.server], [], [], .2)[0])
                v = self.view('transport 4 3')
                self.assertTrue(v['live'] and v['playing'] == 1)
                self.assertEqual(v['data']['track']['title'], 'Prefetched')
                for key in 'ab':
                    self.assertEqual(self.ask('cover ' + self.origin + folder + key), '1')
                self.events(authorized('/api/stations/north/events'))
                self.assertFalse(select.select([self.server], [], [], .2)[0])
                self.assertTrue(self.view()['live'])
            finally:
                if hasattr(self, 'p'):
                    self.stop(self.p)
                fixture.stdin.write('quit\n')
                fixture.stdin.close()
                fixture.wait(timeout=8)

    def test_audio(self):
        with sp.Popen(["node", ROOT.parent / "android/bin/fixture.mjs", "--ephemeral"],
                      stdin=sp.PIPE, stdout=sp.PIPE, text=True) as fixture:
            try:
                config = json.loads(fixture.stdout.readline())
                self.assertTrue(config["origin"].startswith("http://127.0.0.1:"))
                self.audio(config["origin"], config["pass"], "north", "brp", fixture)
                self.audio(config["origin"], config["pass"], "legacy", "mp3")
            finally:
                if hasattr(self, "p"):
                    self.stop(self.p)
                fixture.stdin.write("quit\n")
                fixture.stdin.close()
                fixture.wait(timeout=8)

    def test_formats(self):
        self.start()
        for ext in ["jpg", "webp"]:
            file = self.home / ("red." + ext)
            sp.run(["ffmpeg", "-loglevel", "error", "-f", "lavfi", "-i", "color=red:s=64x32",
                    "-frames:v", "1", file], check=True)
            ok, red, green, blue, alpha = json.loads(self.ask("image " + file.name))
            self.assertTrue(ok and red > 230 and max(green, blue) < 20 and alpha == 255)

    def test_fallback(self):
        for code in (404, 403, 429):
            self.start()
            self.view("connect " + self.origin)
            feed = self.public([{"id": "test", "brp": True}])
            self.schedule(feed, "test", ["one"])
            self.images(1)
            self.assertTrue(self.view("transport 5 1")["tuning"])
            peer, _, _ = self.accept("/brp/1/test/control")
            reply(peer, f"{code} Unavailable")
            if code == 404:
                peer, _, _ = self.accept("/test.mp3")
                reply(peer, "403 Forbidden")
            self.assertFalse(self.wait(lambda v: not v["playing"], seconds=6)["tuning"])
            self.assertFalse(select.select([self.server], [], [], .1)[0])
            self.stop(self.p)


class Staging(Playback):
    def setUp(self):
        super().setUp()
        self.url = os.environ["BLOODLET_STAGING_ORIGIN"]
        self.password = os.environ["STAGING_LISTENER"]
        self.assertRegex(self.url, r"^https://[a-zA-Z0-9.-]+(:[0-9]+)?$")
        self.assertTrue(self.password)

    def test_formats(self):
        for protocol in ["brp", "mp3"]:
            self.audio(self.url, self.password, "signal-check", protocol)
            time.sleep(.5)

    def test_listener(self):
        self.start("bus")
        self.view("volume 0")
        self.view("connect " + self.url)
        self.wait(lambda v: v["challenge"], seconds=13)
        self.view("login listener " + self.password)
        v = self.wait(lambda v: v["shown"] == 1 and "track" in v["data"], seconds=20)
        self.assertEqual(v["playing"], 0)
        self.bus("call", *self.player, "Play")
        self.wait(lambda v: v["live"] and v["brp"], seconds=9)
        self.assertIn("lastStation=signal-check", self.ini.read_text())
        self.assertIn("Playing", self.bus("get-property", *self.player, "PlaybackStatus"))
        self.assertIn("Signal check", self.bus("get-property", *self.player, "Metadata"))
        self.wait(lambda s: s["data"]["start"] > v["data"]["start"], seconds=14)
        time.sleep(8)
        self.assertTrue(self.view()["live"])
        self.bus("call", *self.player, "Pause")
        self.assertFalse(self.view()["playing"])
        time.sleep(.5)
        self.bus("call", *self.player, "PlayPause")
        self.wait(lambda v: v["live"] and v["brp"], seconds=9)
        time.sleep(8)
        self.assertTrue(self.view()["live"])
        self.assertFalse(self.view("sleep 1")["live"])
        time.sleep(.5)
        self.view("sleep 0")
        self.wait(lambda v: v["live"] and v["brp"], seconds=9)
        self.view("account 5")
        self.assertIn("Stopped", self.bus("get-property", *self.player, "PlaybackStatus"))
        saved = self.ini.read_text()
        self.assertFalse(self.password in saved or base64.b64encode(("listener:" + self.password).encode()).decode() in saved)


if __name__ == "__main__":
    unittest.main(verbosity=2)
