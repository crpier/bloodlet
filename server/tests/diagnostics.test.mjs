import {test} from "node:test";
import assert from "node:assert/strict";
import {randomBytes} from "node:crypto";
import {DatabaseSync} from "node:sqlite";
import {Diagnostics} from "../worker/diagnostics.ts";
import {fixture} from "../tools/local.mjs";

const trace="0123456789abcdef",path="/internal/brp-diagnostics";

test("BRP capture defaults off",async t=>{
  const token=randomBytes(32).toString("hex"),s=await fixture("",{token});
  t.after(()=>s.close());
  assert.equal((await fetch(s.origin+path,{headers:{Authorization:`Bearer ${token}`}})).status,404);
});

test("synthetic BRP attempts: private correlation, delivery, errors, capacity and clear",async t=>{
  const token=randomBytes(32).toString("hex"),s=await fixture("",{token,brpDiagnostics:true});
  t.after(()=>s.close());
  await s.reload({...s.config,limit:1});
  const read=()=>s.internal("brp-diagnostics");
  const clear=Authorization=>fetch(s.origin+path,{method:"DELETE",headers:{Authorization}});
  assert.equal((await fetch(s.origin+path)).status,403);
  const music=(id,session="",query="")=>fetch(s.origin+"/brp/1/music"+query,{headers:{
    "BRP-Session":session,...(id?{"X-Bloodlet-Trace":id}:{})}});
  for (const id of ["",trace.toUpperCase(),trace+"0",trace.slice(1),"secret-not-hex!!"])
    assert.equal((await music(id)).status,403);
  assert.deepEqual(await read(),[]);
  const connect=id=>s.runtime.dispatchFetch(s.origin+"/brp/1/control",{headers:{Upgrade:"websocket","X-Bloodlet-Trace":id}});
  const {webSocket:socket}=await connect(trace);
  assert.ok(socket);
  const {sent,session}=await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(Error("missing clock")),3000);
    socket.addEventListener("message",e=>{clearTimeout(timer);resolve(JSON.parse(e.data));},{once:true});
    socket.accept();
  });
  const response=await music(trace,session,`?at=${sent}&warm=1&rev=1&count=30`);
  assert.equal(response.status,200);
  const bytes=(await response.arrayBuffer()).byteLength;
  assert.ok(bytes>0);
  assert.equal((await music(trace,session,`?at=${sent}&warm=1&rev=2&count=30`)).status,409);
  const retry="aaaaaaaaaaaaaaaa";
  assert.equal((await music(retry,session,`?at=${sent}&warm=1&rev=2&count=30`)).status,409);
  for (const track of s.catalog.tracks) await s.bucket.delete(track.opus);
  assert.equal((await music(trace,session,`?at=${sent}&warm=1&rev=1&count=30`)).status,502);
  assert.equal((await connect(retry)).status,429);
  assert.equal((await clear("Bearer wrong")).status,403);
  socket.close();
  let rows=await read();
  for (let i=0;i<30 && rows.at(-1)?.event!=="close";i++) {
    await new Promise(resolve=>setTimeout(resolve,25));rows=await read();
  }
  assert.deepEqual(rows.map(r=>[r.trace,r.event,r.code,r.bytes]),[
    [trace,"control",101,0],[trace,"music",200,bytes],[trace,"music",409,0],
    [trace,"music",502,0],[retry,"control",429,0],[trace,"close",1000,0]]);
  for (const row of rows) {
    assert.deepEqual(Object.keys(row).sort(),["at","bytes","code","elapsed","event","idle","trace"]);
    assert.ok(Number.isInteger(row.at) && Number.isInteger(row.elapsed) && row.elapsed>=0);
  }
  assert.ok(!JSON.stringify(await s.internal("backup")).includes(trace));
  assert.equal((await clear(`Bearer ${token}`)).status,200);
  assert.deepEqual(await read(),[]);
});

test("SQLite retention bounds writes, rows and age across restarts",async t=>{
  const db=new DatabaseSync(":memory:");
  t.after(()=>db.close());
  let alarm;
  const storage={transactionSync:fn=>fn(),setAlarm:at=>{alarm=at;},sql:{exec:(query,...args)=>{
    const rows=db.prepare(query).all(...args);
    return {one:()=>rows[0],toArray:()=>rows};
  }}};
  t.mock.timers.enable({apis:["Date"],now:100000});
  const d=new Diagnostics(storage);
  for (let i=0;i<241;i++) d.record(trace,"music",200);
  assert.equal(d.read().length,240);
  assert.equal(alarm,Date.now()+7*86400_000);
  for (let i=0;i<16384;i++) {
    if (i%240===0) t.mock.timers.tick(60000);
    d.record(trace,"music",502);
  }
  const restarted=new Diagnostics(storage),rows=restarted.read();
  assert.equal(rows.length,16384);
  assert.equal(rows[0].code,502);
  t.mock.timers.tick(7*86400_000);
  assert.deepEqual(restarted.read(),[]);
  await restarted.expire();
  assert.equal(db.prepare("SELECT count(*) AS n FROM brp_events").get().n,0);
});
