import {cover} from "./art.js";
import {Broadcast} from "./brp.js";

const $ = id => document.getElementById(id);
const audio = document.querySelector("audio");
const consolePage=/^\/admin\/?$/.test(location.pathname);
const resource=path=>consolePage?"/admin"+path:path;
const time = ticks => {
  const seconds = Math.max(0, Math.floor(ticks/48000));
  return `${Math.floor(seconds/60)}:${String(seconds%60).padStart(2,"0")}`;
};
async function json(path,method="GET",data) {
  const result = await fetch(resource(path),{cache:"no-store",method,redirect:"error",
    body:data?JSON.stringify(data):undefined,
    headers:method==="GET"?{}:{"X-Bloodlet":"admin",...(data?{"Content-Type":"application/json"}:{})}});
  if (consolePage && result.status===401) location.replace("/admin");
  if (!result.ok) throw Error((await result.json().catch(()=>null))?.error || `HTTP ${result.status}`);
  return result.json();
}

const element=(tag,text)=>{
  const node=document.createElement(tag);
  node.textContent=text;
  return node;
};
// Read just a thumbnail to tint the space around the record. Keep the
// controls and text colors independent of the cover's contrast.
function tint(image) {
  const thumb=document.createElement("canvas");
  thumb.width=thumb.height=16;
  const c=thumb.getContext("2d");
  c.drawImage(image,0,0,16,16);
  if (image.id==="cover") image.closest(".deck").style.setProperty("--texture",`url("${thumb.toDataURL()}")`);
  const pixels=c.getImageData(0,0,16,16).data;
  const colors=new Map();
  for (let i=0;i<pixels.length;i+=4) {
    const r=pixels[i],g=pixels[i+1],b=pixels[i+2];
    const high=Math.max(r,g,b),delta=high-Math.min(r,g,b);
    if (delta<18 || high<42 || pixels[i+3]<128) continue;
    const hue=high===r?(g-b)/delta:high===g?2+(b-r)/delta:4+(r-g)/delta;
    const key=Math.round(hue*3+18)%18;
    colors.set(key,(colors.get(key)||0)+delta);
  }
  const dominant=[...colors].sort((a,b)=>b[1]-a[1])[0];
  return dominant?`hsl(${dominant[0]*20} 58% 49%)`:"#888198";
}

function sleeveTone(label) {
  let hash=0;
  for (const ch of label) hash=(hash*31+ch.codePointAt(0))>>>0;
  return hash%8;
}

function artwork(image,track) {
  const sleeve=image.parentElement;
  if (track.artwork && image.getAttribute("src")===track.artwork) return;
  const label=track.album || track.title;
  const hero=image.id==="cover";
  const card=sleeve.closest("#stations a");
  const light=color=>(hero?document.body:card)?.style.setProperty("--wash",color);
  const fallback=()=>{
    image.onerror=null;
    image.onload=null;
    image.hidden=true;
    image.removeAttribute("src");
    sleeve.dataset.tone=sleeveTone(label);
    if (hero) image.closest(".deck").style.removeProperty("--texture");
    if (hero || card) light(`hsl(${getComputedStyle(sleeve).getPropertyValue("--hue")} 55% 48%)`);
    const text=element("div","");
    text.className="print";
    if (label.length>24) text.classList.add("dense");
    text.append(element("strong",label),element("small",track.artist));
    sleeve.replaceChildren(image,text);
  };
  if (!track.artwork && !track.peaks) return fallback();
  sleeve.replaceChildren(image);
  if (hero || card) image.onload=()=>light(tint(image));
  image.onerror=fallback;
  image.hidden=false;
  image.src=cover(track);
}

