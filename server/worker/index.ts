import player from "./player.bin";
import directory from "./directory.bin";
import font from "./font.bin";
import html from "../web/index.html";
import loginPage from "../web/admin-login.html";
import css from "../web/player.css";
import script from "../web/player.js";
import art from "../web/art.js";
import client from "../web/brp.js";
import silence from "../web/media-session.flac";
import {Station,now,type Play} from "./station";
import {listenerPage} from "./directory";
import {mp3,events} from "./stream";
import {control,music,ticket} from "./brp";
import {Authentication,challenge,forbidden,listen,permits,credential,login,type Credential,type Release,type User} from "./access";
import {Database,prepare,playable,type Snapshot,type Totals,matches} from "./storage";

type Env={RADIO:R2Bucket;COORDINATOR:DurableObjectNamespace;PUBLISH_TOKEN?:string;LOCAL?:boolean;PRIVATE_ONLY?:boolean};
type Connection={user?:string;station:string;controller:AbortController};
type Session=Connection & {id:string;format:string;started:number;bytes:number;through:number;busy?:boolean};
const empty=()=>({tuneIns:0,bytes:0});
function reply(body:BodyInit|null,type:string,status=200) {
  return new Response(body,{status,headers:{"Content-Type":type,"Cache-Control":"private, no-store, no-transform",
    "X-Content-Type-Options":"nosniff","Referrer-Policy":"no-referrer","X-Frame-Options":"DENY",
    "Content-Security-Policy":"default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'"}});
}
const json=(value:unknown,status=200)=>reply(JSON.stringify(value),"application/json",status);
const missing=()=>json({error:"Not found"},404);
const offline=()=>json({error:"Station offline"},503);
const consoleRoute=(request:Request,path:string)=>path.startsWith("/admin/") ||
  path==="/admin" && request.headers.get("Accept")?.includes("text/html");
function consoleHtml(markup:string,status=200) {
  const response=reply(markup,"text/html; charset=utf-8",status);
  // Form submissions must send the same-origin Origin header for CSRF checks.
  response.headers.set("Referrer-Policy","same-origin");
  return response;
}
const signIn=(message="",status=200)=>consoleHtml(loginPage.replace("<!--message-->",message),status);
const sessionDigest=async (value:string)=>Array.from(new Uint8Array(
  await crypto.subtle.digest("SHA-256",new TextEncoder().encode(value))),b=>b.toString(16).padStart(2,"0")).join("");
function consoleRedirect(value:string) {
  return new Response(null,{status:303,headers:{Location:"/admin","Cache-Control":"no-store",
    "Set-Cookie":`bloodlet_console=${value}; Path=/admin; Max-Age=${value?28800:0}; Secure; HttpOnly; SameSite=Strict`}});
}
const assets=new Map<string,[BodyInit,string]>([
  ["/media-session.flac",[silence,"audio/flac"]],
  ["/player.wasm",[player,"application/wasm"]],["/manrope.woff2",[font,"font/woff2"]],
  ["/directory.wasm",[directory,"application/wasm"]],
  ["/player.css",[css,"text/css"]],["/player.js",[script,"text/javascript"]],
  ["/art.js",[art,"text/javascript"]],["/brp.js",[client,"text/javascript"]]
]);
function trusted(request:Request,env:Env) {
  if (!env.PUBLISH_TOKEN || env.PUBLISH_TOKEN.length<32) return false;
  const encoder=new TextEncoder(),expected=encoder.encode(`Bearer ${env.PUBLISH_TOKEN}`);
  const actual=encoder.encode(request.headers.get("Authorization")??"");
  return actual.length===expected.length && crypto.subtle.timingSafeEqual(actual,expected);
}

