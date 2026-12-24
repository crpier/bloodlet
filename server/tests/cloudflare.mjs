// Explicit opt-in remote smoke test against the dedicated private staging release.
import {test} from "node:test";
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {chromium} from "playwright-core";

import {stagingOrigin} from "./staging-origin.mjs";

const origin=stagingOrigin();
const {STAGING_LISTENER,STAGING_MONITOR}=process.env;
if (!STAGING_LISTENER || !STAGING_MONITOR) throw Error("Missing staging accounts");
const api="/api/stations/signal-check";
const get=(path,name,password)=>fetch(origin+path,{
  headers:name?{Authorization:"Basic "+Buffer.from(`${name}:${password}`).toString("base64")}:{},
  redirect:"error",signal:AbortSignal.timeout(30000)
});
const listener=path=>get(path,"listener",STAGING_LISTENER);
const monitor=path=>get(path,"monitor",STAGING_MONITOR);

test("Cloudflare challenges anonymous requests and enforces separate listener and monitor permissions",async()=>{
  assert.equal((await get("/health")).status,200);
  for (const path of ["/","/ready","/play/signal-check","/signal-check","/signal-check.mp3",
    "/listen/signal-check.mp3","/signal-check.m3u","/api/stations",api+"/now",api+"/history",
    api+"/events",api+"/art/cover","/player.wasm","/admin","/api/admin/stats",
    "/brp/1/signal-check/join","/brp/1/signal-check/control","/brp/1/signal-check/music"]) {
    const r=await get(path);
    assert.equal(r.status,401,path);
    assert.match(r.headers.get("WWW-Authenticate"),/^Basic/);
    await r.body?.cancel();
  }
  assert.equal((await listener("/ready")).status,200);
  assert.equal((await listener("/api/admin/sessions")).status,403);
  assert.equal((await monitor("/signal-check.mp3")).status,403);
  assert.equal((await monitor("/api/admin/stats")).status,200);
  const stations=await (await listener("/api/stations")).json();
  assert.deepEqual(stations.map(s=>s.id),["signal-check"]);
  const first=await (await listener("/")).text();
  assert.match(first,/href="\/play\/signal-check"/);
  assert.match(first,/<b>Signal check<\/b><span>[^<]+<\/span>/);
  assert.doesNotMatch(first,/Connecting/);
  assert.doesNotMatch(await (await monitor("/")).text(),/\/play\/signal-check/);
  assert.equal(stations[0].brp,true);
  assert.equal((await listener("/brp/1/signal-check/music")).status,403);
  assert.equal((await monitor("/brp/1/signal-check/control")).status,403);
});

test("private R2 delivers a full 320/192 kbps silent rotation over one legacy MP3 connection",async()=>{
  const r=await listener("/listen/signal-check.mp3");
  assert.equal(r.status,200);
  assert.equal(r.headers.get("content-type"),"audio/mpeg");
  const reader=r.body.getReader(),chunks=[];
  let bytes=0;
  const started=Date.now();
  try {
    while (bytes<560000) {
      const {done,value}=await reader.read();
      assert.equal(done,false);
      chunks.push(value);
      bytes+=value.length;
    }
    const samples=execFileSync("ffmpeg",["-nostdin","-v","error","-f","mp3","-i","pipe:0","-f","s16le","pipe:1"],
      {input:Buffer.concat(chunks),maxBuffer:6*1024*1024});
    assert.ok(samples.length>16*48000*4);
    assert.ok(Date.now()-started>9000);
  } finally {await reader.cancel();}
});