function sleeve() {
  const box=element("div","");
  box.className="sleeve";
  const image=new Image();
  image.alt="";
  box.append(image);
  return box;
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
  const refresh=[],previews=new Map();
  for (const node of $("stations").querySelectorAll("a")) {
    const id=node.pathname.split("/")[2],name=node.querySelector("b").textContent;
    const image=node.querySelector("img"),title=node.querySelector("span"),artist=node.lastElementChild;
    if (!image.hidden) {
      image.onload=()=>node.style.setProperty("--wash",tint(image));
      image.onerror=()=>artwork(image,{title:node.dataset.album || title.textContent,artist:artist.textContent});
      if (image.complete) image.naturalWidth?image.onload():image.onerror();
    } else node.style.setProperty("--wash",`hsl(${getComputedStyle(image.parentElement).getPropertyValue("--hue")} 55% 48%)`);
    let next=received+Number(node.dataset.refresh),timer,pending=false;
    let preview={title:title.textContent,artist:artist.textContent,album:node.dataset.album,artwork:image.getAttribute("src")};
    previews.set(id,()=>performance.now()<next?preview:null);
    const schedule=()=>{
      clearTimeout(timer);
      if (pending || $("directory").hidden) return;
      const delay=next-performance.now();
      if (delay>0) timer=setTimeout(schedule,delay);
      else load();
    };
    const load=async ()=>{
      pending=true;
      try {
        const {track,end,tick}=await json(`/api/stations/${id}/now`);
        preview=track;
        artwork(image,track);
        title.textContent=track.title;
        artist.textContent=track.artist;
        next=performance.now()+Math.max(500,(end-tick)/48+100);
      } catch {
        preview=null;
        artwork(image,{title:name,artist:"Offline"});
        title.textContent="Offline";
        artist.textContent="";
        next=performance.now()+15000;
      }
      pending=false;
      schedule();
    };
    refresh.push(schedule);
  }
  return {
    preview:id=>previews.get(id)?.(),
    show(visible) {
      $("directory").hidden=!visible;
      for (const schedule of refresh) schedule();
    }
  };
}

function admin(me) {
  document.title="On air · Bloodlet";
  $("console").hidden=false;
  $("accounts").hidden=!me.manage;
  const form=$("edit-login"),dialog=$("login-dialog");
  function edit(user) {
    form.reset();
    $("edit-title").textContent=`Edit ${user.name} login`;
    $("edit-name").value=user.login;
    $("edit-error").textContent="";
    $("edit-hint").textContent=user.name===me.name?"You’ll sign in again after saving.":"Saving disconnects this account’s active sessions.";
    form.onsubmit=async event=>{
      event.preventDefault();
      const password=$("edit-password").value;
      if (password!==$("confirm-password").value) {
        $("edit-error").textContent="Passwords don’t match.";
        return;
      }
      if (!password && $("edit-name").value===user.login) {dialog.close();return;}
      $("save-login").disabled=true;
      try {
        const result=await json(`/api/admin/users/${user.name}/credentials`,"POST",
          {login:$("edit-name").value,password});
        dialog.close();
        if (result.signInAgain) {location.replace("/admin");return;}
        await refresh();
        $("notice").textContent=`Saved login for ${user.name}.`;
      } catch(error) {$("edit-error").textContent=error.message;}
      finally {$("save-login").disabled=false;}
    };
    dialog.showModal();
  }
  $("cancel-login").onclick=()=>dialog.close();
  dialog.onclose=()=>form.reset();
  const amount=bytes=>`${(bytes/1048576).toFixed(2)} MiB`;
  function row(title,details,action,url,method="POST") {
    const item=element("li",""),group=element("div","");
    group.append(element("b",title),element("span",details));
    item.append(group);
    if (action) {
      const button=element("button",action);
      button.onclick=async ()=>{
        button.disabled=true;
        try {await json(url,method);await refresh();}
        catch { $("notice").textContent="Action failed. Refresh to check access.";button.disabled=false; }
      };
      item.append(button);
    }
    return item;
  }
  async function refresh() {
    try {
      const [totals,stations,sessions,users]=await Promise.all([
        json("/api/admin/stats"),json("/api/admin/stats/stations"),json("/api/admin/sessions"),
        me.manage?json("/api/admin/users"):[]
      ]);
      $("totals").textContent=`${totals.active} connected`+(totals.analytics===false?" · Analytics off":
        ` · ${totals.tuneIns} tune-ins · ${amount(totals.bytes)} sent · ${Math.round(totals.bitsPerSecond/1000)} kbps`);
      $("health").replaceChildren(...stations.map(s=>row(`${s.name} · ${s.health}`,
        [`${s.active} connected`,s.reason,new Date(s.changed).toLocaleString()].filter(Boolean).join(" · "),
        me.manage && s.reindex>0 && "Retry",`/api/admin/stations/${s.id}/retry`)));
      $("sessions").replaceChildren(...sessions.map(s=>row(`${s.user||"Guest"} · ${s.station}`,
        `${s.format.toUpperCase()} · ${s.duration}s · ${amount(s.bytes)}`,me.disconnect && "Disconnect",
        `/api/admin/sessions/${s.id}`,"DELETE")));
      if (!sessions.length) $("sessions").append(row("No active listeners",""));
      $("users").replaceChildren(...users.map(u=>{
        const item=row(u.login,[u.name,u.disabled?"Disabled":"Enabled",...u.groups].join(" · "),
          me.name!==u.name && (u.disabled?"Enable":"Disable"),
          `/api/admin/users/${u.name}/${u.disabled?"enable":"disable"}`);
        const editButton=element("button","Edit login");
        editButton.onclick=()=>edit(u);
        item.append(editButton);
        return item;
      }));
      $("notice").textContent="";
    } catch { $("notice").textContent="Could not refresh station data."; }
  }
  $("refresh").onclick=refresh;
  setInterval(()=>{if (!document.hidden && !dialog.open && !document.activeElement?.closest("#console")) refresh();},5000);
  return refresh();
}