export default {
  async fetch(request:Request,env:Env) {
    const url=new URL(request.url),path=url.pathname;
    if (url.protocol!=="https:" && !(env.LOCAL===true && ["127.0.0.1","localhost"].includes(url.hostname)))
      return forbidden();
    if (path==="/health") return json({ok:true});
    const consoleRequest=consoleRoute(request,path);
    if (env.PRIVATE_ONLY && !consoleRequest && !path.startsWith("/internal/") &&
        !request.headers.has("Authorization") && !ticket(request))
      return challenge();
    if (path.startsWith("/internal/")) {
      if (!trusted(request,env)) return forbidden();
      const match=/^\/internal\/objects\/((?:mp3|index|art|opus|catalog|release)\/([a-f0-9]{64}))$/.exec(path);
      if (match) {
        const [,key,sha256]=match;
        if (request.method==="HEAD") {
          const item=await env.RADIO.head(key);
          if (!item) return missing();
          return new Response(null,{status:matches(item,key)?200:409,headers:{"X-Size":String(item.size)}});
        }
        if (request.method==="PUT" && request.body) {
          const saved=await env.RADIO.put(key,request.body,{sha256});
          return json({size:saved.size},201);
        }
        return missing();
      }
    } else if (request.method!=="GET") {
      const form=path==="/admin/session" || path==="/admin/logout";
      if (!form && !path.startsWith("/api/admin/") && !path.startsWith("/admin/api/admin/"))
        return json({error:"GET required"},405);
      if (form && request.method!=="POST" || !form && request.headers.get("X-Bloodlet")!=="admin" ||
          (consoleRequest || request.headers.has("Origin")) && request.headers.get("Origin")!==url.origin)
        return forbidden();
    }
    if (request.headers.has("Upgrade") && request.headers.has("Origin") &&
        request.headers.get("Origin")!==url.origin) return forbidden();
    const coordinator=env.COORDINATOR.get(env.COORDINATOR.idFromName("bloodlet"));
    return coordinator.fetch(request,{signal:request.signal});
  },
};

