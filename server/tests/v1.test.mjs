import {test} from "node:test";
import assert from "node:assert/strict";
import {randomBytes} from "node:crypto";
import {execFileSync} from "node:child_process";
import {mkdtemp,rm,writeFile,readFile,mkdir,copyFile} from "node:fs/promises";
import {fixture,start} from "../tools/local.mjs";
import {operator,pathsFor,store} from "./operator.mjs";
import {invoke} from "../tools/native.mjs";

const random=()=>randomBytes(32).toString("hex");
const alice=random(),bob=random(),owner=random(),token=random();
const secrets={ALICE:alice,BOB:bob,OWNER:owner};
const headers=(name,pw=secrets[name.toUpperCase()])=>({
  Authorization:`Basic ${Buffer.from(`${name}:${pw}`).toString("base64")}`,"X-Bloodlet":"admin"
});
const site=(files)=>({
  stations:[
    {id:"one",name:"One",epoch_ms:1767225600000,files,limit:2},
    {id:"two",name:"Two",epoch_ms:1767225600000,files:[files[1]],access:"authenticated"},
    {id:"secret",name:"Secret",epoch_ms:1767225600000,files,listed:false},
    {id:"open",name:"Open",epoch_ms:1767225600000,files,access:"public",rotation:"shuffle"}
  ],
  users:[{name:"alice",secret:"ALICE",groups:["friends"],limit:1},
    {name:"bob",secret:"BOB",groups:["friends"]},{name:"owner",secret:"OWNER"}],
  roles:[{name:"audience",permissions:["listen"]},{name:"admin",permissions:["manage","monitor","disconnect"]}],
  grants:[{group:"friends",stations:["one"],role:"audience"},
    {user:"alice",stations:["secret","one"],role:"audience"},{user:"owner",role:"admin",server:true}],
  limit:3,failures_per_minute:2
});
const api="/api/stations";
// An SSE chunk may contain part of an event or several events. A catalog
// edit can also update the upcoming list before the current track ends.
function scheduleEvents(response) {
  const reader=response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer="";
  return {
    cancel:()=>reader.cancel(),
    async next() {
      for (;;) {
        const end=buffer.indexOf("\n\n");
        if (end>=0) {
          const event=buffer.slice(0,end);
          buffer=buffer.slice(end+2);
          if (event.startsWith("data: ")) return JSON.parse(event.slice(6));
          continue;
        }
        const {value,done}=await reader.read();
        assert.ok(!done,"Station event stream ended early");
        buffer+=value;
      }
    }
  };
}
const request=(server,path,user,method="GET")=>fetch(server.origin+path,{
  method,headers:user?headers(user):{},signal:AbortSignal.timeout(12000)
});
const admin=async (server,path,method)=>{
  const res=await request(server,"/api/admin"+path,"owner",method);
  assert.equal(res.status,200);
  return res.json();
};
async function setup(t,opts={}) {
  const server=await fixture("",{secrets,token,...opts});
  t.after(()=>server.close());
  return server;
}

