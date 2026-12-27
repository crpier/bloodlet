import {test} from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {Broadcast} from "../web/brp.js";
import {withBytes} from "../web/art.js";

const {instance:{exports:core}}=await WebAssembly.instantiate(await readFile(".local/player.bin"));
core.__wasm_call_ctors();

test("an unlisted station can open alone and its waveform follows only the current feed",async()=>{
  const {instance:{exports:c}}=await WebAssembly.instantiate(await readFile(".local/player.bin"));
  c.__wasm_call_ctors();
  const input=(text,run)=>withBytes(c,new TextEncoder().encode(text),run);
  const browser=input("[]",c.bl_web_start),grid=input("[]",(p,n)=>c.bl_grid_mount(p,n,0));
  const listener=c.blood_alloc(c.bl_listener_size(),16),out=c.blood_alloc(8192,16);
  function update(n) {
    assert.ok(n>0 && n<=8192);
    assert.equal(c.bl_web_take(browser,out,8192),n);
    return JSON.parse(new TextDecoder().decode(new Uint8Array(c.memory.buffer,out,n)));
  }
  const options=text=>update(input(text,(p,n)=>c.bl_web_options(browser,listener,40,50,p,n)));
  assert.equal(options("private"),"/api/stations/private");
  assert.deepEqual(options('{"id":"private","name":"Zoë"}'),[{id:"private",name:"Zoë"}]);
  const step=(event,id,flags,text)=>update(input(text,(p,n)=>c.bl_deck(browser,listener,grid,event,id,flags,1000,p,n)));
  assert.equal(step(26,0,0,"{}").dom.disabled.station,true);
  const [job]=step(25,0,0,"/play/private").open;
  const wave=()=>c.bl_deck_wave(browser,listener,96000,0,600,48,out,24,out+32,578);
  assert.equal(wave(),-1);
  const feed=tick=>step(20,job.handle,job.generation,JSON.stringify({
    station:"private",start:48000,tick,end:528000,track:{title:"Example",peaks:[10,20,30]}
  }));
  assert.equal(feed(144000).timeline,true);
  assert.equal(feed(96000).timeline,false);
  assert.equal(wave(),3);
  const label=new Uint8Array(c.memory.buffer,out,24);
  assert.equal(new TextDecoder().decode(label.subarray(1,1+label[0])),"0:03");
  step(25,0,0,"/");
  assert.equal(wave(),-1);
});

test("browser navigation keeps at most two feeds and picks the audible station's transport",t=>{
  const size=core.bl_listener_size(),listener=core.blood_alloc(size,16);
  const plan=core.blood_alloc(16,16),protocols=core.blood_alloc(5,16);
  t.after(()=>{
    core.blood_free(listener,size);
    core.blood_free(plan,16);
    core.blood_free(protocols,5);
  });
  new Uint8Array(core.memory.buffer,protocols,5).set([1,0,1,1,0]);
  core.bl_listener_init(listener,5,50,50);
  const open=new Set();
  // Repeat a deterministic mix of history moves, clicks and media commands.
  let seed=55;
  for (let i=0;i<15000;i++) {
    seed=(Math.imul(seed,1664525)+1013904223)>>>0;
    const action=seed%6,handle=action>=4?(seed>>>6)%6:0;
    const serial=core.bl_serial(listener),previous=new Uint32Array(core.memory.buffer,listener,2)[1];
    const effects=core.bl_web_drive(listener,action,handle,protocols,5,1,0);
    const [shown,target,deck]=new Uint32Array(core.memory.buffer,listener,3);
    if (target!==previous) assert.notEqual(core.bl_serial(listener),serial);
    if (effects&8) assert.equal(!!(effects&32),[1,3,4].includes(target));
    const [a=0,b=0]=open;
    core.bl_subscriptions(listener,0,a,b,plan,4);
    const [drop,other,start,extra]=new Uint32Array(core.memory.buffer,plan,4);
    for (const id of [drop,other]) if (id) assert(open.delete(id));
    for (const id of [start,extra]) if (id) {
      assert(!open.has(id));
      open.add(id);
    }
    assert.deepEqual(open,new Set(deck?[shown,target].filter(Boolean):[]));
  }
});