// A single Durable Object serializes the server-wide admission decision.
// Streaming here also lets a revocation cancel the owning reader immediately.
export class Radio {
  private db:Database;
  private auth=new Authentication();
  private policy?:Release;
  private revision="";
  private stations=new Map<string,Station>();
  private disabled:string[]=[];
  private credentials:Credential[]=[];
  private connections=new Set<Connection>();
  private sessions=new Map<string,Session>();
  private tickets=new Map<string,{station:string;user?:string;expires:number}>();
  private totals=new Map<string,Totals>();
  private traffic=new Map<string,Map<number,number>>();
  private saved=0;
  private changing=false;
  private generation=0;
  private checked=new Map<string,number>();
  constructor(state:DurableObjectState,private env:Env) {
    this.db=new Database(state.storage);
    const data=this.db.read<Snapshot>("active");
    if (data) {
      this.policy=data.release;this.revision=data.revision;this.disabled=data.disabled;
      this.credentials=data.credentials??[];
      data.channels.forEach(({catalog,plan},i)=>{
        this.stations.set(catalog.id,new Station(data.release.stations[i],catalog,plan));
      });
    }
    this.totals=new Map(this.db.read<[string,Totals][]>("totals")??[]);
  }
  private snapshot():Snapshot {
    return {version:1,revision:this.revision,release:this.policy!,disabled:this.disabled,credentials:this.credentials,
      channels:[...this.stations.values()].map(({catalog,plan})=>({catalog,plan}))};
  }
  private saveStats() {
    this.db.write("totals",[...this.totals]);
    this.saved=Date.now();
  }
  private recheck(publication=false) {
    this.generation++;
    this.auth.clear();
    this.tickets.clear();
    for (const c of this.connections) {
      const station=this.stations.get(c.station),user=this.policy!.users.find(u=>u.name===c.user);
      if (!station || c.user && (!user || this.disabled.includes(c.user)) ||
          !listen(this.policy!,user,station.spec)) c.controller.abort();
      else if (publication && "format" in c && c.format==="brp") c.controller.abort("rotation");
    }
  }
  private async internal(request:Request,path:string) {
    if (path==="/internal/backup" && request.method==="GET" && this.policy)
      return json({...this.snapshot(),totals:[...this.totals]});
    if (path==="/internal/status" && request.method==="GET")
      return json({revision:this.revision,stations:this.health()});
    if (!["/internal/activate","/internal/restore","/internal/rollback"].includes(path) ||
        request.method!=="POST") return missing();
    if (this.changing) return json({error:"Publication in progress"},409);
    this.changing=true;
    try {
      const input=path.endsWith("rollback")?this.db.read<Snapshot>("previous"):
        await request.json<Snapshot & {totals?:[string,Totals][]}>();
      if (!input) return json({error:"No previous revision"},409);
      const restore=path.endsWith("activate")?undefined:input;
      const {release,channels}=await prepare(this.env.RADIO,this.db,input.revision,this.stations,id=>{
        let through=0;
        for (const s of this.sessions.values()) if (s.station===id) through=Math.max(through,s.through);
        return through;
      },restore);
      const disabled=restore?.disabled??this.disabled.filter(n=>release.users.some(u=>u.name===n));
      const credentials=path.endsWith("restore")?(restore?.credentials??[]):
        this.credentials.filter(c=>release.users.some(u=>u.name===c.id));
      if (new Set(release.users.map(u=>login(u,credentials))).size!==release.users.length)
        throw Error("Duplicate login name");
      const next:Snapshot={version:1,revision:input.revision,release,disabled,credentials,
        channels:channels.map(({catalog,plan})=>({catalog,plan}))};
      if (this.env.PRIVATE_ONLY && (!release.users.length || channels.some(s=>s.spec.access==="public")))
        throw Error("This deployment requires authenticated stations");
      const totals=path.endsWith("restore")?
        new Map((input as Snapshot & {totals?:[string,Totals][]}).totals??[]):undefined;
      if (totals) for (const [id,value] of totals) {
        if (typeof id!=="string" || !Number.isSafeInteger(value.bytes) || !Number.isSafeInteger(value.tuneIns))
          throw Error("Invalid counters");
      }
      this.db.activate(next,this.policy?this.snapshot():undefined,channels,totals);
      this.policy=release;this.disabled=disabled;this.revision=input.revision;this.credentials=credentials;
      this.stations=new Map(channels.map(s=>[s.spec.id,s]));
      if (totals) {this.totals=totals;this.traffic.clear();}
      this.checked.clear();
      this.recheck(true);
      return json({revision:this.revision});
    } catch (e) {
      return json({error:e instanceof Error?e.message:"Invalid publication"},422);
    } finally { this.changing=false; }
  }
  private health() {
    return [...this.stations.values()].map(s=>({...s.info(),changed:s.plan.changed,
      reason:s.plan.reason || (!s.catalog.tracks.length?"Empty primary rotation":""),reindex:s.plan.bad.length}));
  }
  private replace(old:Station,station:Station) {
    if (this.stations.get(old.spec.id)!==old) return;
    this.stations.set(old.spec.id,station);
    this.db.write("active",this.snapshot());
    for (const c of this.connections) {
      if (c.station!==old.spec.id) continue;
      if (!station.period) c.controller.abort();
      else if ("format" in c && c.format==="brp") c.controller.abort("rotation");
    }
  }
  private fail(id:string,play:Play,at:number,storageDown:boolean) {
    const station=this.stations.get(id);
    if (!station || station.plan.bad.includes(play.track.key) || storageDown && station.plan.storageDown) return;
    const cut=Math.max(at,play.start);
    const bad=storageDown?station.plan.bad:[...station.plan.bad,play.track.key];
    console.warn(storageDown?"Storage unavailable":"Recording unavailable; verify or reindex",id,play.track.id);
    const replacement=station.change(station.spec,station.catalog,cut,bad,
      storageDown?"Storage unavailable":`Recording ${play.track.id} unavailable; verify or reindex`,
      storageDown || !!station.plan.storageDown);
    this.replace(station,replacement);
    this.checked.set(id,Date.now());
  }
  private async probe(id:string,force=false) {
    const station=this.stations.get(id);
    if (!station || (!station.plan.bad.length && !station.plan.storageDown) ||
        !force && Date.now()-(this.checked.get(id)??0)<5000) return;
    this.checked.set(id,Date.now());
    if (station.plan.storageDown) {
      const primary=station.catalog.tracks.find(t=>!station.plan.bad.includes(t.key));
      if (!primary || !await playable(this.env.RADIO,primary)) return;
    }
    const bad=[];
    for (const key of station.plan.bad) {
      const track=station.catalog.tracks.find(t=>t.key===key)??station.catalog.fallback;
      if (track && !await playable(this.env.RADIO,track)) bad.push(key);
    }
    if (!station.plan.storageDown && bad.length===station.plan.bad.length) return;
    const cut=station.period?station.at(now()).end:now();
    this.replace(station,station.change(station.spec,station.catalog,cut,bad,bad.length?station.plan.reason:""));
  }
  private stats(id?:string) {
    const active=[...this.sessions.values()].filter(s=>!id||s.station===id).length;
    if (!this.policy!.settings.analytics) return {active,analytics:false};
    let tuneIns=0,bytes=0,recent=0;
    for (const [station,total] of this.totals) {
      if (id && station!==id) continue;
      tuneIns+=total.tuneIns;bytes+=total.bytes;
      for (const [sec,n] of this.traffic.get(station)??[])
        if (sec>Math.floor(Date.now()/1000)-10) recent+=n;
    }
    return {active,tuneIns,bytes,bitsPerSecond:Math.round(recent*8/10)};
  }
  // Browser console uses a path-scoped session only. Cached listener Basic
  // credentials never select an admin identity, or vice versa.
  private async consoleRequest(request:Request,path:string) {
    const generation=this.generation;
    const policy=this.policy!;
    const cookie=request.headers.get("Cookie")?.match(/(?:^|;\s*)bloodlet_console=([a-f0-9]{64})(?:;|$)/)?.[1];
    const digest=cookie?await sessionDigest(cookie):"";
    if (generation!==this.generation) return forbidden();
    if (path==="/admin/logout" && request.method==="POST") {
      if (digest) this.db.closeConsole(digest);
      return consoleRedirect("");
    }
    if (path==="/admin/session" && request.method==="POST") {
      if (!request.headers.get("Content-Type")?.startsWith("application/x-www-form-urlencoded") ||
          Number(request.headers.get("Content-Length")??Infinity)>16384) return forbidden();
      const form=new URLSearchParams(await request.text());
      const user=await this.auth.verify(form.get("username")??"",form.get("password")??"",policy,this.disabled,this.credentials);
      if (generation!==this.generation) return signIn("Access changed. Sign in again.",403);
      if (user instanceof Response && user.status===429) return signIn("Too many attempts. Try again in a minute.",429);
      if (user instanceof Response || !permits(policy,user,"monitor"))
        return signIn("Check your admin username and password.",403);
      const value=crypto.randomUUID().replaceAll("-","")+crypto.randomUUID().replaceAll("-","");
      const next=await sessionDigest(value);
      if (generation!==this.generation) return forbidden();
      if (digest) this.db.closeConsole(digest);
      this.db.openConsole(next,user.name,Date.now()+28800000);
      return consoleRedirect(value);
    }
    if (path==="/admin/player.css") return reply(css.replace("/manrope.woff2","/admin/manrope.woff2"),"text/css");
    if (path==="/admin/manrope.woff2") return reply(font,"font/woff2");
    const id=digest && this.db.consoleUser(digest);
    const user=policy.users.find(u=>u.name===id);
    const home=path==="/admin" || path==="/admin/";
    if (!user || this.disabled.includes(user.name) || !permits(policy,user,"monitor"))
      return home?signIn():json({error:"Sign in again"},401);
    if (home) return consoleHtml(html.replaceAll('="/player.', '="/admin/player.'));
    const local=path.slice("/admin".length);
    if (local==="/api/me") return json({name:user.name,admin:true,manage:permits(policy,user,"manage"),
      disconnect:permits(policy,user,"disconnect")});
    if (local.startsWith("/api/admin/")) return this.admin(request,local,user);
    const asset=assets.get(local);
    return asset?reply(...asset):missing();
  }
  private async admin(request:Request,path:string,user:User) {
    const can=(action:string)=>permits(this.policy!,user,action);
    if (request.method==="GET") {
      if (!can("monitor")) return forbidden();
      if (path==="/admin") return reply(html,"text/html; charset=utf-8");
      if (path==="/api/admin/stats") return json(this.stats());
      if (path==="/api/admin/stats/stations") return json(this.health().map(s=>({...s,...this.stats(s.id)})));
      if (path==="/api/admin/sessions") return json([...this.sessions.values()].map(({controller,through,...s})=>
        ({...s,duration:Math.floor((Date.now()-s.started)/1000)})));
      if (path==="/api/admin/users") {
        if (!can("manage")) return forbidden();
        return json(this.policy!.users.map(u=>({name:u.name,login:login(u,this.credentials),groups:u.groups,
          limit:u.limit,disabled:this.disabled.includes(u.name)})));
      }
    }
    const session=/^\/api\/admin\/sessions\/([a-f0-9-]+)$/.exec(path);
    if (session && request.method==="DELETE") {
      if (!can("disconnect")) return forbidden();
      const s=this.sessions.get(session[1]);
      if (!s) return missing();
      s.controller.abort();
      return json({disconnected:true});
    }
    const edit=/^\/api\/admin\/users\/([\w-]+)\/credentials$/.exec(path);
    if (edit && request.method==="POST") {
      if (!can("manage") || !new URL(request.url).pathname.startsWith("/admin/api/") ||
          Number(request.headers.get("Content-Length")??Infinity)>16384) return forbidden();
      const generation=this.generation;
      const data=await request.json<{login:string;password:string}>().catch(()=>null);
      if (generation!==this.generation) return forbidden();
      const target=this.policy!.users.find(u=>u.name===edit[1]);
      if (!target) return missing();
      if (target!==user && permits(this.policy!,target,"manage")) return forbidden();
      if (!data || typeof data.login!=="string" || !data.login || data.login.length>128 ||
          data.login.trim()!==data.login || /[:\x00-\x1f\x7f]/.test(data.login) ||
          typeof data.password!=="string" || /[\r\n\x00]/.test(data.password) ||
          new TextEncoder().encode(data.password).length>1024 ||
          new TextEncoder().encode(data.login+":"+data.password).length>1530)
        return json({error:"Enter a valid username and password."},400);
      if (this.policy!.users.some(u=>u!==target && login(u,this.credentials)===data.login))
        return json({error:"Username already in use."},409);
      const next=credential(target,this.credentials,data.login,data.password);
      const credentials=[...this.credentials.filter(c=>c.id!==target.name),next];
      this.db.updateAccount({...this.snapshot(),credentials},target.name);
      this.credentials=credentials;
      for (const c of this.connections) if (c.user===target.name) c.controller.abort();
      this.recheck();
      return json({saved:true,signInAgain:target===user});
    }
    const account=/^\/api\/admin\/users\/([\w-]+)\/(disable|enable)$/.exec(path);
    if (account && request.method==="POST") {
      if (!can("manage")) return forbidden();
      const name=account[1];
      if (!this.policy!.users.some(u=>u.name===name)) return missing();
      if (user.name===name) return json({error:"Cannot disable yourself"},409);
      this.disabled=this.disabled.filter(n=>n!==name);
      if (account[2]==="disable") this.disabled.push(name);
      this.db.updateAccount(this.snapshot(),name);
      this.recheck();
      return json({name,disabled:this.disabled.includes(name)});
    }
    const retry=/^\/api\/admin\/stations\/([\w-]+)\/retry$/.exec(path);
    if (retry && request.method==="POST") {
      if (!can("manage")) return forbidden();
      if (!this.stations.has(retry[1])) return missing();
      await this.probe(retry[1],true);
      return json(this.health().find(s=>s.id===retry[1]));
    }
    return missing();
  }

