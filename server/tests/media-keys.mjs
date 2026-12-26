// Linux integration check: drive Chromium via the same MPRIS calls as desktop
// media keys. Only address a private bus, never the user's running players.
import {test} from "node:test";
import assert from "node:assert/strict";
import {execFileSync,spawn} from "node:child_process";
import {once} from "node:events";
import {mkdtemp,rm,writeFile} from "node:fs/promises";
import {setTimeout as delay} from "node:timers/promises";
import {chromium} from "playwright-core";
import {start} from "../tools/local.mjs";

test("Linux media keys resume and cycle live stations independently of previews",{
  skip:process.platform!=="linux",timeout:60000
},async t=>{
  const dir=await mkdtemp(".local/keys-");
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=dir+"/silent.mp3";
  execFileSync("ffmpeg",["-nostdin","-v","error","-i","web/media-session.flac","-ar","44100","-ac","2",file]);
  const server=await start({config:{stations:["opus","mp3"].map(id=>({
    id,name:id,files:[file],access:"public",brp:id==="opus",epoch_ms:1767225600000
  }))}});
  t.after(()=>server.runtime.dispose());

  const conf=dir+"/session.conf";
  await writeFile(conf,`<busconfig><type>session</type><listen>unix:tmpdir=/tmp</listen>
    <policy context="default"><allow own="*"/><allow send_destination="*"/><allow receive_sender="*"/></policy>
    </busconfig>`);
  const bus=spawn("dbus-daemon",["--nofork","--print-address=1","--config-file="+conf]);
  t.after(()=>bus.kill());
  const address=String((await once(bus.stdout,"data"))[0]).trim();
  assert.match(address,/^unix:/);
  const call=(...args)=>execFileSync("busctl",["--address="+address,...args],{encoding:"utf8"});
  const browser=await chromium.launch({executablePath:process.env.CHROMIUM||"/usr/bin/chromium",
    headless:false,args:["--ozone-platform=headless","--disable-gpu","--alsa-output-device=null"],
    env:{...process.env,DISPLAY:"",WAYLAND_DISPLAY:"",PULSE_SERVER:"unix:/nonexistent",DBUS_SESSION_BUS_ADDRESS:address}});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:320,height:760}});
  page.setDefaultTimeout(7500);
  await page.goto(server.origin);
  await page.click("#stations a[href='/play/opus']");
  await page.waitForSelector("#play.active");
  const name=call("list","--no-legend").match(/org\.mpris\.MediaPlayer2\.\S+/)?.[0];
  assert.ok(name,"Chromium did not register a media player");
  const path=[name,"/org/mpris/MediaPlayer2","org.mpris.MediaPlayer2.Player"];
  async function expectState(state) {
    for (let i=0;i<60;i++) {
      if (call("get-property",...path,"PlaybackStatus").includes(`"${state}"`)) return;
      await delay(50);
    }
    assert.fail(`Expected ${state}, got ${call("get-property",...path,"PlaybackStatus")}`);
  }
  for (const id of ["opus","mp3"]) {
    await expectState("Playing");
    const other=id==="opus"?"mp3":"opus";
    await page.selectOption("#station",other);
    await page.waitForSelector("#listening");
    assert.equal(await page.getAttribute("#listening","href"),`/play/${id}`);
    const background=await browser.newPage();
    for (const [pause,play] of [["Pause","Play"],["PlayPause","PlayPause"]]) {
      call("call",...path,pause);
      await expectState("Paused");
      assert.equal(await page.getAttribute("audio","src"),null);
      const resumed=id==="opus" ? page.waitForResponse(r=>r.url().includes("/opus/music?") && r.ok()) : null;
      call("call",...path,play);
      await expectState("Playing");
      if (resumed) assert.equal(new URL((await resumed).url()).searchParams.get("warm"),"1");
      else await page.waitForFunction(()=>document.querySelector("audio").currentTime>.25);
      assert.equal(await page.evaluate(()=>navigator.mediaSession.metadata.album),id);
      assert.equal(await page.getAttribute("#play","aria-label"),"Tune in");
    }
    await background.close();
    await page.bringToFront();
    call("call",...path,id==="opus"?"Next":"Previous");
    await page.waitForFunction(id=>navigator.mediaSession.metadata.album===id,other);
    await expectState("Playing");
    assert.equal(new URL(page.url()).pathname,`/play/${other}`);
    assert.equal(await page.inputValue("#station"),other);
    if (other==="mp3") await page.waitForFunction(()=>document.querySelector("audio").currentTime>.25);
  }
  // A media key without a preview updates the address, not just the audio.
  await page.evaluate(()=>window.dispatchEvent(new KeyboardEvent("keydown",{key:"MediaTrackNext"})));
  await page.waitForFunction(()=>navigator.mediaSession.metadata.album==="mp3");
  assert.equal(new URL(page.url()).pathname,"/play/mp3");
  assert.equal(await page.inputValue("#station"),"mp3");
});
