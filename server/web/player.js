import {cover,withBytes} from "./art.js";
import {Broadcast} from "./brp.js";

const $ = id => document.getElementById(id);
const audio = document.querySelector("audio");
const consolePage=/^\/admin\/?$/.test(location.pathname);
const resource=path=>consolePage?"/admin"+path:path;
let loadingCore;
function playerCore() {
  return loadingCore??=WebAssembly.instantiateStreaming(fetch(resource("/player.wasm"))).then(({instance})=>{
    instance.exports.__wasm_call_ctors();
    return instance.exports;
  });
}
async function fetchResource(path,method="GET",data) {
  const result = await fetch(resource(path),{cache:"no-store",method,redirect:"error",
    body:data?JSON.stringify(data):undefined,
    headers:method==="GET"?{}:{"X-Bloodlet":"admin",...(data?{"Content-Type":"application/json"}:{})}});
  if (consolePage && result.status===401) location.replace("/admin");
  if (!result.ok) throw Error((await result.json().catch(()=>null))?.error || `HTTP ${result.status}`);
  return result;
}
const payload=async path=>new Uint8Array(await (await fetchResource(path)).arrayBuffer());

const element=(tag,text)=>{
  const node=document.createElement(tag);
  node.textContent=text;
  return node;
};
// Read just a thumbnail to tint the space around the record. Keep the
// controls and text colors independent of the cover's contrast.
function tint(core,image) {
  const thumb=document.createElement("canvas");
  thumb.width=thumb.height=16;
  const c=thumb.getContext("2d");
  c.drawImage(image,0,0,16,16);
  if (image.id==="cover") image.closest(".deck").style.setProperty("--texture",`url("${thumb.toDataURL()}")`);
  const pixels=c.getImageData(0,0,16,16).data;
  const hue=withBytes(core,pixels,core.bl_tint);
  return hue>=0?`hsl(${hue} 58% 49%)`:"#888198";
}

function artwork(core,image,track) {
  const sleeve=image.parentElement;
  if (track.artwork && image.getAttribute("src")===track.artwork) return;
  const hero=image.id==="cover";
  const card=sleeve.closest("#stations a");
  const light=color=>(hero?document.body:card)?.style.setProperty("--wash",color);
  const fallback=()=>{
    image.onerror=null;
    image.onload=null;
    image.hidden=true;
    image.removeAttribute("src");
    sleeve.dataset.tone=track.tone;
    if (hero) image.closest(".deck").style.removeProperty("--texture");
    light(track.wash);
    const text=element("div","");
    text.className=track.style;
    text.append(element("strong",track.label),element("small",track.artist));
    sleeve.replaceChildren(image,text);
  };
  if (!track.artwork && !(track.print>=0)) return fallback();
  sleeve.replaceChildren(image);
  if (hero || card) image.onload=()=>light(tint(core,image));
  image.onerror=fallback;
  image.hidden=false;
  image.src=cover(core,track);
}

function sleeve(core,data,lazy=false) {
  const box=element("div",""),image=new Image();
  box.className="sleeve";
  image.alt="";
  if (lazy) image.loading="lazy";
  box.append(image);
  artwork(core,image,data);
  return box;
}