  private sent(session:Session,bytes:number) {
    const station=session.station;
    session.bytes+=bytes;
    if (this.policy!.settings.analytics) {
      const totals=this.totals.get(station)??empty();
      totals.bytes+=bytes;
      this.totals.set(station,totals);
      const sec=Math.floor(Date.now()/1000),window=this.traffic.get(station)??new Map<number,number>();
      for (const key of window.keys()) if (key<=sec-10) window.delete(key);
      window.set(sec,(window.get(sec)??0)+bytes);
      this.traffic.set(station,window);
      if (Date.now()-this.saved>10000) this.saveStats();
    }
    const current=this.stations.get(station);
    if (current?.plan.bad.length || current?.plan.storageDown) void this.probe(station);
  }
  private stream(s:Station,user:User|undefined,request:Request,format:"events"|"mp3"|"brp") {
    const station=s.spec.id,settings=this.policy!.settings;
    const controller=new AbortController();
    if (request.signal.aborted) return new Response(null,{status:499});
    if (format!=="brp") request.signal.addEventListener("abort",()=>controller.abort(),{once:true});
    const connection={station,user:user?.name,controller};
    const current=()=>this.stations.get(station)!;
    if (format==="events") {
      this.connections.add(connection);
      return reply(events(current,controller.signal,()=>this.connections.delete(connection)),"text/event-stream");
    }
    const sessions=[...this.sessions.values()];
    if (settings.limit && sessions.length>=settings.limit ||
        s.spec.limit && sessions.filter(x=>x.station===station).length>=s.spec.limit ||
        user?.limit && sessions.filter(x=>x.user===user.name).length>=user.limit)
      return json({error:"Listener limit reached"},429);
    const id=crypto.randomUUID();
    const session={...connection,id,format,started:Date.now(),bytes:0,through:0};
    this.connections.add(session);
    this.sessions.set(id,session);
    const total=this.totals.get(station)??empty();
    if (settings.analytics) {
      total.tuneIns++;
      this.totals.set(station,total);
      this.saveStats();
    }
    const release=()=>{
      this.connections.delete(session);
      this.sessions.delete(id);
      if (format==="brp" && !controller.signal.aborted) controller.abort();
      if (this.policy!.settings.analytics) this.saveStats();
    };
    if (format==="brp") return control(request,id,s.plan.revision??1,controller.signal,release);
    const icy=request.headers.get("Icy-MetaData")==="1";
    const response=reply(mp3(this.env.RADIO,settings,{
      current,signal:controller.signal,
      backup:(key,offset,length)=>this.db.backup(key,offset,length),
      commit:through=>{session.through=through;},
      failed:async (play,at,storageDown)=>this.fail(station,play,at,storageDown),
      release,sent:bytes=>this.sent(session,bytes)
    },icy),"audio/mpeg");
    if (icy) response.headers.set("icy-metaint","16384");
    return response;
  }