test("recursive directory order, M3U8 and PLS paths, object reuse, private art and ICY titles",async t=>{
  const s=await setup(t);
  const dir=await mkdtemp(".local/music-");
  t.after(()=>rm(dir,{recursive:true}));
  await mkdir(`${dir}/disc`);
  await copyFile(s.files[0],`${dir}/disc/2.mp3`);
  await copyFile(s.files[1],`${dir}/1.MP3`);
  await writeFile(`${dir}/list.m3u8`,"\uFEFF#EXTM3U\r\n1.MP3\r\ndisc/2.mp3\n");
  await writeFile(`${dir}/list.pls`,"[playlist]\nFile2=disc/2.mp3\nFile1=1.MP3\n");
  const paths=await pathsFor({directory:dir});
  for (const name of ["list.pls","list.m3u8"]) assert.deepEqual(await pathsFor({playlist:`${dir}/${name}`}),paths);
  await writeFile(`${dir}/bad.m3u`,"https://invalid.example/file.mp3");
  await assert.rejects(pathsFor({playlist:`${dir}/bad.m3u`}),/only local/);
  const image=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=","base64");
  await writeFile(`${dir}/cover.png`,image);
  const config=site(s.files);
  config.stations[0]={...config.stations[0],files:[],directory:dir,artwork:`${dir}/cover.png`};
  const {catalog}=await s.reload(config);
  assert.equal(catalog.tracks[0].key,s.catalog.tracks[1].key);
  assert.equal(catalog.tracks[1].indexKey,s.catalog.tracks[0].indexKey);
  const url=`${api}/one/art/${catalog.tracks[0].id}`;
  assert.equal((await request(s,url)).status,401);
  const imageResponse=await request(s,url,"alice");
  assert.deepEqual(Buffer.from(await imageResponse.arrayBuffer()),image);
  const etag=imageResponse.headers.get("etag");
  assert.equal((await fetch(s.origin+url,{headers:{...headers("alice"),"If-None-Match":etag}})).status,304);
  const audio=await fetch(s.origin+"/one",{headers:{...headers("alice"),"Icy-MetaData":"1"}});
  assert.equal(audio.headers.get("icy-metaint"),"16384");
  const reader=audio.body.getReader();
  let buf=Buffer.alloc(0);
  while (buf.length<16500) buf=Buffer.concat([buf,(await reader.read()).value]);
  assert.ok(buf[16384]>0);
  assert.match(buf.subarray(16385,16450).toString(),/StreamTitle='Bloodlet Sessions/);
  await reader.cancel();
});

test("directory filtering, no implicit admin listening, challenges, throttling and hidden direct links",async t=>{
  const s=await setup(t);
  await s.reload(site(s.files));
  const ids=async user=>(await (await request(s,api,user)).json()).map(s=>s.id);
  assert.deepEqual(await ids(),["open"]);
  assert.deepEqual(await ids("alice"),["one","two","open"]);
  assert.deepEqual(await ids("owner"),["two","open"]);
  assert.equal((await request(s,"/play/secret","alice")).status,200);
  for (const path of ["/one","/one.mp3","/one.m3u","/one.mp3.m3u","/play/one",api+"/one/now",api+"/one/events"]) {
    assert.equal((await request(s,path)).status,401);
    assert.equal((await request(s,path,"owner")).status,403);
  }
  assert.equal((await request(s,"/admin","alice")).status,403);
  assert.equal((await request(s,"/api/admin/users","owner")).status,200);
  assert.equal((await request(s,"/api/admin/dashboard","owner")).status,403);
  for (const status of [401,401,429]) {
    const r=await fetch(s.origin+"/one",{headers:headers("bob","invalid")});
    assert.equal(r.status,status);
  }
  assert.equal((await request(s,"/internal/backup","owner")).status,403);
  assert.equal((await fetch(s.origin+"/api/admin/users/bob/disable",{method:"POST",
    headers:{...headers("owner"),Origin:"https://another.example"}})).status,403);
});

test("private Cloudflare policy refuses public stations and protects old VLC paths",async t=>{
  const s=await fixture("",{secrets,privateOnly:true,resume:true});
  t.after(()=>s.close());
  const config=site(s.files);
  assert.equal((await request(s,"/")).status,401);
  await assert.rejects(s.reload(config),/requires authenticated/);
  config.stations.pop();
  await s.reload(config);
  assert.equal((await request(s,"/listen/one.mp3")).status,401);
  assert.equal((await request(s,"/listen/one.mp3","owner")).status,403);
  const response=await request(s,"/listen/one.mp3","alice");
  assert.equal(response.status,200);
  assert.equal(response.headers.get("content-type"),"audio/mpeg");
  await response.body.cancel();
});

test("simultaneous admission, per-user/station/server limits, live revocation and administration",async t=>{
  const s=await setup(t);
  await s.reload(site(s.files));
  const race=await Promise.all([request(s,"/one","alice"),request(s,"/one.mp3","alice")]);
  assert.deepEqual(race.map(r=>r.status).sort(),[200,429]);
  const stream=race.find(r=>r.ok);
  assert.equal((await request(s,api+"/one/now","alice")).status,200);
  const other=await request(s,"/one","bob");
  assert.equal(other.status,200);
  assert.equal((await request(s,"/one","bob")).status,429);
  const third=await request(s,"/open");
  assert.equal(third.status,200);
  assert.equal((await request(s,"/two","bob")).status,429);
  const stats=await admin(s,"/stats");
  assert.equal(stats.active,3);
  assert.equal(stats.tuneIns,3);
  assert.ok(stats.bytes>0 && stats.bitsPerSecond>0);
  assert.ok(!JSON.stringify(await admin(s,"/stats/stations")).includes("alice"));
  const sessions=await admin(s,"/sessions");
  await admin(s,"/sessions/"+sessions.find(x=>x.user==="bob").id,"DELETE");
  await admin(s,"/users/alice/disable","POST");
  assert.equal((await admin(s,"/stats")).active,1);
  assert.equal((await request(s,"/one","alice")).status,401);
  for (const response of [stream,other]) {
    const reader=response.body.getReader();
    while (!(await reader.read()).done) {}
  }
  await third.body.cancel();
  await admin(s,"/users/alice/enable","POST");
  assert.equal((await request(s,api+"/one","alice")).status,200);
});

test("a missing recording triggers shared fallback, isolation, offline and recovery",async t=>{
  const s=await setup(t);
  const config=site(s.files);
  config.stations[0].files=[s.files[0]];
  config.stations[0].fallback=s.files[2];
  const {catalog}=await s.reload(config);
  const primary=catalog.tracks[0],backup=catalog.fallback;
  const bytes=Buffer.from(await (await s.bucket.get(primary.key)).arrayBuffer());
  await s.bucket.delete(primary.key);
  const stream=await request(s,"/one","alice");
  const reader=stream.body.getReader();
  assert.ok((await reader.read()).value?.length);
  assert.equal((await admin(s,"/stats/stations"))[0].health,"fallback");
  assert.equal((await (await request(s,api+"/one/now","bob")).json()).track.id,backup.id);
  assert.equal((await request(s,api+"/two/now","bob")).status,200);
  await reader.cancel();
  await s.bucket.delete(backup.key);
  await s.bucket.delete(backup.indexKey);
  const mirrored=await request(s,"/one","bob");
  const mirror=mirrored.body.getReader();
  assert.ok((await mirror.read()).value?.length);
  await mirror.cancel();
  await s.bucket.delete(s.catalog.tracks[1].key);
  const failed=await request(s,"/two","bob");
  await failed.arrayBuffer();
  assert.equal((await admin(s,"/stats/stations"))[1].health,"offline");
  assert.equal((await request(s,api+"/two/now","alice")).status,503);
  await store(s.bucket,bytes,"mp3");
  await admin(s,"/stations/one/retry","POST");
  const old=await (await request(s,api+"/one/now","bob")).json();
  if (old.track.id===backup.id) {
    const feed=await request(s,api+"/one/events","bob");
    const events=scheduleEvents(feed);
    try {
      let play=await events.next();
      while (play.track.id===backup.id) play=await events.next();
      assert.equal(play.track.id,primary.id);
    } finally {await events.cancel();}
  }
  assert.equal((await (await request(s,api+"/one/now","bob")).json()).track.id,primary.id);
});

test("publisher HTTP adapter, atomic validation, rollback, restore and state across workerd restart",async t=>{
  const persist=await mkdtemp(".local/state-");
  t.after(()=>rm(persist,{recursive:true}));
  const s=await fixture("",{persist,token});
  let restarted,closed=false;
  t.after(async ()=>{await restarted?.runtime.dispose();if(!closed) await s.close();});
  const client=operator(s.origin,token);
  const config=site(s.files);
  const {revision}=await client.publish(config,secrets);
  const backup=await client.backup();
  assert.equal(backup.revision,revision);
  assert.ok(!JSON.stringify(backup).includes(alice));
  const before=await (await request(s,api+"/open/now")).json();
  await assert.rejects(client.publish({...config,stations:[config.stations[0],config.stations[0]]},secrets),/duplicate/);
  assert.equal((await client.status()).revision,revision);
  const edit=structuredClone(config);
  edit.stations[3].files=[s.files[2]];
  await client.publish(edit,secrets);
  const changed=await (await request(s,api+"/open/now")).json();
  assert.ok(changed.start===before.start || changed.start===before.end);
  await client.rollback();
  assert.equal((await client.status()).revision,revision);
  await client.restore(backup);
  await admin(s,"/users/alice/disable","POST");
  await s.close();
  closed=true;
  restarted=await start({resume:true,persist,config,token});
  assert.equal((await request(restarted,"/one","alice")).status,401);
  assert.equal((await request(restarted,api+"/one","bob")).status,200);
  const now=await (await request(restarted,api+"/open/now")).json();
  assert.ok(now.start>=before.start && now.start<=now.tick && now.tick<now.end);
  const key=s.catalog.tracks[0].key;
  await restarted.bucket.delete(key);
  await assert.rejects(operator(restarted.origin,token).restore(backup),/Missing or invalid mp3/);
  assert.equal((await request(restarted,"/one","alice")).status,401);
});

test("ui.web Wasm projects accessible labels including Unicode",async ()=>{
  const {instance:{exports:ui}}=await WebAssembly.instantiate(await readFile(".local/directory.bin"));
  ui.__wasm_call_ctors();
  const p=ui.blood_alloc(4096,16),input=new TextEncoder().encode("Nightfall\nCafé");
  new Uint8Array(ui.memory.buffer,p,input.length).set(input);
  const n=Number(ui.bl_controls(p,input.length,3n,p+1024,3072));
  const labels=new TextDecoder().decode(new Uint8Array(ui.memory.buffer,p+1024,n));
  assert.equal(labels,"Tune out\nUnmute\nNightfall\nCafé\n");
});

test("restore into fresh state checks object references and keeps disables and history",async t=>{
  const s=await setup(t);
  const api1=operator(s.origin,token);
  const config=site(s.files);
  await api1.publish(config,secrets);
  await admin(s,"/users/alice/disable","POST");
  const backup=await api1.backup();
  const fresh=await start({resume:true,config,token});
  t.after(()=>fresh.runtime.dispose());
  const api2=operator(fresh.origin,token);
  await assert.rejects(api2.restore(backup),/Missing or invalid/);
  assert.equal((await request(fresh,"/ready")).status,503);
  for (const track of s.catalog.tracks) {
    for (const key of [track.key,track.indexKey]) {
      const object=await s.bucket.get(key);
      await store(fresh.bucket,Buffer.from(await object.arrayBuffer()),key.split("/")[0]);
    }
  }
  await api2.restore(backup);
  assert.equal((await request(fresh,"/one","alice")).status,401);
  const now=await (await request(fresh,api+"/one/now","bob")).json();
  const history=await (await request(fresh,api+"/one/history","bob")).json();
  assert.ok(history.some(play=>play.end===now.start));
  assert.equal((await api2.status()).revision,backup.revision);
});

test("invalid releases and malformed snapshots leave the active station and rollback intact",async t=>{
  const s=await setup(t);
  const old=s.revision;
  const {revision}=await s.reload(site(s.files));
  const backup=await s.internal("backup");
  const release=structuredClone(backup.release);
  release.grants[0].stations=["gone"];
  const invalid=await store(s.bucket,Buffer.from(JSON.stringify(release)),"release");
  await assert.rejects(s.internal("activate",{revision:invalid}),/Invalid grant/);
  for (const [mutate,message] of [
    [b=>b.channels.reverse(),/Invalid station snapshot/],
    [b=>b.channels[0].plan.epoch=Date.now()*48+4800000,/Missing committed play/],
    [b=>b.channels[0].plan.revision=0,/Invalid station snapshot/],
    [b=>b.totals=Array(2).fill(["one",{bytes:1,tuneIns:1}]),/Invalid counters/],
    [b=>b.credentials=[{id:"gone",login:"former"}],/Unknown account override/]
  ]) {
    const snapshot=structuredClone(backup);
    mutate(snapshot);
    await assert.rejects(s.internal("restore",snapshot),message);
    assert.equal((await s.internal("status")).revision,revision);
    assert.equal((await request(s,api+"/one/now","alice")).status,200);
  }
  assert.equal((await s.internal("rollback",{})).revision,old);
});

test("a mirrored fallback can be the only source and share a job with a BRP rotation",async t=>{
  const s=await setup(t);
  const common={epoch_ms:1767225600000,access:"public"};
  const stations=[
    {...common,id:"mirror",name:"Mirror",fallback:s.files[0]},
    {...common,id:"paired",name:"Paired",brp:true,files:[s.files[0],s.files[1],s.files[0]]}
  ];
  const library=JSON.stringify({stations,prepared:[],generated:[]});
  const {jobs,stations:entries}=invoke(["--library"],library);
  assert.equal(jobs.length,2);
  assert.equal(jobs[0].brp,true);
  assert.equal(entries[0].fallback,0);
  assert.deepEqual(entries[1].tracks,[0,1,0]);
  const {catalogs:[mirror,paired]}=await s.reload({stations});
  assert.equal(mirror.fallback.key,paired.tracks[0].key);
  assert.ok(paired.tracks[0].opus && !mirror.fallback.opus);
  const info=await (await request(s,api+"/mirror")).json();
  assert.equal(info.health,"fallback");
  assert.equal(info.trackCount,0);
  assert.ok(!("reason" in info));
  assert.equal((await s.internal("status")).stations[0].reason,"Empty primary rotation");
  await s.bucket.delete(mirror.fallback.key);
  const stream=await request(s,"/mirror.mp3");
  const reader=stream.body.getReader();
  try {assert.ok((await reader.read()).value?.length);} finally {await reader.cancel();}
});

test("large shuffled rotations keep every occurrence and a continuous history across edits",async t=>{
  const s=await setup(t);
  const client=operator(s.origin,token);
  const station={id:"large",name:"Large",epoch_ms:1767225600000,access:"public",rotation:"shuffle",history:1000};
  const tracks=Array.from({length:2048},(_,i)=>s.catalog.tracks[i%3]);
  const publish=items=>client.publish({stations:[station]},secrets,new Map([["large",items]]));
  await publish(tracks);
  assert.equal((await (await request(s,api+"/large")).json()).trackCount,tracks.length);
  const history=async()=>await (await request(s,api+"/large/history?limit=1000")).json();
  const before=await history();
  assert.equal(before.length,1000);
  assert.ok(before.every((p,i)=>p.track.index<tracks.length && (!i || p.end===before[i-1].start)));
  const current=await (await request(s,api+"/large/now")).json();
  await publish([tracks[1]]);
  await publish([tracks[2]]);
  const after=await (await request(s,api+"/large/now?schedule=1")).json();
  assert.equal(after.upcoming[0].track.id,tracks[2].id);
  const plays=[after,...await history()];
  assert.ok(plays.some(p=>p.start===current.start && p.end===current.end && p.track.id===current.track.id));
  assert.ok(plays.slice(2).every((p,i)=>p.end===plays[i+1].start));
});

test("reloading a grant preserves group access until the last grant goes away",async t=>{
  const s=await setup(t);
  const config=site(s.files);
  await s.reload(config);
  const stream=await request(s,"/one","alice");
  config.grants[1].stations=["secret"];
  await s.reload(config);
  assert.equal((await admin(s,"/stats")).active,1);
  config.grants.shift();
  await s.reload(config);
  assert.equal((await admin(s,"/stats")).active,0);
  assert.equal((await request(s,"/one","alice")).status,403);
  await stream.arrayBuffer();
});

test("album cycles retain disc and track order and shuffled stations agree on history",async t=>{
  const s=await setup(t);
  const dir=await mkdtemp(".local/albums-");
  t.after(()=>rm(dir,{recursive:true}));
  const files=[];
  for (const [album,disc,number] of [["A",2,1],["B",1,2],["A",1,1],["B",1,1]]) {
    const name=album+disc+number,path=`${dir}/${name}.mp3`;
    execFileSync("ffmpeg",["-nostdin","-v","error","-i",s.files[0],"-c:a","copy",
      "-metadata",`album=${album}`,"-metadata",`track=${number}`,"-metadata",`disc=${disc}`,
      "-metadata",`title=${name}`,path]);
    files.push(path);
  }
  const epoch_ms=1767225600000;
  const {catalogs}=await s.reload({stations:["album","mix","same"].map(id=>({
    id,name:id,epoch_ms,access:"public",files,seed:42,rotation:id==="album"?"album":"shuffle"
  }))});
  const period=catalogs[0].tracks.reduce((sum,t)=>sum+t.duration,0);
  async function cycles(id) {
    const list=await (await request(s,`${api}/${id}/history?limit=80`)).json();
    const groups=new Map();
    for (const play of list.reverse()) {
      const cycle=Math.floor((play.start-epoch_ms*48)/period);
      if (!groups.has(cycle)) groups.set(cycle,[]);
      groups.get(cycle).push(play.track.title);
    }
    return new Map([...groups].filter(([,tracks])=>tracks.length===4));
  }
  const album=await cycles("album"),mix=await cycles("mix"),same=await cycles("same");
  assert.ok(album.size>=19 && mix.size>=19);
  for (const tracks of album.values()) assert.match(tracks.join(""),/^(A11A21B11B12|B11B12A11A21)$/);
  for (const [cycle,tracks] of mix) {
    if (same.has(cycle)) assert.deepEqual(tracks,same.get(cycle));
    assert.equal(new Set(tracks).size,4);
  }
  assert.ok(new Set([...mix.values()].map(v=>v.join(""))).size>1);
});

test("a playing station completes its occurrence and continues on an edited rotation",async t=>{
  const s=await setup(t);
  const config={burst_seconds:0,stations:[{id:"hot",name:"Hot",access:"public",
    epoch_ms:1767225600000,files:[s.files[0]]}]};
  await s.reload(config);
  const feed=await request(s,api+"/hot/events");
  const events=scheduleEvents(feed);
  const audio=await request(s,"/hot.mp3");
  const reader=audio.body.getReader();
  const next=()=>events.next();
  try {
    await reader.read();
    let current=await next();
    if (current.end-current.tick<48000) current=await next();
    config.stations[0].files=[s.files[1]];
    await s.reload(config);
    let changed=await next();
    while (changed.start===current.start) {
      assert.equal(changed.track.id,current.track.id);
      assert.equal(changed.end,current.end);
      changed=await next();
    }
    assert.equal(changed.start,current.end);
    assert.equal(changed.track.title,"Red Shift");
    const history=await (await request(s,api+"/hot/history?limit=2")).json();
    assert.equal(history[0].track.title,"Glass Tide");
    assert.equal(history[0].end,changed.start);
    const target=Buffer.from(await (await s.bucket.get(s.catalog.tracks[1].key)).arrayBuffer()).subarray(0,1024);
    let tail=Buffer.alloc(0);
    while (!tail.includes(target)) {
      const chunk=await reader.read();
      assert.equal(chunk.done,false);
      tail=Buffer.concat([tail.subarray(-1024),chunk.value]);
    }
  } finally {await reader.cancel();await events.cancel();}
});
