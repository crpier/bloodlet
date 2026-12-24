import {test} from "node:test";
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {mkdtemp,rm,writeFile} from "node:fs/promises";
import {randomBytes} from "node:crypto";
import {chromium} from "playwright-core";
import {start} from "../tools/local.mjs";
import {store} from "../tools/publish.mjs";

test("private covers preserve the clock and the player follows upcoming and recent plays",async t=>{
  const dir=await mkdtemp(".local/history-");
  t.after(()=>rm(dir,{recursive:true}));
  const files=["A","B","C","D"].map(title=>{
    const file=`${dir}/${title}.mp3`;
    const label=["B","D"].includes(title)?`${title} with a longer title on two lines`:title;
    execFileSync("ffmpeg",["-nostdin","-loglevel","error","-f","lavfi","-i","anullsrc=r=44100:cl=stereo",
      "-t","3","-metadata",`title=${label}`,"-metadata","album=An album","-metadata","artist=An artist","-c:a","libmp3lame",file]);
    return file;
  });
  const station={id:"one",name:'One & Two <live> "$&"',files,epoch_ms:1767225600000,access:"restricted"};
  const config={stations:[station,{...station,id:"two",name:"Two",history:2,rotation:"shuffle"}],
    roles:[{name:"audience",permissions:["listen"]}],users:[{name:"listener",secret:"PASS"}],
    grants:[{user:"listener",role:"audience",server:true}]};
  const password=randomBytes(16).toString("hex");
  const server=await start({config,privateOnly:true,secrets:{PASS:password}});
  t.after(()=>server.runtime.dispose());
  const before=await server.internal("backup");
  const image=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=","base64");
  station.artwork=dir+"/test.png";
  await writeFile(station.artwork,image);
  const {catalog}=await server.reload(config);
  const {release}=await server.internal("backup");
  const waveform=Buffer.from(Array.from({length:144},(_,i)=>i*255/143)).toString("base64");
  for (const t of catalog.tracks) t.waveform=waveform;
  const {name,...paired}=catalog;
  release.stations[0].key=await store(server.bucket,Buffer.from(JSON.stringify(paired)),"catalog");
  const revision=await store(server.bucket,Buffer.from(JSON.stringify(release)),"release");
  await server.internal("activate",{revision});
  const after=await server.internal("backup");
  assert.deepEqual(after.channels[0].plan,before.channels[0].plan);
  const url=`/api/stations/one/art/${catalog.tracks[0].id}`;
  assert.equal((await fetch(server.origin+url)).status,401);
  const schedule=server.origin+"/api/stations/one/now?schedule=1";
  assert.equal((await fetch(schedule)).status,401);
  const now=await (await fetch(schedule,{headers:{Authorization:"Basic "+Buffer.from(`listener:${password}`).toString("base64")}})).json();
  const plays=[...now.recent.toReversed(),now,...now.upcoming];
  assert.equal(now.track.waveform,waveform);
  assert.ok([...now.recent,...now.upcoming].every(p=>p.track.waveform===undefined));
  assert.equal(plays.length,7);
  for (const [i,play] of plays.entries()) {
    assert.equal(play.track.key,undefined);
    if (i) {
      assert.equal(play.start,plays[i-1].end);
      assert.equal(play.track.index,(plays[i-1].track.index+1)%4);
    }
  }
  const browser=await chromium.launch({executablePath:process.env.CHROMIUM||"/usr/bin/chromium"});
  t.after(()=>browser.close());
  const page=await browser.newPage({httpCredentials:{origin:server.origin,username:"listener",password},
    viewport:{width:320,height:760}});
  page.setDefaultTimeout(7500);
  const errors=[];
  page.on("pageerror",error=>errors.push(error.message));
  // Hold back the entire client. The first HTML response should already
  // be a usable directory, including private artwork and missing sleeves.
  const gate=Promise.withResolvers();
  await page.route("**/player.js",async route=>{await gate.promise;await route.continue();},{times:1});
  const response=await page.goto(server.origin,{waitUntil:"commit"});
  const first=await response.text();
  assert.doesNotMatch(first,/Connecting|<live>/);
  assert.match(response.headers()["cache-control"],/no-store/);
  await page.waitForFunction(()=>document.querySelector("#stations img")?.naturalWidth===1);
  const card=page.locator("#stations a").first();
  assert.equal(await card.locator("b").textContent(),station.name);
  assert.equal(await card.getAttribute("href"),"/play/one");
  assert.equal(await page.textContent("#stations .print strong"),"An album");
  const initial=await card.locator("span").textContent();
  assert.match(initial,/^[ABCD]/);
  await card.focus();
  gate.resolve();
  await page.waitForLoadState("domcontentloaded");
  assert.ok(await card.evaluate(node=>document.activeElement===node));
  await page.waitForFunction(title=>document.querySelector("#stations a span").textContent!==title,initial);
  await page.click("a[href='/play/one']");
  await page.waitForFunction(()=>document.querySelector("#cover")?.naturalWidth===1 &&
    document.querySelector("#tracks img")?.naturalWidth===1);
  assert.match(await page.getAttribute("#cover","src"),/^\/api\/stations\/one\/art\//);
  assert.equal(await page.locator(".controls select").count(),0);
  assert.equal(await page.locator("#live").count(),0);
  assert.equal(await page.locator("#tracks li").count(),3);
  assert.equal(await page.locator("#upcoming li").count(),3);
  await page.waitForFunction(()=>[...document.querySelectorAll(".schedule img")]
    .filter(img=>img.naturalWidth===1).length===6);
  assert.equal(await page.locator(".schedule button").count(),0);
  assert.equal(await page.textContent("#album"),"An album");
  await page.waitForFunction(()=>document.querySelector("audio").currentTime>.25);
  assert.equal((await page.textContent("#play")).trim(),"");
  assert.equal(await page.getAttribute("#play","aria-label"),"Tune out");
  assert.equal(await page.locator("#play .meter path").count(),4);
  await page.waitForSelector('#play .meter[opacity="1"]',{state:"attached"});
  // Chromium can animate a definition while painting a static <use> copy.
  const barHeight=()=>document.querySelector("#play .meter path:nth-child(3)").getBoundingClientRect().height;
  const height=await page.evaluate(barHeight);
  assert.ok(height>0);
  await page.waitForFunction(h=>Math.abs(document.querySelector("#play .meter path:nth-child(3)")
    .getBoundingClientRect().height-h)>1,height);
  const controlTop=()=>page.evaluate(()=>document.querySelector("#play").getBoundingClientRect().top+scrollY);
  const beforeChange=await controlTop();
  assert.ok(await page.evaluate(()=>{
    const canvas=document.querySelector("#wave"),{width:w,height:h}=canvas;
    const data=canvas.getContext("2d").getImageData(0,0,w,h).data;
    const area=(lo,hi)=>{
      let n=0;
      for (let y=0;y<h;y++) for (let x=lo;x<hi;x++) if (data[(y*w+x)*4+3]) n++;
      return n;
    };
    return area(Math.floor(.75*w),w)>area(0,Math.floor(w*.25))*3;
  }));
  await page.click("#enlarge");
  await page.waitForSelector("#art-view[open]");
  assert.equal(await page.textContent("#art-label"),"An album");
  await page.keyboard.press("Escape");
  await page.click("#outside");
  await page.waitForSelector("#links:popover-open");
  assert.equal(await page.getAttribute("#playlist","href"),"/one.mp3.m3u");
  await page.keyboard.press("Escape");
  const [current,next]=await page.evaluate(()=>[document.querySelector("#title").textContent,
    document.querySelector("#upcoming b").textContent]);
  await page.waitForFunction(([current,next])=>document.querySelector("#title").textContent===next &&
    document.querySelector("#tracks b").textContent===current,[current,next]);
  assert.ok(Math.abs((await controlTop())-beforeChange)<2,"transport moved at track change");
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await page.setViewportSize({width:1280,height:900});
  assert.ok(await page.evaluate(()=>document.querySelector("#upcoming").getBoundingClientRect().right <
    document.querySelector("#tracks").getBoundingClientRect().left));
  await page.click("#play");
  assert.equal(await page.getAttribute("#play","aria-label"),"Tune in");
  assert.equal(await page.getAttribute("audio","src"),null);
  await page.waitForFunction(()=>document.querySelector("#play .bead").getAttribute("d"));
  await page.waitForFunction(()=>Number(document.querySelector("#play .splash").getAttribute("opacity"))>0);
  await page.waitForFunction(()=>document.querySelector("#play .splash").getAttribute("opacity")==="0");
  assert.equal(await page.getAttribute("#play .meter","opacity"),"0");
  // Pointer feedback must leave playback, volume and the hit areas alone.
  const volume=page.locator("#volume");
  const value=await volume.inputValue(),bounds=await volume.boundingBox();
  await volume.hover();
  await page.waitForFunction(()=>getComputedStyle(document.querySelector("#volume")).getPropertyValue("--halo"));
  assert.deepEqual(await volume.boundingBox(),bounds);
  assert.equal(await volume.inputValue(),value);
  await page.hover("#enlarge");
  await page.waitForFunction(()=>getComputedStyle(document.querySelector("#enlarge"),"::before").opacity==="1");
  assert.equal(await page.locator("#art-view[open]").count(),0);
  assert.equal(await page.getAttribute("audio","src"),null);
  await page.goBack();
  await page.goForward();
  await page.waitForSelector(".schedule");
  assert.equal(await page.getAttribute("audio","src"),null);
  await page.emulateMedia({reducedMotion:"reduce"});
  await page.selectOption("#station","two");
  assert.equal(await page.getAttribute("#play .meter","opacity"),"1");
  assert.equal(await page.locator("#play").evaluate(el=>el.getAnimations({subtree:true}).length),0);
  await page.waitForFunction(()=>document.querySelector("audio").currentTime>.25);
  await page.waitForSelector(".deck .sleeve strong");
  assert.equal(await page.textContent(".deck .sleeve strong"),"An album");
  assert.equal(await page.textContent("#station-name"),"Two");
  await page.hover("#enlarge");
  assert.equal(await page.locator("#enlarge .print").evaluate(el=>getComputedStyle(el).transform),"none");
  assert.equal(await page.locator("#tracks li").count(),2);
  assert.equal(await page.locator("#upcoming li").count(),3);
  assert.equal(await page.locator(".schedule img[src]").count(),0);
  assert.deepEqual(errors,[]);
});