  async fetch(request:Request):Promise<Response> {
    const url=new URL(request.url);
    // Support legacy VLC presets without redirecting authenticated requests.
    const path=url.pathname.replace(/^\/listen\/([a-z][a-z0-9-]*\.mp3)$/,"/$1");
    if (path.startsWith("/internal/")) return this.internal(request,path);
    if (!this.policy) return json({error:"No active catalog"},503);
    if (consoleRoute(request,path)) return this.consoleRequest(request,path);
    const generation=this.generation;
    const pass=ticket(request);
    let user:User|Response|undefined;
    if (pass) {
      const entry=this.tickets.get(pass);
      this.tickets.delete(pass);
      if (!entry || entry.expires<=Date.now() || path!==`/brp/1/${entry.station}/control` ||
          request.headers.get("Origin")!==url.origin) return forbidden();
      user=this.policy.users.find(u=>u.name===entry.user);
      if (entry.user && (!user || this.disabled.includes(entry.user))) return forbidden();
    } else user=await this.auth.identify(request,this.policy,this.disabled,this.credentials);
    if (generation!==this.generation) return challenge();
    if (user instanceof Response) return user;
    const stations=[...this.stations.values()];
    const allowed=(s:Station)=>listen(this.policy!,user,s.spec);
    if (path==="/admin" || path.startsWith("/api/admin/")) return user?this.admin(request,path,user):challenge();
    if (!user && (this.env.PRIVATE_ONLY || !stations.some(s=>s.spec.access==="public") || path==="/login")) return challenge();
    if (path==="/ready") {
      const ready=stations.some(s=>s.period>0);
      return json({ready},ready?200:503);
    }
    const listed=()=>stations.filter(s=>s.spec.listed && allowed(s));
    const page=(player:boolean)=>reply(listenerPage(listed(),!user && this.policy!.users.length>0,player),
      "text/html; charset=utf-8");
    if (path==="/api/stations") return json(listed().map(s=>s.info()));
    if (path==="/" || path==="/login") return page(false);
    if (path==="/api/me") return json({name:user?.name,admin:permits(this.policy,user,"monitor"),
      manage:permits(this.policy,user,"manage"),disconnect:permits(this.policy,user,"disconnect"),
      login:this.policy.users.length>0});
    const asset=assets.get(path);
    if (asset) return reply(...asset);
    const parts=path.split("/");
    const id=path.startsWith("/api/stations/")?parts[3]:path.startsWith("/play/")?parts[2]:
      path.startsWith("/brp/1/")?(parts[4]?parts[3]:stations[0].spec.id):parts[1].split(".")[0];
    let s=this.stations.get(id);
    if (!s) return missing();
    if (!allowed(s)) return user?forbidden():challenge();
    if (s.plan.bad.length || s.plan.storageDown) {
      await this.probe(id);
      if (generation!==this.generation) return challenge();
      s=this.stations.get(id)!;
    }
    const api=`/api/stations/${id}`;
    if (path===api) return json(s.info());
    if (path==="/play/"+id) return page(true);
    if (path===api+"/history") {
      const count=Number(url.searchParams.get("limit")??Math.min(20,s.spec.history));
      if (!Number.isInteger(count)||count<1||count>s.spec.history) return json({error:"Invalid limit"},400);
      return json(s.history(now(),count));
    }
    if (path.startsWith(api+"/art/")) {
      const image=s.artwork(path.slice(api.length+5));
      if (!image) return missing();
      const etag=`"${image.key.split("/")[1]}"`;
      const headers={"Cache-Control":"private, no-cache",ETag:etag,Vary:"Authorization",
        "Content-Type":image.type,"X-Content-Type-Options":"nosniff"};
      if (request.headers.get("If-None-Match")===etag) return new Response(null,{status:304,headers});
      const source=await this.env.RADIO.get(image.key);
      if (!source || !matches(source,image.key) || generation!==this.generation) {
        await source?.body.cancel();return missing();
      }
      return new Response(source.body,{headers});
    }
    if (!s.period) return offline();
    if (path===api+"/now") return json(url.searchParams.get("schedule")==="1"?s.schedule(now()):s.describe(now()));
    if (path===api+"/events") return this.stream(s,user,request,"events");
    if (path==="/"+id || path===`/${id}.mp3`) return this.stream(s,user,request,"mp3");
    if (path===`/${id}.m3u` || path===`/${id}.mp3.m3u`)
      return reply(`#EXTM3U\n${url.origin}${path.slice(0,-4)}\n`,"audio/x-mpegurl");
    if (s.catalog.brp) {
      const base=parts[4]?`/brp/1/${id}`:"/brp/1";
      if (path===`/brp/1/${id}/join`) {
        if (request.headers.get("X-Bloodlet")!=="brp") return forbidden();
        for (const [k,v] of this.tickets) if (v.expires<=Date.now()) this.tickets.delete(k);
        if (this.tickets.size>=256) return json({error:"Too many pending joins"},429);
        const key=crypto.randomUUID();
        this.tickets.set(key,{station:id,user:user?.name,expires:Date.now()+15000});
        return json({ticket:key});
      }
      if (path===base+"/control") {
        if (request.headers.get("Upgrade")?.toLowerCase()!=="websocket") return new Response(null,{status:426});
        return this.stream(s,user,request,"brp");
      }
      if (path===base+"/music") {
        const session=this.sessions.get(request.headers.get("BRP-Session")??"");
        if (!session || session.format!=="brp" || session.station!==id || session.user!==user?.name)
          return forbidden();
        if (session.busy) return json({error:"Read already in progress"},409);
        session.busy=true;
        try {
          return await music(s,this.env.RADIO,url.searchParams,session.controller.signal,(bytes,through)=>{
            session.through=Math.max(session.through,through);
            this.sent(session,bytes);
          });
        } finally {session.busy=false;}
      }
    }
    return missing();
  }
}
