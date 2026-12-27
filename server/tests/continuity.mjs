import {chromium} from "playwright-core";
import {test} from "node:test";
import assert from "node:assert/strict";
import {fixture} from "../tools/local.mjs";

test("BRP decoder and Web Audio render preserve continuous PCM across HTTP blocks",t=>continuity(t));
test("BRP rejoins live when the first block arrives too late to play",t=>continuity(t,{late:true}));
test("BRP retains the session and continuous PCM after a dropped music GET",t=>continuity(t,{drop:true}));

async function continuity(t,{late=false,drop=false}={}) {
  const server=process.env.TEST_ORIGIN?{origin:process.env.TEST_ORIGIN}:await fixture();
  t.after(()=>server.close?.());
  const browser=await chromium.launch({executablePath:process.env.CHROMIUM||"/usr/bin/chromium",
    args:["--mute-audio"]});
  t.after(()=>browser.close());
  const page=await browser.newPage();
  const attempts=[];
  if (drop) await page.route("**/music?*",async route=>{
    const request=route.request();
    attempts.push([request.url(),request.headers()["brp-session"]]);
    if (attempts.length===3) return route.abort("connectionreset");
    if (attempts.length===4) await new Promise(resolve=>setTimeout(resolve,150));
    await route.continue();
  },{times:4});
  await page.addInitScript(delayFirst=>{
    if (delayFirst) {
      // Outlast even a full first read (58 × 20 ms), within the HTTP deadline.
      const request=window.fetch;
      window.fetch=async (...args)=>{
        const response=await request(...args);
        if (delayFirst && response.url.includes("/music?")) {
          delayFirst=false;
          await new Promise(resolve=>setTimeout(resolve,1200));
        }
        return response;
      };
    }
    const decode=AudioDecoder.prototype.decode,start=AudioBufferSourceNode.prototype.start;
    let packets=[],decoder;
    window.blocks=[];
    window.expired=0;
    AudioDecoder.prototype.decode=function(packet){
      // A late join can retire an entire decoder before the first start().
      // Its packets never contributed to the next decoder's PCM.
      if (decoder!==this && packets.length && !blocks.length) {
        expired+=packets.length;
        packets=[];
      }
      decoder=this;
      packets.push(packet);
      return decode.call(this,packet);
    };
    AudioBufferSourceNode.prototype.start=function(at,from,length){
      const channel=this.buffer.getChannelData(0).slice();
      blocks.push({at,from,length,channel,decoder,packets});
      packets=[];
      return start.call(this,at,from,length);
    };
    window.check=async ()=>{
      const blocks=window.blocks.slice();
      const last=blocks.at(-1),frames=Math.ceil((last.at+last.length)*48000)+128;
      const ctx=new OfflineAudioContext(1,frames,48000);
      const errors=[];
      let ref,decoded=[],position=0;
      for (const [i,b] of blocks.entries()) {
        if (b.packets.length*960!==b.channel.length)
          errors.push({block:i,packets:b.packets.length,frames:b.channel.length});
        if (!i || b.decoder!==blocks[i-1].decoder) {
          ref?.close();
          decoded=[];
          position=0;
          ref=new AudioDecoder({output:frame=>{
            const samples=new Float32Array(960);
            frame.copyTo(samples,{format:"f32-planar",planeIndex:0});
            decoded.push(samples);
            frame.close();
          },error:e=>{throw e;}});
          ref.configure({codec:"opus",sampleRate:48000,numberOfChannels:2});
          for (const item of blocks.filter(v=>v.decoder===b.decoder))
            for (const packet of item.packets) decode.call(ref,packet);
          await ref.flush();
        }
        let diff=0;
        for(let j=0;j<b.channel.length;j++,position++)
          diff=Math.max(diff,Math.abs(b.channel[j]-decoded[Math.floor(position/960)][position%960]));
        if (diff>.00001) errors.push({block:i,decodeError:diff});
        const node=ctx.createBufferSource();
        node.buffer=ctx.createBuffer(1,b.channel.length,48000);
        node.buffer.copyToChannel(b.channel,0);
        node.connect(ctx.destination);
        start.call(node,b.at,b.from,b.length);
      }
      ref?.close();
      const result=(await ctx.startRendering()).getChannelData(0);
      for(const [i,b] of blocks.entries()) {
        const begin=Math.round(b.at*48000),from=Math.round(b.from*48000),length=Math.round(b.length*48000);
        const prev=blocks[i-1];
        const gap=i?begin-Math.round((prev.at+prev.length)*48000):0;
        let diff=0,first=-1;
        for(let j=0;j<length;j++){
          const error=Math.abs(result[begin+j]-b.channel[from+j]);
          if (error>.00001 && first<0) first=j;
          diff=Math.max(diff,error);
        }
        if (gap || diff>.00001 || (prev?.decoder===b.decoder && from!==0))
          errors.push({block:i,gap,from,renderError:diff,first,length});
      }
      return errors;
    };
  },late);
  await page.goto(`${server.origin}/play/after-hours`,{waitUntil:"domcontentloaded"});
  await page.click("#play");
  await page.waitForFunction(n=>blocks.length>=n,late?3:drop?4:8,{timeout:22000});
  if (late) assert.ok(await page.evaluate(()=>expired>0),"expected a stale decoder before first playback");
  if (drop) {
    assert.equal(attempts.length,4);
    assert.equal(attempts[3][0],attempts[2][0]);
    assert.ok(attempts[2][1] && attempts[3][1]===attempts[2][1],"changed BRP session");
  }
  const errors=await page.evaluate(()=>check());
  assert.deepEqual(errors,[]);
}