const encode=text=>new TextEncoder().encode(text);
const target=id=>/^[.#]/.test(id)?document.querySelector(id):$(id);
function patch(core,dom,dialog,click) {
  if (dom.title) document.title=dom.title;
  for (const [table,property] of [[dom.text,"textContent"],[dom.hidden,"hidden"],[dom.values,"value"],[dom.disabled,"disabled"]])
    for (const [id,value] of Object.entries(table)) target(id)[property]=value;
  for (const {id,name,value} of dom.attrs) target(id).setAttribute(name,value);
  for (const {id,name,active} of dom.classes) target(id).classList.toggle(name,active);
  for (const {id,rows} of dom.lists) {
    const list=$(id),today=new Date().toDateString();
    const old=new Map([...list.children].map(node=>[node.dataset.key,node]));
    list.replaceChildren(...rows.map(data=>{
      const {key,title,detail,changed,buttons=[],time,tooltip}=data;
      if (key && old.get(key)?.dataset.day===today) return old.get(key);
      const row=element("li",""),group=element("div","");
      if (data.sleeve) {
        row.dataset.day=today;
        row.dataset.key=key;
        row.title=tooltip||"";
        row.append(sleeve(core,data.sleeve,true));
      }
      group.append(element("b",title),element("span",detail+(changed?" · "+new Date(changed).toLocaleString():"")));
      row.append(group);
      if (data.sleeve) {
        const date=new Date(time);
        const when=element("time",date.toLocaleTimeString([],{hour:"numeric",minute:"2-digit"}));
        when.dateTime=date.toISOString();
        when.title=date.toLocaleString();
        if (date.toDateString()!==today) when.prepend(element("span",date.toLocaleDateString([],{month:"short",day:"numeric"})));
        row.append(when);
      }
      for (const {handle,text} of buttons) {
        const button=element("button",text);
        button.id="action-"+handle;
        button.onclick=()=>click(handle);
        row.append(button);
      }
      return row;
    }));
  }
  if (dom.dialog==="show") dialog.showModal();
  if (dom.dialog==="close") dialog.close();
}

function transition(core,handle,step,read,bytes) {
  return take(core,handle,withBytes(core,bytes,step),read);
}

// Use ui.web's accessibility projection for the station selector and transport labels.
function controls(ui,stations,flags) {
  const names=new TextEncoder().encode(stations.map(s=>s.name).join("\n"));
  const capacity=names.length+256;
  const p=ui.blood_alloc(capacity*2,16);
  try {
    new Uint8Array(ui.memory.buffer,p,names.length).set(names);
    const n=Number(ui.bl_controls(p,names.length,BigInt(flags),p+capacity,capacity));
    const labels=new TextDecoder().decode(new Uint8Array(ui.memory.buffer,p+capacity,n)).trimEnd().split("\n");
    if (labels.length!==stations.length+2) throw Error("Invalid control layout");
    return labels;
  } finally {ui.blood_free(p,capacity*2);}
}

function directory() {
  // Keep the first render (including focus and in-flight image requests).
  const received=performance.getEntriesByType("navigation")[0]?.responseStart || 0;
  const cards=[],seed=[];
  for (const node of $("stations").querySelectorAll("a")) {
    const id=node.pathname.split("/")[2],name=node.querySelector("b").textContent;
    const image=node.querySelector("img"),title=node.querySelector("span"),artist=node.lastElementChild;
    seed.push({id,name,refresh:Number(node.dataset.refresh),title:title.textContent,artist:artist.textContent,
      album:node.dataset.album,artwork:image.getAttribute("src")||""});
    cards.push({image,title,artist,node});
  }
  let core,grid,timer;
  function schedule(index=0,serial=0,bytes=new Uint8Array()) {
    if (!grid) return;
    clearTimeout(timer);
    const n=withBytes(core,bytes,(p,size)=>
      core.bl_grid_step(grid,!$("directory").hidden,performance.now(),index,serial,p,size));
    const {jobs,wait,update}=take(core,grid,n,core.bl_grid_take);
    if (wait) timer=setTimeout(schedule,wait);
    for (const job of jobs) payload(job.path).then(
      data=>schedule(job.index,job.serial,data),()=>schedule(job.index,job.serial));
    if (!update) return;
    const card=cards[update.index];
    card.title.textContent=update.title;
    card.artist.textContent=update.artist;
    artwork(core,card.image,update.sleeve);
  }
  playerCore().then(module=>{
    core=module;
    grid=withBytes(core,encode(JSON.stringify(seed)),(p,n)=>core.bl_grid_mount(p,n,received));
    if (!grid) throw Error("Invalid directory");
    const initial=take(core,grid,core.bl_grid_styles(grid),core.bl_grid_take);
    cards.forEach(({image,node},i)=>{
      if (image.hidden) return node.style.setProperty("--wash",initial[i].wash);
      image.onload=()=>node.style.setProperty("--wash",tint(core,image));
      image.onerror=()=>artwork(core,image,initial[i]);
      if (image.complete) image.naturalWidth?image.onload():image.onerror();
    });
    schedule();
  }).catch(console.error);
  return {
    get handle(){return grid;},
    show(visible) {
      $("directory").hidden=!visible;
      schedule();
    }
  };
}

function admin(core) {
  const form=$("edit-login"),dialog=$("login-dialog"),editor=core.bl_editor();
  async function step(event,id=0,status=0,text="") {
    const {dom,request,fields,returnToLogin,refresh}=transition(core,editor,
      (p,n)=>core.bl_editor_step(editor,event,id,status,p,n),core.bl_editor_take,encode(text));
    patch(core,dom,dialog,handle=>step(4,handle));
    if (fields) for (const field of form.elements) field.disabled=fields>0;
    if (returnToLogin) return location.replace("/admin");
    if (refresh) setInterval(()=>step(1,0,document.hidden || !!document.activeElement?.closest("#console")),refresh);
    if (!request) return;
    const {url,method,credentials,serial,event:done}=request;
    const body=credentials?{login:$("edit-name").value,password:$("edit-password").value}:undefined;
    const result=await fetchResource(url,method,body).then(r=>r.json()).catch(error=>({error:error.message}));
    if (result.error) return step(done,serial,0,result.error);
    return step(done,serial,result.signInAgain?2:1,credentials?"":JSON.stringify(result));
  }
  $("cancel-login").onclick=()=>step(5);
  dialog.oncancel=event=>{event.preventDefault();step(5);};
  dialog.onclose=()=>form.reset();
  form.onsubmit=event=>{
    event.preventDefault();
    const password=$("edit-password").value;
    step(6,0,0,JSON.stringify({login:$("edit-name").value,matches:password===$("confirm-password").value,
      passwordBytes:encode(password).length}));
  };
  $("refresh").onclick=()=>step(2);
  return step(0);
}

// Animate the existing button independently of stream startup and teardown.
// Both views use the same SVG; only the four meter bars animate while tuned in.
function liquidButton(button,core) {
  const nodes=new Map(),decoder=new TextDecoder();
  const reduce=matchMedia("(prefers-reduced-motion: reduce)");
  const size=4096,ptr=core.blood_alloc(size,16);
  let fill=0,frame;
  return (on,animate=true)=>{
    cancelAnimationFrame(frame);
    const from=fill,start=performance.now();
    function tick(now) {
      const n=core.bl_web_drop(on,now-start,from,animate && !reduce.matches && !document.hidden,ptr,size);
      if (n<=0) return;
      const view=JSON.parse(decoder.decode(new Uint8Array(core.memory.buffer,ptr,n)));
      fill=view.fill;
      for (const {selector,attribute,value} of view.changes) {
        if (!nodes.has(selector)) nodes.set(selector,button.querySelector(selector));
        nodes.get(selector).setAttribute(attribute,value);
      }
      if (view.again) frame=requestAnimationFrame(tick);
    }
    tick(start);
  };
}

function canDecode() {
  return window.AudioContext && window.AudioDecoder?.isConfigSupported && window.EncodedAudioChunk &&
    window.WebSocket && AbortSignal.any && AbortSignal.timeout;
}

// Read before the first station click: native playback can begin while
// the Wasm player is still loading. Zero is a saved mute, not a missing value.
const volumeKey="bloodlet.volume";
function restoreVolume() {
  const slider=$("volume");
  try {
    const saved=JSON.parse(localStorage.getItem(volumeKey));
    if (Number.isInteger(saved?.value) && saved.value>=0 && saved.value<=100) {
      slider.value=saved.value;
      if (Number.isInteger(saved.unmuted) && saved.unmuted>0 && saved.unmuted<=100)
        return saved.unmuted;
    }
  } catch { /* Storage can be blocked or the saved value malformed. */ }
  return Number(slider.defaultValue);
}

// On the first visit the Wasm modules may still be downloading. Request
// audio inside the actual click so browsers with gesture checks allow it.
function beginListening(card) {
  if (card.hasAttribute("data-brp") && canDecode()) {
    try {
      const context=Broadcast.openContext();
      context.resume().catch(()=>{});
      return {context};
    } catch { /* use native playback */ }
  }
  audio.volume=Number($("volume").value)/100;
  audio.src=card.dataset.stream;
  const native=audio.play();
  native.catch(()=>{}); // The player handles the result once it takes ownership.
  return {native};
}

function clearNative() {
  if (!audio.hasAttribute("src")) return;
  audio.pause();
  audio.removeAttribute("src");
  audio.load();
}

async function init() {
  if (consolePage) {
    return admin(await playerCore());
  }

  // Both listener views share one document. Lazy-load playback on the
  // first station visit, then keep the same audio, decoder and control socket.
  const grid=directory();
  const unmuted=restoreVolume();
  let player,loading,pending;
  // Native audio can already be audible while the deck is still downloading.
  // Leave the selected link in place as a stop control until handoff.
  const tuning=element("small","Tuning in… Cancel");
  tuning.className="tuning";
  tuning.setAttribute("aria-live","polite");
  function cancelPending() {
    tuning.remove();
    pending?.context?.close();
    if (pending?.native) clearNative();
    pending=null;
  }
  window.addEventListener("pagehide",cancelPending);
  async function render(focus=false,card=null) {
    cancelPending();
    const id=location.pathname.split("/")[2];
    if (id && !player) {
      const request=pending=card?beginListening(card):{};
      if (card) card.append(tuning);
      try {player=await (loading??=createPlayer(id,grid,unmuted));}
      catch (error) {
        if (pending!==request) return;
        throw error;
      }
      if (pending!==request) return;
    }
    tuning.remove();
    grid.show(!id);
    $("browse").hidden=!id;
    player?.show(card?(pending??{}):null);
    pending=null;
    if (card) window.scrollTo(0,0);
    if (focus) {
      const target=id?$("play"):document.querySelector("#directory h1");
      if (!id) target.tabIndex=-1;
      target.focus({preventScroll:true});
    }
  }
  function navigate(card) {
    render(true,card).catch(error=>{
      cancelPending();
      console.error(error);
      if (!player) location.reload();
    });
  }
  document.addEventListener("click",event=>{
    if (event.defaultPrevented || event.button!==0 || event.ctrlKey || event.metaKey ||
        event.shiftKey || event.altKey) return;
    const link=event.target.closest(".brand, #browse, #stations a, #return-player, #listening");
    if (!link || link.origin!==location.origin) return;
    event.preventDefault();
    if (link===tuning.parentElement || (tuning.isConnected && link.pathname==="/")) {
      cancelPending();
      history.back();
      return;
    }
    const card=link.matches("#stations a")?link:null;
    if (link.pathname!==location.pathname) {
      // Switching before the deck opens is one visit, not a stack of
      // unfinished player pages. Cancel always leads back to the directory.
      if (tuning.isConnected && card) history.replaceState(null,"",link.pathname);
      else history.pushState(null,"",link.pathname);
      navigate(card);
    }
    if (!card) window.scrollTo(0,0);
  });
  window.addEventListener("popstate",()=>navigate());
  await render();
}

function take(core,handle,n,read) {
  if (!n) throw Error("Invalid player update");
  const out=core.blood_alloc(n,16);
  if (!out) throw Error("Player allocation failed");
  try {
    if (read(handle,out,n)!==n) throw Error("Incomplete player update");
    return JSON.parse(new TextDecoder().decode(new Uint8Array(core.memory.buffer,out,n)));
  } finally {core.blood_free(out,n);}
}

async function createPlayer(selected,grid,unmuted) {
  const [core,rows,{instance:directoryUI}] = await Promise.all([
    playerCore(),payload("/api/stations"),
    WebAssembly.instantiateStreaming(fetch("/directory.wasm"))
  ]);
  const ui=directoryUI.exports;
  ui.__wasm_call_ctors();
  const deck=document.querySelector(".deck");
  const listener=core.blood_alloc(core.bl_listener_size(),16);
  const mounted=withBytes(core,rows,core.bl_web_start);
  if (!listener || !mounted) throw Error("Invalid station directory");
  const options=bytes=>transition(core,mounted,(p,n)=>core.bl_web_options(mounted,listener,+$("volume").value,unmuted,p,n),
    core.bl_web_take,bytes);
  const initial=options(encode(selected));
  const stations=typeof initial==="string"?options(await payload(initial)):initial;
  const labels=controls(ui,stations,0);
  const [playLabel,mute]=labels,[pause,unmute]=controls(ui,[],3);
  function step(event,id=0,flags=0,text="",request={}) {
    const view=transition(core,mounted,(p,n)=>core.bl_deck(mounted,listener,grid.handle,event,id,flags,performance.now(),p,n),
      core.bl_web_take,typeof text==="string"?encode(text):text);
    paint(view,request);
  }
  const stamp=core.blood_alloc(32,16);
  let stream;
  const feeds=new Map();
  const selector=$("station");
  stations.forEach((s,i)=>selector.add(new Option(labels[i+2],s.id)));
  const viewer=$("art-view");
  $("enlarge").onclick=()=>step(24);
  viewer.onclick=e=>{if (e.target===viewer) viewer.close();};
  $("close-art").onclick=()=>viewer.close();
  viewer.onclose=()=>$("art-frame").replaceChildren();
  const copyLabel=$("copy").textContent;
  $("copy").onclick = async () => {
    const address = new URL(stream,location.href).href;
    try { await navigator.clipboard.writeText(address); $("copy").textContent="Copied!"; }
    catch { $("copy").textContent=address; }
  };
  const placeMenu=()=>{
    const box=$("outside").getBoundingClientRect(),menu=$("links");
    core.bl_web_menu(box.right,box.top,box.bottom,menu.offsetWidth,menu.offsetHeight,innerHeight,stamp,2);
    const [x,y]=new Float64Array(core.memory.buffer,stamp,2);
    menu.style.left=x+"px";
    menu.style.top=y+"px";
  };
  $("links").ontoggle = event => {
    if (event.newState === "closed") {
      $("copy").textContent=copyLabel;
      window.removeEventListener("resize",placeMenu);
      window.removeEventListener("scroll",placeMenu);
    } else {
      placeMenu();
      window.addEventListener("resize",placeMenu);
      window.addEventListener("scroll",placeMenu);
    }
  };
  const play = $("play"), volume = $("volume");
  const animateDrop=liquidButton(play,core);
  const capable = canDecode() &&
    await AudioDecoder.isConfigSupported({codec:"opus",sampleRate:48000,numberOfChannels:2})
      .then(config=>config.supported).catch(()=>false);
  let reader;
  const media=navigator.mediaSession;
  // Web Audio alone doesn't consistently register for desktop media keys.
  // Keep a resumable media element without leaving a live stream open on pause.
  const control=media ? new Audio() : null;
  if (control) {
    control.preload="none";
    control.src="/media-session.flac"; // 292 bytes of digital silence
    control.loop=true;
  }
  const status=text=>step(23,0,0,text);
  function level({value,unmuted,level,gain,save}) {
    audio.volume=gain;
    if (reader) reader.gain.gain.value=gain;
    volume.style.setProperty("--level",level);
    if (save) try {localStorage.setItem(volumeKey,JSON.stringify({value,unmuted}));} catch {}
  }
  volume.oninput=()=>step(14,+volume.value);
  $("mute").onclick=()=>step(15);
  function release() {
    clearTimeout(reconnect);
    reader?.stop();
    reader = null;
    clearNative();
  }
  let reconnect;
  const flags=()=>audio.hasAttribute("src")?4:0;
  const transport=action=>step(action,0,flags()|Number(!!capable));
  function audioEffect({kind,retire,serial,station,stream,wait},request) {
    if (retire) release();
    if (kind==="retry") {
      clearTimeout(reconnect);
      reconnect=setTimeout(()=>step(34,serial),wait);
      return;
    }
    const pause=kind==="pause" || kind==="park";
    if (media) media.playbackState=pause?"paused":"playing";
    if (pause) {
      if (kind==="park") control?.play().then(()=>{if (!reader) control.pause();}).catch(()=>{});
      else control?.pause();
      return;
    }
    if (kind==="native") {
      control?.pause();
      request.context?.close();
      if (!request.native) audio.src=stream;
      (request.native??audio.play()).then(()=>nativeEvent(30,serial),error=>{
        if (error.name!=="AbortError") nativeEvent(31,serial);
      });
      return;
    }
    let session;
    try {session=reader=new Broadcast(core,listener,+volume.value/100,status,station,request.context);}
    catch {request.context?.close();return step(35,serial);}
    control?.play().catch(()=>{});
    session.run().catch(()=>-1).then(result=>{
      if (reader===session) step(36,serial,result===-2?2:0);
    });
  }
  function nativeEvent(event,serial=core.bl_serial(listener)) {
    if (flags()) step(event,serial,4|Number(audio.error?.code===MediaError.MEDIA_ERR_NETWORK));
  }
  audio.onplaying=()=>nativeEvent(30);
  audio.onended=()=>nativeEvent(32);
  audio.onerror=()=>nativeEvent(33);
  play.onclick=()=>transport(0);
  window.addEventListener("pagehide",()=>step(1,0,8|flags()));
  if (media) {
    const actions=[["play",2],["pause",1],["stop",1]];
    if (stations.length>1) actions.push(["previoustrack",16],["nexttrack",17]);
    for (const [key,action] of actions) {
      try {media.setActionHandler(key,()=>transport(action));}
      catch (error) {if (error.name!=="NotSupportedError") throw error;}
    }
  }
  window.addEventListener("keydown",event=>{
    if (event.defaultPrevented || event.repeat || !event.key.startsWith("Media")) return;
    const bytes=new Uint8Array(core.memory.buffer,stamp,24);
    const {written}=new TextEncoder().encodeInto(event.key,bytes);
    const action=core.bl_key(stamp,written);
    if (action<0) return;
    event.preventDefault();
    transport(action);
  });

  const geometrySize=2+144*4,geometry=core.blood_alloc(geometrySize*8,16);
  const decoder=new TextDecoder();
  // Fit the actual typeface and available width. Leave very long names
  // free to wrap once we reach the minimum readable size.
  const heading=$("title"),panel=deck.querySelector(".panel");
  function fitTitle() {
    if (deck.hidden || deck.classList.contains("compact")) return;
    heading.style.removeProperty("--fit");
    const style=getComputedStyle(heading);
    const floor=parseFloat(style.getPropertyValue("--minimum"));
    const area=getComputedStyle(panel).display==="contents"?heading.parentElement:panel;
    const room=parseFloat(getComputedStyle(area).minHeight);
    let size=parseFloat(style.fontSize);
    while (size>floor) {
      const next=core.bl_title_size(size,floor,area.offsetHeight-room,heading.offsetHeight-parseFloat(style.lineHeight)*2);
      if (!(next<size)) break;
      size=next;
      heading.style.setProperty("--fit",size+"px");
    }
  }
  new ResizeObserver(fitTitle).observe($("wave"));
  document.fonts.ready.then(fitTitle);
  function paint(view,request) {
    if (view.replacePath) history.replaceState(null,"",view.replacePath);
    if (view.viewer) $("art-frame").replaceChildren(sleeve(core,view.viewer));
    if (view.drop!==null && view.drop!==undefined) animateDrop(view.drop,view.animate);
    patch(core,view.dom,viewer);
    if (view.volume) level(view.volume);
    if (view.stream) stream=view.stream;
    if (view.media && media) media.metadata=new MediaMetadata({...view.media,album:view.media.station});
    for (const page of [view.unmark,view.mark]) {
      if (!page) continue;
      const card=document.querySelector(`#stations a[href="${page}"]`);
      card?.toggleAttribute("data-playing",page===view.mark);
      if (page===view.mark) card?.setAttribute("aria-current","true");
      else card?.removeAttribute("aria-current");
    }
    for (const id of view.remove) {feeds.get(id).close();feeds.delete(id);}
    for (const job of view.open) subscribe(job);
    if (view.clear) {
      ctx.clearRect(0,0,canvas.width,canvas.height);
      if (!view.cover) {
        const image=$("cover");
        image.parentElement.replaceChildren(image);
        image.hidden=true;
        image.removeAttribute("src");
        deck.style.removeProperty("--texture");
      }
    }
    if (view.cover) artwork(core,$("cover"),view.cover);
    if (view.fit) fitTitle();
    if (view.timeline) draw();
    if (view.audio) audioEffect(view.audio,request);
  }
  const canvas = $("wave"), ctx = canvas.getContext("2d");
  function draw() {
    if (deck.hidden || deck.classList.contains("compact")) return;
    const w=canvas.clientWidth, h=canvas.clientHeight, scale=devicePixelRatio;
    const count=core.bl_deck_wave(mounted,listener,performance.now()*48,reader?.now()??0,w,h,stamp,24,geometry,geometrySize);
    if (count<0) return;
    const label=new Uint8Array(core.memory.buffer,stamp,24);
    $("elapsed").textContent=decoder.decode(label.subarray(1,1+label[0]));
    if (!w || !h) return;
    if (canvas.width!==Math.round(w*scale) || canvas.height!==Math.round(h*scale)) {
      canvas.width=Math.round(w*scale); canvas.height=Math.round(h*scale);
      ctx.setTransform(scale,0,0,scale,0,0);
    }
    ctx.clearRect(0,0,w,h);
    if (!count) return;
    const bars=new Float64Array(core.memory.buffer,geometry,geometrySize);
    ctx.lineWidth=bars[0]; ctx.lineCap="round";
    for (let i=2;i<2+count*4;i+=4) {
      ctx.strokeStyle=bars[i+3]?"#ff735f":"#ffffff54";
      ctx.beginPath(); ctx.moveTo(bars[i],bars[i+1]); ctx.lineTo(bars[i],bars[i+2]); ctx.stroke();
    }
    ctx.fillStyle="#fff6ec";
    ctx.fillRect(bars[1],1,2,h-2);
  }
  setInterval(draw,250);
  function subscribe({handle,generation,events,snapshot}) {
    const source=new EventSource(events);
    feeds.set(handle,source);
    const receive=text=>step(20,handle,generation,text);
    source.onmessage=e=>receive(e.data);
    source.onerror=()=>step(21,handle,generation);
    payload(snapshot).then(receive,()=>step(22,handle,generation));
  }
  selector.onchange=()=>show({},selector.selectedIndex+1);
  function show(request,selection=0) {
    $("links").hidePopover?.();
    step(selection?27:25,selection||!!request,flags()|Number(!!capable)|(request?.native?2:0),
      selection?"":location.pathname,request??{});
    draw();
  }
  step(26,0,0,JSON.stringify({play:playLabel,pause,mute,unmute}));
  return {show};
}
init().catch(error => {
  console.error(error);
  $("app").textContent="Bloodlet couldn't load this station. Refresh to try again.";
});