test("Chromium signs in and plays the private Cloudflare station",async t=>{
  const browser=await chromium.launch({executablePath:process.env.CHROMIUM||"/usr/bin/chromium",args:["--mute-audio"]});
  t.after(()=>browser.close());
  const page=await browser.newPage({httpCredentials:{origin,username:"listener",password:STAGING_LISTENER}});
  page.setDefaultTimeout(15000);
  const errors=[];
  page.on("pageerror",error=>errors.push(error.message));
  await page.addInitScript(()=>{
    const start=AudioBufferSourceNode.prototype.start;
    window.blocks=[];
    AudioBufferSourceNode.prototype.start=function(at,from,length){
      blocks.push({at,length});
      return start.call(this,at,from,length);
    };
  });
  await page.goto(origin+"/",{waitUntil:"domcontentloaded"});
  const music=page.waitForResponse(r=>r.url().includes("/signal-check/music?"));
  await page.click("a[href='/play/signal-check']");
  await page.waitForSelector("#tracks li");
  assert.equal(await page.getAttribute("#play","aria-label"),"Tune out");
  assert.equal((await page.textContent("#play")).trim(),"");
  assert.equal(await page.locator("#play .meter path").count(),4);
  assert.equal(await page.locator("#play #drop-icon").count(),1);
  assert.equal(await page.locator("#play .wave").count(),0);
  assert.equal(await page.locator("a[href='/admin']").count(),0);
  assert.equal(await page.locator("#tracks li").count(),3);
  assert.equal(await page.locator("#upcoming li").count(),3);
  assert.equal(await page.locator(".schedule button").count(),0);
  assert.equal(await page.locator("select:not(#station)").count(),0);
  assert.doesNotMatch(await page.textContent("#app"),/BRP|MP3|kbps|M3U/);
  assert.equal(await page.textContent("#station-name"),"Signal check");
  await page.click("#enlarge");
  await page.waitForSelector("#art-view[open]");
  await page.click("#close-art");
  await page.click("#outside");
  await page.waitForSelector("#links:popover-open");
  await page.keyboard.press("Escape");
  const title=await page.textContent("#title");
  const r=await music;
  assert.equal(r.status(),200);
  const cue=JSON.parse(r.headers()["brp-cue"]);
  assert.equal((await r.body()).length,cue.count*400);
  await page.waitForFunction(title=>blocks.length>=3 && document.querySelector("#title").textContent!==title,title);
  const sessions=await (await monitor("/api/admin/sessions")).json();
  const session=sessions.find(s=>s.format==="brp" && s.bytes>=cue.count*400);
  assert.ok(session);
  await page.goBack();
  await page.waitForSelector(".compact #play.active");
  assert.equal(await page.getAttribute("#play .meter","opacity"),"1");
  const scheduled=await page.evaluate(()=>blocks.length);
  await page.waitForFunction(n=>blocks.length>n,scheduled);
  await page.click("#return-player");
  await page.waitForSelector(".schedule");
  assert.ok((await (await monitor("/api/admin/sessions")).json()).some(s=>s.id===session.id));
  const second=await listener("/signal-check.mp3");
  assert.equal(second.status,200);
  try {assert.equal((await listener("/signal-check.mp3")).status,429);}
  finally {await second.body.cancel();}
  const disconnected=await fetch(origin+"/api/admin/sessions/"+session.id,{method:"DELETE",redirect:"error",
    headers:{Authorization:"Basic "+Buffer.from(`monitor:${STAGING_MONITOR}`).toString("base64"),"X-Bloodlet":"admin"}});
  assert.equal(disconnected.status,200);
  await page.waitForSelector("#play:not(.active)");
  assert.equal(await page.getAttribute("audio","src"),null);
  await page.focus("#volume");
  await page.keyboard.press("ArrowLeft");
  assert.equal(await page.inputValue("#volume"),"64");
  await page.addInitScript(()=>Object.defineProperty(window,"AudioDecoder",{value:undefined}));
  await page.reload({waitUntil:"domcontentloaded"});
  await page.waitForSelector("#tracks li");
  assert.equal(await page.getAttribute("#play","aria-label"),"Tune in");
  assert.equal(await page.inputValue("#volume"),"64");
  assert.ok(await page.evaluate(()=>document.querySelector("audio").paused));
  await page.click("#browse");
  await page.click("#stations a");
  await page.waitForFunction(()=>document.querySelector("audio").currentTime>1);
  assert.equal(await page.evaluate(()=>document.querySelector("audio").volume),.64);
  await page.click("#play");
  assert.deepEqual(errors,[]);
});