// Animate the existing button independently of stream startup and teardown.
// Both views use the same SVG; only the four meter bars animate while tuned in.
function liquidButton(button,core) {
  const get=selector=>button.querySelector(selector);
  const water=get(".water"),echo=get(".echo"),disc=get(".disc"),meter=get(".meter");
  const neck=get(".neck"),bead=get(".bead"),splash=get(".splash"),pool=get(".splash ellipse");
  const drops=[...splash.querySelectorAll("circle")];
  const reduce=matchMedia("(prefers-reduced-motion: reduce)");
  const size=37,ptr=core.blood_alloc(size*8,16);
  let fill=0,frame;

  function draw() {
    const [level,left,crest,trough,right,opacity,scale,radius,ring,
      x0,x1,x2,x3,bend,tip,x4,x5,x6,x7,r,cy,top,edge,side,east,west,diameter,
      impact,rx,ry,stroke,...points]=new Float64Array(core.memory.buffer,ptr,size);
    fill=level;
    water.setAttribute("d",`M-2 ${left} C15 ${crest} 42 ${trough} 62 ${right}V65H-2Z`);
    meter.setAttribute("opacity",opacity);
    disc.setAttribute("transform",`translate(30 30) scale(${scale}) translate(-30 -30)`);
    echo.setAttribute("r",radius);
    echo.setAttribute("opacity",ring);
    neck.setAttribute("d",x0===x7?"":`M${x0} 58 Q${x0} 58.6 ${x1} 59.7
      C${x2} 61 ${x3} ${bend} 30 ${tip} C${x4} ${bend} ${x5} 61 ${x6} 59.7
      Q${x7} 58.6 ${x7} 58Z`);
    bead.setAttribute("d",!r?"":`M30 ${top} C30 ${edge} ${east} ${side} ${east} ${cy}
      a${r} ${r} 0 0 1 ${diameter} 0 C${west} ${side} 30 ${edge} 30 ${top}Z`);
    splash.setAttribute("opacity",impact);
    if (!impact) return;
    pool.setAttribute("rx",rx);
    pool.setAttribute("ry",ry);
    pool.setAttribute("stroke-width",stroke);
    drops.forEach((dot,j)=>{
      dot.setAttribute("cx",points[2*j]);
      dot.setAttribute("cy",points[2*j+1]);
    });
  }

  return (on,animate=true)=>{
    cancelAnimationFrame(frame);
    const from=fill,start=performance.now();
    function tick(now) {
      const again=core.bl_drop(on,now-start,from,animate && !reduce.matches && !document.hidden,ptr,size);
      draw();
      if (again) frame=requestAnimationFrame(tick);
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

async function init() {
  if (consolePage) {
    $("browse").hidden=false;
    $("logout").hidden=false;
    return admin(await json("/api/me"));
  }

  // Both listener views share one document. Lazy-load playback on the
  // first station visit, then keep the same audio, decoder and control socket.
  const grid=directory();
  const unmuted=restoreVolume();
  let player,loading,pending;
  function cancelPending() {
    pending?.context?.close();
    if (pending?.native) {
      audio.pause();
      audio.removeAttribute("src");
      audio.load();
    }
    pending=null;
  }
  window.addEventListener("pagehide",cancelPending);
  async function render(focus=false,card=null) {
    cancelPending();
    const id=location.pathname.split("/")[2];
    if (id && !player) {
      const request=pending=card?beginListening(card):{};
      player=await (loading??=createPlayer(id,grid.preview,unmuted));
      if (pending!==request) return;
    }
    grid.show(!id);
    $("browse").hidden=!id;
    player?.show(id,card?(pending??{}):null);
    pending=null;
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
    if (link.pathname!==location.pathname) {
      history.pushState(null,"",link.pathname);
      navigate(link.matches("#stations a")?link:null);
    }
    window.scrollTo(0,0);
  });
  window.addEventListener("popstate",()=>navigate());
  await render();
}

async function createPlayer(selected,preview,unmuted) {
  const [{instance},stations,{instance:directoryUI}] = await Promise.all([
    WebAssembly.instantiateStreaming(fetch("/player.wasm")),json("/api/stations"),
    WebAssembly.instantiateStreaming(fetch("/directory.wasm"))
  ]);
  const core = instance.exports;
  core.__wasm_call_ctors();
  const ui=directoryUI.exports;
  ui.__wasm_call_ctors();
  const deck=document.querySelector(".deck"),schedule=document.querySelector(".schedule");
  if (!stations.some(s=>s.id===selected)) stations.push(await json("/api/stations/"+selected));
  const labels=controls(ui,stations,0);
  stations.forEach((s,i)=>s.name=labels[i+2]);
  const actions=[labels,...[1,2,3].map(flags=>controls(ui,[],flags))];
  // Blood owns the listener. Keep references to the last rendered station
  // and active browser stream so only changes trigger DOM and audio effects.
  const listener=core.blood_alloc(core.bl_listener_size(),16);
  core.bl_listener_init(listener,stations.length,+$("volume").value,unmuted);
  const state=()=>new Uint32Array(core.memory.buffer,listener,7);
  let station,playing;
  const feeds=new Map();
  const selector=$("station");
  for (const s of stations) selector.add(new Option(s.name,s.id));
  selector.disabled=stations.length===1;
  if (selector.disabled) $("station-name").removeAttribute("aria-hidden");
  const viewer=$("art-view");
  $("enlarge").onclick=()=>{
    if (!current) return;
    const {track}=current,box=sleeve();
    artwork(box.firstChild,track);
    $("art-frame").replaceChildren(box);
    $("art-label").textContent=track.album || track.title;
    $("art-artist").textContent=track.artist;
    viewer.showModal();
  };
  viewer.onclick=e=>{if (e.target===viewer) viewer.close();};
  $("close-art").onclick=()=>viewer.close();
  viewer.onclose=()=>$("art-frame").replaceChildren();
  const copyLabel=$("copy").textContent;
  $("copy").onclick = async () => {
    const address = new URL(station.stream,location.href).href;
    try { await navigator.clipboard.writeText(address); $("copy").textContent="Copied!"; }
    catch { $("copy").textContent=address; }
  };
  const placeMenu=()=>{
    const box=$("outside").getBoundingClientRect(),menu=$("links");
    menu.style.left=Math.max(8,box.right-menu.offsetWidth)+"px";
    menu.style.top=(box.bottom+menu.offsetHeight+12<innerHeight?
      box.bottom+8:Math.max(8,box.top-menu.offsetHeight-8))+"px";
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
  // Keep playback errors visible while the metadata feed reconnects.
  let playbackStatus="";
  function status(text) {
    playbackStatus=text;
    $("status").textContent=text || feeds.get(station)?.warning || "";
  }
  function level(save=false) {
    const [,,,,,value,unmuted]=state();
    volume.value=value;
    audio.volume = value/100;
    if (reader) reader.gain.gain.value = value/100;
    volume.style.setProperty("--level",value+"%");
    $("level").textContent=value+"%";
    $("mute").classList.toggle("muted",!value);
    $("mute").setAttribute("aria-label",actions[value?0:2][1]);
    if (!save) return;
    try { localStorage.setItem(volumeKey,JSON.stringify({value,unmuted})); }
    catch { /* Playback and in-tab volume still work without storage. */ }
  }
  volume.oninput = () => {core.bl_volume(listener,+volume.value);level(true);};
  $("mute").onclick = () => {core.bl_mute(listener);level(true);};
  level();
  function showPlayback(active,previewing,animate) {
    if (active!==play.classList.contains("active")) animateDrop(active,animate);
    play.classList.toggle("active",active);
    play.setAttribute("aria-label",actions[active?1:0][0]);
    const link=$("listening");
    link.hidden=!previewing;
    if (!link.hidden) {
      link.href=`/play/${playing.id}`;
      link.querySelector("span").textContent=`Listening to ${playing.name}`;
    }
    for (const card of $("stations").querySelectorAll("a")) {
      const listening=!!playing && card.pathname===`/play/${playing.id}`;
      card.toggleAttribute("data-playing",listening);
      if (listening) card.setAttribute("aria-current","true");
      else card.removeAttribute("aria-current");
    }
  }
  function release() {
    clearTimeout(reconnect);
    attempts=0;
    reader?.stop();
    reader = null;
    if (audio.hasAttribute("src")) {
      audio.pause();
      audio.removeAttribute("src");
      audio.load();
    }
    status("");
  }
  const DROP=0, PAUSE=1, PLAY=2, TOGGLE=3;
  function transport(action,leaving=false) {
    core.bl_transport(listener,action);
    apply({},leaving);
  }
  function stop(leaving=false) {
    transport(PAUSE,leaving);
  }
  function startNative(native) {
    control?.pause();
    if (!native) audio.src = playing.stream;
    (native??audio.play()).then(()=>{
      if (playing && !reader) status("");
    }).catch(error => {
      if (!playing || reader || error.name==="AbortError" || audio.error?.code===MediaError.MEDIA_ERR_NETWORK) return;
      stop();
      status("Couldn’t start playback. Tune in to try again.");
    });
  }
  function apply(request,leaving=false) {
    const [shown,audible,mode,tuned,previewing]=state();
    const target=stations[audible-1],display=stations[shown-1];
    const changed=target!==playing,native=audio.hasAttribute("src");
    if (changed && playing) release();
    playing=target;
    schedule.hidden=mode!==1;
    deck.hidden=mode===0;
    deck.classList.toggle("compact",mode===2);
    if (station!==display) view(display);
    else if (changed) watchStations();
    showPlayback(!!tuned,!!previewing,changed);
    if (!changed) return;
    if (!target) {
      if (!media) return;
      media.playbackState="paused";
      // Removing an MP3 src destroys Chromium's media session. Hand it a
      // paused local element instead, without retaining any station audio.
      if (native && !leaving) control.play().then(()=>{
        if (!playing || !reader) control.pause();
      }).catch(()=>{});
      else control.pause();
      return;
    }
    if (media) {
      media.playbackState="playing";
      mediaTrack(target,feeds.get(target)?.data?.track);
    }
    status("");
    if (request.native || !capable || !target.brp) {
      request.context?.close();
      return startNative(request.native);
    }
    let session;
    try {session = reader = new Broadcast(core,+volume.value/100,status,target.id,request.context);}
    catch {request.context?.close();return startNative();}
    control?.play().catch(()=>{});
    session.run().catch(() => {
      if (reader !== session) return;
      if (session.denied) {
        stop();
        return status("Disconnected. Tune in to rejoin.");
      }
      session.stop();
      reader=null;
      startNative();
    });
  }
  let reconnect,attempts=0;
  audio.onplaying = () => { if (playing && !reader) {attempts=0;status("");} };
  audio.onended = () => {if (playing && !reader) {stop();status("Stream ended. Tune in to rejoin.");}};
  audio.onerror = () => {
    if (!playing || reader || !audio.hasAttribute("src")) return;
    const delay=core.bl_retry(1,0,attempts++,0);
    if (audio.error?.code===MediaError.MEDIA_ERR_NETWORK && delay>=0) {
      status("Rejoining live…");
      clearTimeout(reconnect);
      reconnect=setTimeout(()=>{
        if (playing && !reader) startNative();
      },delay);
      return;
    }
    stop(); status("Stream interrupted. Try again.");
  };
  play.onclick = () => transport(DROP);
  window.addEventListener("pagehide",()=>stop(true));
  if (media) {
    media.setActionHandler("play",()=>transport(PLAY));
    for (const action of ["stop","pause"]) media.setActionHandler(action,()=>stop());
  }
  window.addEventListener("keydown",event=>{
    if (event.defaultPrevented || event.repeat) return;
    const action={MediaPlay:PLAY,MediaPause:PAUSE,MediaPlayPause:TOGGLE,MediaStop:PAUSE}[event.key];
    if (typeof action!=="number") return;
    event.preventDefault();
    transport(action);
  });

  let current, offset,levelCount=0;
  const bins=144,geometrySize=2+bins*4;
  const levels=core.blood_alloc((bins+geometrySize)*8,16),geometry=levels+bins*8;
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
    while (size>floor && (area.offsetHeight>room+1 || heading.offsetHeight>parseFloat(style.lineHeight)*2+1)) {
      const excess=Math.max(0,area.offsetHeight-room);
      size=Math.max(floor,size-Math.max(2,Math.ceil(excess/3)));
      heading.style.setProperty("--fit",size+"px");
    }
  }
  new ResizeObserver(fitTitle).observe($("wave"));
  document.fonts.ready.then(fitTitle);
  function showPlays(list,items) {
    const rows=new Map([...list.children].map(row=>[row.dataset.start,row]));
    const today=new Date().toDateString();
    list.replaceChildren(...items.map(({track,start}) => {
      const previous=rows.get(String(start));
      if (previous && previous.dataset.id===track.id && previous.dataset.day===today &&
          previous.dataset.art===(track.artwork||"")) return previous;
      const row = document.createElement("li");
      row.dataset.start=start;
      row.dataset.id=track.id;
      row.dataset.day=today;
      row.dataset.art=track.artwork||"";
      const box=sleeve();
      box.firstChild.loading="lazy";
      artwork(box.firstChild,track);
      const name = document.createElement("div"), title = document.createElement("b");
      const artist = document.createElement("span"), when = document.createElement("time");
      title.textContent = track.title;
      artist.textContent = track.artist || track.album || "";
      row.title=[track.title,track.artist,track.album].filter(Boolean).join(" · ");
      name.append(title,artist);
      const date = new Date(start/48);
      when.dateTime = date.toISOString();
      when.title=date.toLocaleString();
      when.textContent=date.toLocaleTimeString([], {hour:"numeric",minute:"2-digit"});
      if (date.toDateString()!==today)
        when.prepend(element("span",date.toLocaleDateString([],{month:"short",day:"numeric"})));
      row.append(box,name,when);
      return row;
    }));
  }
  function showTrack(track) {
    heading.textContent = track.title;
    $("artist").textContent = track.artist;
    $("album").textContent = track.album || "";
    fitTitle();
    artwork($("cover"),track);
    if (!deck.hidden) document.title = `${track.title} · ${station.name} · Bloodlet`;
  }
  function update(data,clockOffset) {
    if (station.id!==data.station) return;
    if (current && data.tick < current.tick) return;
    offset = clockOffset;
    showPlays($("upcoming"),data.upcoming);
    showPlays($("tracks"),data.recent);
    $("no-recent").hidden=data.recent.length>0;
    const unchanged=current?.start===data.start && current.track.id===data.track.id &&
      current.track.artwork===data.track.artwork && current.track.waveform===data.track.waveform;
    current = data;
    if (unchanged) return;
    const {track} = current;
    showTrack(track);
    $("enlarge").disabled=false;
    const peaks=track.waveform?Uint8Array.from(atob(track.waveform),ch=>ch.charCodeAt(0)):track.peaks;
    levelCount=peaks?.length<=bins?peaks.length:0;
    if (levelCount) new Float64Array(core.memory.buffer,levels,bins).set(peaks);
    $("duration").textContent = time(track.duration);
    draw();
  }
  const canvas = $("wave"), ctx = canvas.getContext("2d");
  function draw() {
    if (!current || deck.hidden || deck.classList.contains("compact")) return;
    const {start,end} = current;
    const tick = playing===station && Number.isFinite(reader?.offset) ? reader.now() : Math.round(performance.now()*48+offset);
    const progress = Number(core.bl_progress(BigInt(tick),BigInt(start),BigInt(end)));
    $("elapsed").textContent = time(Math.min(tick,end)-start);
    const w=canvas.clientWidth, h=canvas.clientHeight, scale=devicePixelRatio;
    if (!w || !h) return;
    if (canvas.width!==Math.round(w*scale) || canvas.height!==Math.round(h*scale)) {
      canvas.width=Math.round(w*scale); canvas.height=Math.round(h*scale);
      ctx.setTransform(scale,0,0,scale,0,0);
    }
    ctx.clearRect(0,0,w,h);
    const count=core.bl_waveform(levels,levelCount,w,h,progress,geometry,geometrySize);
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
  function mediaTrack(target,track) {
    if (!media || target!==playing) return;
    media.metadata=new MediaMetadata({title:track?.title || target.name,artist:track?.artist || "",album:target.name});
  }
  // Keep the playing station's track updates for media keys while another
  // station's cover and schedule are on screen. Never open a second stream.
  function watchStations() {
    for (const [target,entry] of feeds) {
      if (target===station || target===playing) continue;
      entry.source.close();
      feeds.delete(target);
    }
    for (const target of [station,playing]) {
      if (!target || feeds.has(target)) continue;
      const api=`/api/stations/${target.id}`;
      const source=new EventSource(api+"/events");
      const entry={source};
      feeds.set(target,entry);
      function warning(text) {
        entry.warning=text;
        if (station===target && feeds.get(target)===entry) status(playbackStatus);
      }
      function receive(data) {
        if (feeds.get(target)!==entry || data.station!==target.id || (entry.data && data.tick<entry.data.tick)) return;
        if (entry.warning) warning("");
        const changed=entry.data?.start!==data.start || entry.data?.track.id!==data.track.id;
        entry.data=data;
        entry.offset=data.tick-performance.now()*48;
        if (changed) mediaTrack(target,data.track);
        if (station===target) update(data,entry.offset);
      }
      source.onmessage=e=>receive(JSON.parse(e.data));
      source.onerror=()=>warning("Reconnecting to station updates…");
      json(api+"/now?schedule=1").then(receive).catch(()=>{
        if (station!==target || feeds.get(target)!==entry || current) return;
        $("title").textContent="Offline";
        warning("Station unavailable. Retry shortly.");
      });
    }
  }
  function view(target) {
    station=target;
    const {id}=target;
    watchStations();
    status(playing ? playbackStatus : "");
    selector.value=id;
    $("station-name").textContent=station.name;
    $("return-player").href=`/play/${id}`;
    $("return-player").querySelector("span").textContent=station.name;
    $("return-player").setAttribute("aria-label",`Return to ${station.name}`);
    $("links").hidePopover?.();
    $("enlarge").disabled=true;
    $("playlist").href=station.stream+".m3u";
    current=null;
    const cached=feeds.get(target);
    if (cached.data) return update(cached.data,cached.offset);
    $("tracks").replaceChildren();
    $("upcoming").replaceChildren();
    $("no-recent").hidden=true;
    // The directory already has the current record on most visits.
    // Only the station feed sets the clock, waveform and playback metadata.
    const record=preview(id);
    if (record) showTrack(record);
    else {
      heading.textContent="Loading station…";
      $("artist").textContent=$("album").textContent="";
      const image=$("cover");
      image.parentElement.replaceChildren(image);
      image.hidden=true;
      image.removeAttribute("src");
    }
    $("duration").textContent=$("elapsed").textContent="";
    ctx.clearRect(0,0,canvas.width,canvas.height);
  }
  selector.onchange=()=>{
    window.history.replaceState(null,"",`/play/${selector.value}`);
    show(selector.value,{});
  };
  function show(id,request) {
    const handle=id?stations.findIndex(s=>s.id===id)+1:0;
    if (id && !handle) throw Error("Station is no longer available");
    viewer.close();
    $("links").hidePopover?.();
    core.bl_route(listener,handle,!!request);
    apply(request??{});
    if (deck.hidden) document.title="Stations · Bloodlet";
    else if (current) document.title=`${current.track.title} · ${station.name} · Bloodlet`;
    fitTitle();
    draw();
  }
  return {show};
}
init().catch(error => {
  console.error(error);
  $("app").textContent="Bloodlet couldn't load this station. Refresh to try again.";
});