test("the browser keeps MP3 gesture ownership and parks media keys only on a user pause",t=>{
  const size=core.bl_listener_size(),listener=core.blood_alloc(size,16);
  const plan=core.blood_alloc(32,16),protocols=core.blood_alloc(1,16);
  t.after(()=>{
    core.blood_free(listener,size);
    core.blood_free(plan,32);
    core.blood_free(protocols,1);
  });
  new Uint8Array(core.memory.buffer,protocols,1)[0]=1;
  core.bl_listener_init(listener,1,65,65);
  const start=core.bl_web_drive(listener,5,1,protocols,1,true,true);
  core.bl_web_view(listener,start,0,0,true,false,plan,8);
  const view=()=>Array.from(new Uint32Array(core.memory.buffer,plan,8));
  assert.deepEqual(view(),[1,1,1,1,0,1,0,3]);
  const now=Date.now()*48;
  assert.equal(core.bl_web_tick(listener,100,now-100,NaN),BigInt(now));
  const serial=core.bl_serial(listener);
  assert.equal(core.bl_interrupt(listener,serial,0,0,0),300);
  const retry=core.bl_serial(listener);
  assert.equal(core.bl_pending(listener,retry),1);
  const pause=core.bl_web_drive(listener,1,0,protocols,1,true,false);
  assert.equal(core.bl_pending(listener,retry),0);
  core.bl_web_view(listener,pause,1,1,true,false,plan,8);
  assert.deepEqual(view(),[1,0,1,0,0,0,1,2]);
  core.bl_web_view(listener,pause,1,1,true,true,plan,8);
  assert.equal(view()[7],1);
});

test("revocation interrupts a full BRP queue before the next read deadline",async t=>{
  t.mock.timers.enable({apis:["setTimeout"]});
  const waiting=Promise.withResolvers();
  const size=core.bl_listener_size(),listener=core.blood_alloc(size,16);
  t.after(()=>core.blood_free(listener,size));
  core.bl_listener_init(listener,1,65,65);
  core.bl_route(listener,1,1);
  assert.equal(core.bl_connect(listener,3),2);
  const serial=core.bl_serial(listener);
  const output=core.blood_alloc(core.bl_radio_size(),16);
  t.after(()=>core.blood_free(output,core.bl_radio_size()));
  core.bl_radio_open(output,listener);
  const player=Object.assign(Object.create(Broadcast.prototype),{
    ctx:{state:"running",resume:async()=>{}},
    sync:async()=>{},
    listener,output,sources:new Set(),core:{...core,bl_radio_read(){waiting.resolve();return 3000;}}
  });
  const result=player.run();
  await waiting.promise;
  player.failure(1,4003);
  player.failure(2); // A simultaneous decoder error cannot override denial.
  player.request.abort();
  // No timer advances. The control socket has already revoked this grant.
  assert.equal(await result,-1);
  assert.equal(core.bl_ready(listener,serial),0);
});

for (const wake of ["online","watchdog","stop","revocation"]) {
  test(`offline BRP backoff preserves queued audio and wakes on ${wake}`,async t=>{
    t.mock.timers.enable({apis:["setTimeout"]});
    globalThis.window=new EventTarget();
    navigator.onLine=false;
    t.after(()=>{delete globalThis.window;delete navigator.onLine;});
    const size=core.bl_listener_size(),listener=core.blood_alloc(size,16);
    t.after(()=>core.blood_free(listener,size));
    core.bl_listener_init(listener,1,65,65);
    core.bl_route(listener,1,1);
    assert.equal(core.bl_connect(listener,3),2);
    core.bl_ready(listener,core.bl_serial(listener));
    const context={state:"running",resume:async()=>{},close(){},createGain:()=>({gain:{},connect(){}})};
    const waiting=Promise.withResolvers();
    const player=new Broadcast(core,listener,1,waiting.resolve,"one",context);
    t.after(()=>player.stop());
    let joins=0,stops=0;
    player.sources.add({stop(){stops++;}});
    player.sync=async()=>{
      joins++;
      if (joins===2) player.failure(1,4003); // end the synthetic recovery
      throw TypeError("link down");
    };
    const result=player.run();
    assert.equal(await waiting.promise,"Reconnecting…");
    t.mock.timers.tick(10000);
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(joins,1);
    assert.equal(stops,0);
    if (wake==="online") {
      navigator.onLine=true;
      window.dispatchEvent(new Event("online"));
    } else if (wake==="watchdog") t.mock.timers.tick(20000);
    else {
      if (wake==="stop") player.stop();
      else player.failure(1,4003);
      assert.equal(stops,1);
    }
    assert.equal(await result,wake==="stop"?undefined:-1);
    assert.equal(joins,wake==="online" || wake==="watchdog"?2:1);
    assert.equal(stops,1);
  });
}

test("control loss cancels a pending music replay; HTTP denial is never replayed",async t=>{
  t.mock.timers.enable({apis:["setTimeout"]});
  const request=new AbortController();
  const player=Object.assign(Object.create(Broadcast.prototype),{
    core,request,socket:{readyState:WebSocket.OPEN}
  });
  const fetch=t.mock.method(globalThis,"fetch",async()=>{throw TypeError("reset");});
  const pending=player.music("query");
  await new Promise(resolve=>setImmediate(resolve));
  request.abort();
  await assert.rejects(pending,{name:"AbortError"});
  assert.equal(fetch.mock.callCount(),1);
  player.request=new AbortController();
  fetch.mock.mockImplementation(async()=>new Response(null,{status:403}));
  assert.equal((await player.music("query")).status,403);
  assert.equal(fetch.mock.callCount(),2);
});

