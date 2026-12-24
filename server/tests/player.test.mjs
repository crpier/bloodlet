import {test} from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";

const {instance:{exports:core}}=await WebAssembly.instantiate(await readFile(".local/player.bin"));
core.__wasm_call_ctors();

test("Wasm listener projection keeps the preview, media target and mute independent",t=>{
  const size=core.bl_listener_size(),p=core.blood_alloc(size,16);
  t.after(()=>core.blood_free(p,size));
  const read=()=>Array.from(new Uint32Array(core.memory.buffer,p,7));
  core.bl_listener_init(p,2,0,34);
  core.bl_route(p,1,1);
  core.bl_route(p,2,1);
  assert.deepEqual(read(),[2,1,1,0,1,0,34]);
  core.bl_transport(p,1);
  core.bl_mute(p);
  core.bl_transport(p,2);
  assert.deepEqual(read(),[2,1,1,0,1,34,34]);
  core.bl_route(p,0,0);
  assert.deepEqual(read(),[1,1,2,1,0,34,34]);
});

test("Wasm block scheduling matches packet clipping at real clock magnitudes",t=>{
  const size=core.bl_receiver_size(),p=core.blood_alloc(size,16);
  t.after(()=>core.blood_free(p,size));
  const start=1767225600000*48;
  for (const elapsed of [0,647,648,8400,47999,48000,71480]) {
    for (const delay of [0,3552,48000,60000]) {
      for (const grant of [2000,84000]) {
        const now=start+elapsed,until=now+grant,end=start+72000;
        core.bl_receiver_init(p);
        assert.equal(core.bl_probe(p,0,now+240,now+240,480,1n,BigInt(until)),250);
        const requested=core.bl_request(p,BigInt(now));
        assert.equal(requested,58);
        const first=Math.max(0,Math.floor((elapsed+312)/960)-8);
        const count=Math.min(requested,Math.ceil((end-start+312)/960)-first);
        const cue=[1,start,end-start,312,first,count,400,count*400];
        assert.equal(core.bl_cue(p,...cue.map(BigInt)),2);
        const origin=start-312+first*960;
        const output=now+delay+1200;
        let from,frames=0;
        for(let i=0;i<count;i++) {
          const args=[origin+i*960,start,end,output,until];
          const span=Number(core.bl_playable(...args.map(BigInt)));
          if (!span) continue;
          from??=i*960+(span>>10);
          frames+=span%1024;
        }
        assert.equal(core.bl_schedule(p,now+delay,0,0),Number(frames>0));
        const [offset,at,when,skip,duration]=new Float64Array(core.memory.buffer,p,5);
        assert.equal(offset,now);
        assert.equal(at,now);
        assert.equal(Math.round(duration*48000),frames);
        if (frames) {
          assert.equal(Math.round(skip*48000),from);
          assert.equal(Math.round(when*48000),1200);
        }
      }
    }
  }
});
