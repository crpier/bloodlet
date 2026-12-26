import {test, before, after} from "node:test";
import assert from "node:assert/strict";
import {mkdtemp, rm} from "node:fs/promises";
import {resolve} from "node:path";
import {pathToFileURL} from "node:url";
import {build} from "esbuild";

// Use the packaged station core with controllable R2 reads. A deferred
// response lets the station or listener change at a precise point in I/O.
let mp3,music,dir,Station,Ledger;
before(async()=>{
  dir=await mkdtemp(".local/recovery-");
  const outfile=`${dir}/worker.mjs`;
  await build({bundle:true,format:"esm",platform:"node",outfile,
    stdin:{contents:`export {mp3} from "./worker/stream";export {music} from "./worker/brp";
      export {Station,Ledger} from "./worker/station";`,resolveDir:process.cwd()},
    plugins:[{name:"station",setup(b){
      b.onResolve({filter:/station\.wasm$/},()=>({path:resolve(".local/station.wasm")}));
      b.onLoad({filter:/station\.wasm$/},()=>({contents:`import {readFileSync} from "node:fs";
        export default new WebAssembly.Module(readFileSync(".local/station.wasm"));`}));
    }}]});
  ({mp3,music,Station,Ledger}=await import(pathToFileURL(outfile)));
});
after(()=>rm(dir,{recursive:true,force:true}));

function station(start) {
  const track={id:"sample",key:"mp3/a",indexKey:"index/b",opus:"opus/c",title:"Sample",artist:"",
    channels:2,frames:1000,rate:48000,size:384000,duration:1152000};
  const spec={id:"test",name:"Test",access:"public",key:"catalog/test",listed:true,history:3,limit:0};
  return new Station(new Ledger(),spec,{id:spec.id,epoch:start,brp:true,tracks:[track],rotation:"sequential",seed:1});
}

for (const outcome of ["missing","outage","replaced","cancelled"]) {
  test(`MP3 read failure: ${outcome}`,async()=>{
    const start=Date.now()*48,controller=new AbortController();
    let active=station(start),reads=0,releases=0;
    const faults=[],wait=Promise.withResolvers(),started=Promise.withResolvers();
    const bucket={async get(){
      reads++;
      started.resolve();
      await wait.promise;
      if (outcome==="outage") throw Error("R2 unavailable");
      return null;
    }};
    const stream=mp3(bucket,{lag:5,burst:0,stall:2},{
      signal:controller.signal,current:()=>active,release:()=>releases++,
      commit:()=>{if (outcome==="replaced" && reads) controller.abort();},
      failed:async(play,due,down)=>{faults.push(down);controller.abort();}
    },false);
    const result=stream.getReader().read();
    await started.promise;
    if (outcome==="cancelled") controller.abort();
    if (outcome==="replaced") active=station(start);
    wait.resolve();
    assert.equal((await result).done,true);
    const obsolete=outcome==="cancelled" || outcome==="replaced";
    assert.deepEqual(faults,obsolete?[]:[outcome==="outage"]);
    assert.equal(reads,obsolete?1:2);
    assert.equal(releases,1);
  });
}

test("BRP only accounts a complete object range on the original connection",async()=>{
  for (const [reason,bytes,status] of [["rotation",400,409],["revoked",399,403],["",399,502],["",400,200]]) {
    const start=Date.now()*48,controller=new AbortController();
    let delivered=0;
    const bucket={async get(){return {
      checksums:{toJSON:()=>({sha256:"c"})},size:Math.ceil((1152000+312)/960)*400,
      async arrayBuffer(){
        if (reason) controller.abort(reason);
        return new ArrayBuffer(bytes);
      }
    };}};
    const result=await music(station(start),bucket,new URLSearchParams({at:start,rev:1,warm:0,count:1}),
      controller.signal,n=>delivered+=n);
    assert.equal(result.status,status);
    assert.equal(delivered,status===200?400:0);
  }
});
