import {after, before, test} from "node:test";
import assert from "node:assert/strict";
import {readFile, writeFile, mkdtemp, rm} from "node:fs/promises";
import {execFileSync} from "node:child_process";
import {randomBytes} from "node:crypto";
import {fixture, start} from "../tools/local.mjs";
import {publisher} from "../tools/publish.mjs";

let server;
const api = "/api/stations/after-hours";
const get = (path, init) => fetch(server.origin+path, {signal:AbortSignal.timeout(10000), ...init});
before(async () => { server = await fixture(); });
after(async () => { await server?.close(); });

test("import preserves real CBR and VBR frames and rejects broken files", async () => {
  const tmp = await mkdtemp(".local/test-");
  try {
    const path = `${tmp}/test.mp3`;
    for (const [i, source] of server.files.entries()) {
      const original = await readFile(source);
      await writeFile(path, original);
      const {start, offsets} = publisher(path);
      assert.deepEqual(await readFile(path), original);
      const stored = await server.bucket.get(server.catalog.tracks[i].key);
      assert.deepEqual(Buffer.from(await stored.arrayBuffer()),original.subarray(start,start+offsets.at(-1)));
      await writeFile(path, original.subarray(0,-1));
      assert.throws(() => publisher(path), /truncated frame/);
    }
    await writeFile(path, "renamed text file");
    assert.throws(() => publisher(path), /expected MPEG/);
  } finally { await rm(tmp,{recursive:true}); }
});

test("HTTP discovery, now playing and history use the same station clock", async () => {
  assert.equal((await get("/ready")).status,200);
  const [info] = await (await get("/api/stations")).json();
  assert.equal(info.id, server.catalog.id);
  const curr = await (await get(api+"/now")).json();
  assert.ok(curr.start <= curr.tick && curr.tick < curr.end);
  assert.equal(curr.end-curr.start,curr.track.duration);
  assert.equal(curr.track.key,undefined);
  const history = await (await get(api+"/history?limit=5")).json();
  assert.equal(history.length,5);
  for (let i=1;i<history.length;i++) assert.equal(history[i].end,history[i-1].start);
  assert.equal((await get(api+"/history?limit=101")).status,400);
  assert.match(await (await get("/after-hours.mp3.m3u")).text(),/\/after-hours\.mp3\n$/);
  assert.equal((await get("/unknown")).status,404);
});

test("offline 44.1 kHz file import strips Info and ID3 and serves an MP3-only station",async () => {
  const tmp = await mkdtemp(".local/file-");
  const path = `${tmp}/archive.mp3`;
  const password = randomBytes(16).toString("hex");
  const headers = {Authorization:"Basic "+Buffer.from(`listener:${password}`).toString("base64")};
  const config = {id:"archive",name:"Archive",epoch_ms:1767225600000,demo:false,files:[path]};
  let archive;
  try {
    execFileSync("ffmpeg",["-nostdin","-v","error","-f","lavfi","-i","sine=frequency=440:duration=2",
      "-ar","44100","-ac","2","-c:a","libmp3lame","-b:a","192k","-metadata","title=Horizon",path]);
    const original = await readFile(path);
    await assert.rejects(start({config}),/BLOODLET_PASSWORD/);
    archive = await start({config,password});
    const track = archive.catalog.tracks[0];
    assert.equal(track.title,"Horizon");
    assert.equal(track.rate,44100);
    assert.equal(track.duration,Math.round(track.frames*1152*48000/44100));
    const body = Buffer.from(await (await archive.bucket.get(track.key)).arrayBuffer());
    assert.ok(original.indexOf("Info")>0 && !body.subarray(0,100).includes("Info"));
    assert.deepEqual(await readFile(path),original);
    const data = await (await fetch(archive.origin+"/api/stations/archive",{headers})).json();
    assert.equal(data.brp,false);
    assert.equal((await fetch(archive.origin+"/brp/1/music",{headers})).status,404);
  } finally {await archive?.runtime.dispose(); await rm(tmp,{recursive:true});}
});