test("the browser abandons a pending BRP retry on retune and bounds native retries",t=>{
  const size=core.bl_listener_size(),p=core.blood_alloc(size,16);
  t.after(()=>core.blood_free(p,size));
  core.bl_listener_init(p,2,65,65);
  core.bl_route(p,1,1);
  core.bl_connect(p,3);
  assert.equal(core.bl_lost(p,core.bl_serial(p),0,0,0),450);
  const retry=core.bl_serial(p);
  core.bl_route(p,2,0);
  assert.equal(core.bl_watch(p,0),2n<<32n|1n);
  core.bl_transport(p,0);
  core.bl_connect(p,1);
  assert.equal(core.bl_lost(p,retry,2,0,0),-4);
  for (const delay of [300,600,1200,2400,4000,-1])
    assert.equal(core.bl_lost(p,core.bl_serial(p),0,0,0),delay);
});

test("all five cover scenes stay within one bounded buffer, including scan-line grain",t=>{
  const count=core.bl_print_size(),size=count*8,p=core.blood_alloc(size,16);
  t.after(()=>core.blood_free(p,size));
  assert.equal(core.bl_print(0,p,count-1),0);
  assert.equal(core.bl_print(5,p,count),0);
  const seeds=new Set();
  for (let i=0;i<5;i++) {
    assert.equal(core.bl_print(i,p,count),count);
    const words=new Float64Array(core.memory.buffer,p,count);
    assert.ok(words.every(Number.isFinite));
    seeds.add(words[6]);
    let n=7;
    while (n<count) {
      const shape=words[n],color=words[n+1];
      assert.ok(color>=0 && color<=10 && Number.isInteger(color));
      n+=[7,5,5,903,6,5][shape];
    }
    assert.equal(n,count);
  }
  assert.equal(seeds.size,5);
  const bytes=new Uint8Array(core.memory.buffer,p,40).fill(100);
  const full=core.bl_grain(77,p,40),expected=bytes.slice();
  bytes.fill(100);
  assert.equal(core.bl_grain(core.bl_grain(77,p,16),p+16,24),full);
  assert.deepEqual(bytes,expected);
});

test("the browser build preserves open listener tabs and excludes Worker entry points",()=>{
  for (const name of ["bl_playable","bl_receiver_init","bl_request","bl_cue","bl_retry","bl_warm",
                      "bl_state","bl_read_plan","bl_music","bl_ping","bl_pong","bl_timeout","bl_begin_block","bl_finish_block",
                      "bl_directory","bl_schedule_json","bl_console","bl_submit","bl_event","bl_key","bl_media","bl_covers",
                      "bl_connect","bl_serial","bl_ready","bl_lost","bl_watch","bl_feed_action","bl_stamp",
                      "bl_drive","bl_subscriptions","bl_web_drive","bl_web_schedule","bl_web_directory","bl_console_event",
                      "bl_web_tick","bl_web_view","bl_web_redraw","bl_interrupt","bl_pending","bl_playback",
                      "bl_web_drop","bl_web_native","bl_visit","bl_dashboard","bl_web_menu","bl_web_mount","bl_web_step","bl_web_take",
                      "bl_deck","bl_deck_wave","bl_web_start","bl_web_options","bl_editor","bl_editor_step","bl_editor_take","bl_grid_styles",
                      "bl_grid_mount","bl_grid_take","bl_grid_preview","bl_grid_step","bl_radio_size","bl_radio_open",
                      "bl_radio_now","bl_radio_failure","bl_radio_retry","bl_radio_join","bl_radio_ping","bl_radio_reply",
                      "bl_radio_read","bl_radio_header","bl_radio_block","bl_radio_finish","bl_radio_ready",
                      "bl_web_decoder_size","bl_web_length","bl_web_block","bl_web_frame","bl_web_finish"])
    assert.equal(typeof core[name],"function",name);
  for (const name of ["bl_catalog","bl_permissions","bl_ledger","bl_program","bl_endpoint","bl_station","bl_station_window",
                      "bl_release","bl_account_edit","bl_reconcile","bl_upgrade","bl_roster","bl_feed",
                      "bl_gateway","bl_dispatch","bl_inventory","bl_mirror_span","bl_operator","bl_continuous_step","bl_brp_result",
                      "bl_delivery","bl_console_route","bl_console_duration","bl_ledger_step","bl_ledger_take","bl_audience",
                      "bl_continuous_size","bl_continuous_open","bl_continuous_title","bl_continuous_track","bl_reply","bl_icy_interval"])
    assert.equal(core[name],undefined,name);
});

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
