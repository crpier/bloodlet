import {test} from "node:test";
import assert from "node:assert/strict";
import {execFileSync,spawn} from "node:child_process";
import {mkdtemp,rm} from "node:fs/promises";
import {chromium} from "playwright-core";
import {start} from "../tools/local.mjs";

test("reject mixed rates; Chromium and VLC cross boundaries after offline preparation",async t=>{
  const dir=await mkdtemp(".local/rates-");
  t.after(()=>rm(dir,{recursive:true}));
  const files=[44100,48000].map(rate=>{
    const file=`${dir}/${rate}.mp3`;
    execFileSync("ffmpeg",["-nostdin","-loglevel","error","-f","lavfi","-i",
      `anullsrc=r=${rate}:cl=stereo`,"-t","4","-c:a","libmp3lame","-b:a","320k",file]);
    return file;
  });
  const config={id:"mixed",name:"Mixed",access:"public",epoch_ms:1767225600000,files};
  await assert.rejects(start({config}),/one sample rate/);
  const copy=`${dir}/compatible.mp3`;
  execFileSync("ffmpeg",["-nostdin","-loglevel","error","-i",files[1],"-af",
    "aresample=44100:resampler=soxr:precision=28","-ac","2","-c:a","libmp3lame","-b:a","320k",copy]);
  const server=await start({config:{...config,files:[files[0],copy]}});
  t.after(()=>server.runtime.dispose());
  const browser=await chromium.launch({executablePath:process.env.CHROMIUM||"/usr/bin/chromium",args:["--mute-audio"]});
  t.after(()=>browser.close());
  const page=await browser.newPage();
  const errors=[];
  page.on("pageerror",e=>errors.push(e.message));
  const vlc=spawn("cvlc",["--no-video","--aout=dummy","--no-one-instance","--no-media-library","-vv",server.origin+"/mixed.mp3"]);
  t.after(()=>{vlc.kill();});
  let log="";
  vlc.stderr.on("data",d=>log+=d);
  await page.goto(server.origin+"/play/mixed");
  await page.waitForSelector("#tracks li");
  await page.click("#play");
  await page.waitForFunction(()=>document.querySelector("audio").currentTime>12,null,{timeout:21000});
  assert.deepEqual(errors,[]);
  assert.ok(log.includes("44100 Hz Stereo") && vlc.exitCode===null);
  assert.equal(log.match(/decoder error/g)?.length??0,0);
});