test("SSE follows the next boundary with no second listener stream", async () => {
  const stream = await get(api+"/events");
  const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader();
  try {
    let text = "";
    while (text.split("\n\n").length < 3) text += (await reader.read()).value;
    const [a,b] = text.trim().split("\n\n").map(s=>JSON.parse(s.slice(6)));
    assert.equal(a.end,b.start);
    assert.notEqual(a.track.id,b.track.id);
  } finally {await reader.cancel();}
});

test("the local account protects stream, metadata, assets and BRP",async () => {
  const password = randomBytes(16).toString("hex");
  const locked = await fixture(password);
  const headers = {Authorization:"Basic "+Buffer.from(`listener:${password}`).toString("base64")};
  try {
    for (const route of ["/after-hours","/after-hours.mp3",api+"/now",api+"/events",
      "/player.wasm","/brp/1/control","/brp/1/music"]) {
      const r = await fetch(locked.origin+route);
      assert.equal(r.status,401);
      assert.match(r.headers.get("WWW-Authenticate"),/^Basic/);
    }
    const info = await fetch(locked.origin+api,{headers});
    assert.equal(info.status,200);
    const stream = await fetch(locked.origin+"/after-hours",{headers});
    assert.equal(stream.status,200);
    await stream.body.cancel();
  } finally {await locked.close();}
});

test("continuous MP3 is paced, decodes across boundaries and tolerates a stalled peer",async () => {
  const stalled = await get("/after-hours");
  const started = Date.now();
  const active = await get("/after-hours.mp3");
  assert.equal(active.headers.get("content-type"),"audio/mpeg");
  const reader = active.body.getReader();
  const chunks = [];
  let bytes = 0;
  const periodBytes = server.catalog.tracks.reduce((n,t)=>n+t.size,0);
  try {
    while (bytes < periodBytes+4096) {
      const {value,done} = await reader.read();
      assert.equal(done,false);
      chunks.push(value);
      bytes += value.length;
    }
    const elapsed = Date.now()-started;
    assert.ok(elapsed > 4000 && elapsed < 9500,`delivery took ${elapsed} ms`);
    const raw = Buffer.concat(chunks);
    assert.equal(raw[0],255);
    assert.ok(raw.subarray(0,4096).equals(raw.subarray(periodBytes,periodBytes+4096)));
    const pcm = execFileSync("ffmpeg",["-v","error","-f","mp3","-i","pipe:0","-f","s16le","pipe:1"],
      {input:raw, maxBuffer:4*1024*1024});
    assert.ok(pcm.length > 8*48000*4);
  } finally { await Promise.all([reader.cancel(),stalled.body.cancel()]); }
});

test("BRP clock probe and warm seek return the exact private range", async t => {
  const socket = new WebSocket(server.origin.replace("http:", "ws:")+"/brp/1/control");
  t.after(()=>socket.close());
  const reply = await new Promise((resolve,reject) => {
    const timeout = setTimeout(()=>reject(Error("No clock echo")),3000);
    socket.onopen = () => socket.send("1234");
    socket.onmessage = event => {
      const msg = JSON.parse(event.data);
      if (msg.echo === "1234") {clearTimeout(timeout); resolve(msg);}
    };
  });
  assert.equal(reply.until-reply.sent,60*48000);
  const endpoint = `/brp/1/music?at=${reply.sent}&warm=1&rev=1&count=30`;
  assert.equal((await get(endpoint)).status,403);
  const read=path=>get(path,{headers:{"BRP-Session":reply.session}});
  const response = await read(endpoint);
  assert.equal(response.status,200);
  const cue = JSON.parse(response.headers.get("BRP-Cue"));
  const track = server.catalog.tracks.find(t=>t.id===cue.id);
  assert.equal(cue.first,Math.max(0,Math.floor((reply.sent-cue.start+312)/960)-8));
  const original = await server.bucket.get(track.opus);
  const bytes = Buffer.from(await original.arrayBuffer());
  assert.deepEqual(Buffer.from(await response.arrayBuffer()),
    bytes.subarray(cue.first*400,(cue.first+cue.count)*400));
  assert.equal((await read(endpoint.replace("rev=1","rev=2"))).status,409);
  assert.equal((await read(endpoint.replace("count=30","count=2"))).status,400);
});
