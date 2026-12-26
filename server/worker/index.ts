import player from "./player.bin";
import directory from "./directory.bin";
import font from "./font.bin";
import css from "../web/player.css";
import script from "../web/player.js";
import art from "../web/art.js";
import client from "../web/brp.js";
import silence from "../web/media-session.flac";
import {Station,now,clock,model,Ledger,type Answer,type Plan,type Play} from "./station";
import {mp3,events} from "./stream";
import {Diagnostics,traceId} from "./diagnostics";
import {control,music,ticket} from "./brp";
import {Authentication,challenge,forbidden,credential,type Credential,type Release,type User} from "./access";
import {Database,prepare,playable,type Snapshot,type Totals,matches} from "./storage";

type Env={RADIO:R2Bucket;COORDINATOR:DurableObjectNamespace;PUBLISH_TOKEN?:string;LOCAL?:boolean;PRIVATE_ONLY?:boolean;BRP_DIAGNOSTICS?:boolean};
type Connection={user?:string;station:string;controller:AbortController;format:string};
type Session=Connection & {id:string;handle:number;trace?:string;sampleAt?:number;lastRead?:number};
const counters=(rows?:[string,Totals][])=>rows?.map(([station,{bytes,tuneIns}])=>({station,bytes,tuneIns}));
function reply(body:BodyInit|null,type:string,status=200) {
  return new Response(body,{status,headers:{"Content-Type":type,"Cache-Control":"private, no-store, no-transform",
    "X-Content-Type-Options":"nosniff","Referrer-Policy":"no-referrer","X-Frame-Options":"DENY",
    "Content-Security-Policy":"default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'"}});
}
const json=(value:unknown,status=200)=>reply(JSON.stringify(value),"application/json",status);
const missing=()=>json({error:"Not found"},404);
const acceptsHtml=(request:Request)=>!!request.headers.get("Accept")?.includes("text/html");
function consoleHtml(markup:string,status=200) {
  const response=reply(markup,"text/html; charset=utf-8",status);
  // Form submissions must send the same-origin Origin header for CSRF checks.
  response.headers.set("Referrer-Policy","same-origin");
  return response;
}
const sessionDigest=async (value:string)=>Array.from(new Uint8Array(
  await crypto.subtle.digest("SHA-256",new TextEncoder().encode(value))),b=>b.toString(16).padStart(2,"0")).join("");
function consoleRedirect(value:string,seconds=0) {
  return new Response(null,{status:303,headers:{Location:"/admin","Cache-Control":"no-store",
    "Set-Cookie":`bloodlet_console=${value}; Path=/admin; Max-Age=${seconds}; Secure; HttpOnly; SameSite=Strict`}});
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
    const h=request.headers;
    const {action,id:key,resource:sha256}=model<{action:string;id:string;resource:string}>(clock.bl_gateway,{
      path,method:request.method,secure:url.protocol==="https:",html:acceptsHtml(request),
      local:env.LOCAL===true && ["127.0.0.1","localhost"].includes(url.hostname),
      privateOnly:!!env.PRIVATE_ONLY,identified:h.has("Authorization") || !!ticket(request),
      operator:path.startsWith("/internal/") && trusted(request,env),adminHeader:h.get("X-Bloodlet")==="admin",
      origin:h.has("Origin"),sameOrigin:h.get("Origin")===url.origin,upgrade:h.has("Upgrade")
    });
    switch(action) {
      case "health": return json({ok:true});
      case "challenge": return challenge();
      case "missing": return missing();
      case "method": return json({error:"GET required"},405);
      case "object": {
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
      case "forward": break;
      default: return forbidden();
    }
    const coordinator=env.COORDINATOR.get(env.COORDINATOR.idFromName("bloodlet"));
    return coordinator.fetch(request,{signal:request.signal});
  },
};

// A single Durable Object serializes the server-wide admission decision.
// Streaming here also lets a revocation cancel the owning reader immediately.
export class Radio {
  private db:Database;
  private storage:DurableObjectStorage;
  private diagnostics?:Diagnostics;
  async alarm() {
    // Expire existing records even if capture was disabled meanwhile.
    await (this.diagnostics??new Diagnostics(this.storage)).expire();
  }
  private auth=new Authentication();
  private policy?:Release;
  private revision="";
  private stations=new Map<string,Station>();
  private disabled:string[]=[];
  private credentials:Credential[]=[];
  private connections=new Set<Connection>();
  private sessions=new Map<string,Session>();
  private tickets=new Map<string,{station:string;user?:string;expires:number}>();
  private ledger=new Ledger();
  private changing=false;
  private generation=0;
  constructor(state:DurableObjectState,private env:Env) {
    this.storage=state.storage;
    if (env.BRP_DIAGNOSTICS===true) {
      try {this.diagnostics=new Diagnostics(this.storage);} catch { /* Continue without capture. */ }
    }
    this.db=new Database(state.storage);
    const data=this.db.read<Snapshot>("active");
    if (data) {
      this.policy=data.release;this.revision=data.revision;this.disabled=data.disabled;
      this.credentials=data.credentials??[];
      data.channels.forEach(({catalog,plan},i)=>{
        this.stations.set(catalog.id,new Station(this.ledger,data.release.stations[i],catalog,plan));
      });
    }
    if (data) {this.collect();this.install();}
    this.ledger.run(0,{analytics:!!this.policy?.settings.analytics,totals:counters(this.db.read("totals"))});
  }
  private snapshot():Snapshot {
    return {version:1,revision:this.revision,release:this.policy!,disabled:this.disabled,credentials:this.credentials,
      channels:[...this.stations.values()].map(({catalog,plan})=>({catalog,plan}))};
  }
  private saveStats() {
    this.db.write("totals",this.ledger.run(3));
  }
  private install() {
    const {roles,grants,stations,users,settings}=this.policy!;
    this.ledger.run(4,{roles,grants,stations,limit:settings.limit,privateOnly:!!this.env.PRIVATE_ONLY,
      roster:{users:users.map(({name,groups,limit})=>({name,groups,limit})),
        aliases:this.credentials.map(({id,login})=>({id,login})),disabled:this.disabled}});
  }
  private recheck(publication=false,changed="",station="") {
    if (!station) {
      this.generation++;
      this.auth.clear();
      this.tickets.clear();
      this.install();
    }
    const connections=[...this.connections];
    if (!connections.length) return;
    const actions=this.ledger.run<number[]>(6,{publication,changed,station,
      listeners:connections.map(({user,station,format})=>({user,station,format}))});
    actions.forEach((action,i)=>{
      if (action) connections[i].controller.abort(action===2?"rotation":undefined);
    });
  }
  private async internal(request:Request,path:string) {
    const {action,previous,snapshot,importState:restoring}=model<{
      action:string;previous:boolean;snapshot:boolean;importState:boolean
    }>(clock.bl_operator,{path,method:request.method,active:!!this.policy,changing:this.changing});
    if (action==="diagnostics") return this.diagnostics?json(this.diagnostics.read()):missing();
    if (action==="clearDiagnostics") {
      (this.diagnostics??new Diagnostics(this.storage)).clear();
      return json({cleared:true});
    }
    if (action==="backup") return json({...this.snapshot(),totals:this.ledger.run(2)});
    if (action==="status") return json({revision:this.revision,stations:this.ledger.run(7)});
    if (action==="busy") return json({error:"Publication in progress"},409);
    if (action!=="change") return missing();
    this.changing=true;
    try {
      type Backup=Snapshot & {totals?:[string,Totals][]};
      const input=previous?this.db.read<Backup>("previous"):await request.json<Backup>();
      if (!input) return json({error:"No previous revision"},409);
      const restore=snapshot?input:undefined;
      const {release,channels:compile,mirrors}=await prepare(this.env.RADIO,this.db,input.revision,this.stations,
        this.ledger,
        !!this.env.PRIVATE_ONLY,restore);
      const channels=compile();
      const overrides=restoring?(restore?.credentials??[]):this.credentials;
      const counts=restoring?input.totals??[]:undefined;
      const plan=model<string|{disabled:string[];keep:number[]}>(clock.bl_reconcile,{
        users:release.users.map(u=>u.name),disabled:restore?restore.disabled:this.disabled,restoring,
        aliases:overrides.map(({id,login})=>({id,login})),
        counters:counters(counts)??[]
      });
      if (typeof plan==="string") throw Error(plan);
      const {disabled}=plan,credentials=plan.keep.map(i=>overrides[i]);
      const next:Snapshot={version:1,revision:input.revision,release,disabled,credentials,
        channels:channels.map(({catalog,plan})=>({catalog,plan}))};
      const totals=counts?new Map(counts):undefined;
      this.db.activate(next,this.policy?this.snapshot():undefined,mirrors,totals);
      this.policy=release;this.disabled=disabled;this.revision=input.revision;this.credentials=credentials;
      this.stations=new Map(channels.map(s=>[s.spec.id,s]));
      this.ledger.run(0,{analytics:release.settings.analytics,totals:counters(counts)});
    } catch (e) {
      return json({error:e instanceof Error?e.message:"Invalid publication"},422);
    } finally { this.changing=false;this.collect(); }
    this.recheck(true);
    return json({revision:this.revision});
  }
  private collect() {
    this.ledger.run(9,Array.from(this.stations.values(),s=>s.handle));
  }
  private replace(old:Station,plan:Plan|null) {
    if (!plan || this.stations.get(old.spec.id)!==old) return;
    try {
      const station=new Station(this.ledger,old.spec,old.catalog,plan,undefined,false,Date.now());
      const next=this.snapshot();
      next.channels[this.policy!.stations.indexOf(old.spec)].plan=plan;
      this.db.write("active",next);
      this.stations.set(old.spec.id,station);
    } finally {this.collect();}
    this.recheck(true,"",old.spec.id);
  }
  private fail(id:string,play:Play,at:number,storageDown:boolean) {
    const station=this.stations.get(id);
    if (!station) return;
    const plan=station.failure(play,at,storageDown);
    if (plan) console.warn(plan.reason,id);
    this.replace(station,plan);
  }
  private async probe(id:string,force=false) {
    const station=this.stations.get(id),batch=station?.probes(force);
    if (!station || !batch) return;
    if (batch.primary && !await playable(this.env.RADIO,batch.primary)) return;
    const results=[];
    for (const track of batch.checks) {
      if (station!==this.stations.get(id)) return;
      results.push(!track || await playable(this.env.RADIO,track));
    }
    if (station===this.stations.get(id)) this.replace(station,station.repair(results));
  }
  private account(session:Session,event:1|2,bytes=0,through=0) {
    const {station,controller,id,format,handle}=session;
    const flags=this.ledger.deliver(handle,event,bytes,through);
    if (flags&4) {
      this.connections.delete(session);
      this.sessions.delete(id);
      if (format==="brp" && !controller.signal.aborted) controller.abort();
    }
    if (flags&2) this.saveStats();
    if (!bytes) return;
    const current=this.stations.get(station);
    if (current?.plan.bad.length || current?.plan.storageDown) void this.probe(station);
  }
  private async stream(s:Station,user:User|undefined,request:Request,action:string,url:URL) {
    const station=s.spec.id,settings=this.policy!.settings;
    const h=request.headers;
    // Include only the state relevant to this request. A music read never
    // serializes other listeners, and an event feed needs no census.
    const trace=this.diagnostics && (action==="control" || action==="music")?traceId(h):undefined;
    const pool=action==="join"?[...this.tickets]:undefined;
    const owner=action==="music"?this.sessions.get(h.get("BRP-Session")??""):undefined;
    const id=action==="control" || action==="mp3"?crypto.randomUUID():"";
    const {status,error,format,icy,ticket,handle,save}=this.ledger.run<{
      handle:number;save:boolean;error:string;
      status:number;format:string;icy:boolean;ticket?:{expires:number;remove:number[]}
    }>(1,{
      station,user:user?.name,action,aborted:request.signal.aborted,
      join:h.get("X-Bloodlet")==="brp",upgrade:h.get("Upgrade")?.toLowerCase()==="websocket",
      icy:h.get("Icy-MetaData")==="1",
      id,owner:owner?.handle,
      pool:pool && {now:Date.now(),deadlines:pool.map(([,v])=>v.expires)},
    });
    if (trace && status!==200 && (action==="music" || action==="control"))
      this.diagnostics?.record(trace,action,status);
    if (status===403) return forbidden();
    if (error) return json({error},status);
    if (status!==200) return new Response(null,{status});
    if (format==="ticket" && pool && ticket) {
      for (const i of ticket.remove) this.tickets.delete(pool[i][0]);
      const key=crypto.randomUUID();
      this.tickets.set(key,{station,user:user?.name,expires:ticket.expires});
      return json({ticket:key});
    }
    if (format==="music" && owner) {
      const start=Date.now();
      let code=500,delivered=0;
      try {
        const response=await music(s,this.env.RADIO,url.searchParams,owner.controller.signal,
          (bytes,through)=>{this.account(owner,1,bytes,through);delivered=bytes;});
        code=response.status;
        return response;
      } finally {
        this.ledger.deliver(owner.handle,3,0,0);
        if (trace && owner.trace===trace) {
          const at=Date.now(),elapsed=at-start;
          const idle=Math.max(0,start-(owner.lastRead??start));
          owner.lastRead=at;
          if (code!==200 || elapsed>=500 || idle>=5000 || at>=(owner.sampleAt??0)) {
            this.diagnostics?.record(trace,"music",code,elapsed,delivered,idle);
            if (code===200) owner.sampleAt=at+30000;
          }
        }
      }
    }
    if (format!=="events" && format!=="mp3" && format!=="brp") return forbidden();
    const controller=new AbortController();
    if (format!=="brp") request.signal.addEventListener("abort",()=>controller.abort(),{once:true});
    const connection={station,user:user?.name,controller,format};
    const current=()=>this.stations.get(station)!;
    if (format==="events") {
      this.connections.add(connection);
      return reply(events(current,controller.signal,()=>this.connections.delete(connection)),"text/event-stream");
    }
    const session={...connection,id,handle,trace};
    this.connections.add(session);
    this.sessions.set(id,session);
    const release=()=>this.account(session,2);
    try {
      if (save) this.saveStats();
      if (format==="brp") {
        const response=control(request,id,s.plan.revision??1,controller.signal,code=>{
          release();
          if (trace) this.diagnostics?.record(trace,"close",code);
        });
        if (trace) this.diagnostics?.record(trace,"control",101);
        return response;
      }
      const response=reply(mp3(this.env.RADIO,settings,{
        current,signal:controller.signal,
        backup:(key,offset,length)=>this.db.backup(key,offset,length),
        commit:through=>this.account(session,1,0,through),
        failed:async (play,at,storageDown)=>this.fail(station,play,at,storageDown),
        release,sent:bytes=>this.account(session,1,bytes)
      },icy),"audio/mpeg");
      if (icy) response.headers.set("icy-metaint",String(clock.bl_icy_interval()));
      return response;
    } catch (error) {
      if (trace) this.diagnostics?.record(trace,"control",500);
      // The stream may fail during construction, before it owns cancellation.
      release();
      throw error;
    }
  }

  async fetch(request:Request):Promise<Response> {
    const url=new URL(request.url);
    const path=url.pathname;
    if (path.startsWith("/internal/")) return this.internal(request,path);
    const policy=this.policy;
    if (!policy) return json({error:"No active catalog"},503);
    const generation=this.generation,h=request.headers;
    const console=path.startsWith("/admin/") || (path==="/admin" && acceptsHtml(request));
    let user:User|Response|undefined,digest="";
    const pass=ticket(request);
    if (console) {
      // Console traffic never selects an identity from cached Basic auth.
      const cookie=h.get("Cookie")?.match(/(?:^|;\s*)bloodlet_console=([a-f0-9]{64})(?:;|$)/)?.[1];
      digest=cookie?await sessionDigest(cookie):"";
      const id=digest && this.db.consoleUser(digest);
      user=id?policy.users.find(u=>u.name===id):undefined;
    } else if (pass) {
      const entry=this.tickets.get(pass);
      this.tickets.delete(pass);
      if (!entry) return forbidden();
      user=policy.users.find(u=>u.name===entry.user);
      if (!model<boolean>(clock.bl_upgrade,{...entry,path,now:Date.now(),sameOrigin:h.get("Origin")===url.origin,
          enabled:!!user && !this.disabled.includes(user.name)})) return forbidden();
    } else user=await this.auth.identify(request,policy,this.disabled,this.credentials);
    if (generation!==this.generation) return console?forbidden():challenge();
    if (user instanceof Response) return user;
    const fits=Number(h.get("Content-Length")??Infinity)<=16384;
    const visit={path,method:request.method,user:user?.name,console,asset:assets.has(path),
      form:fits && h.get("Content-Type")?.startsWith("application/x-www-form-urlencoded"),
      origin:url.origin,etag:h.get("If-None-Match")??"",schedule:url.searchParams.get("schedule")==="1",
      limit:url.searchParams.get("limit")};
    const decide=(extra?:object)=>this.ledger.run<Answer>(5,{...visit,...extra});
    let plan=decide();
    if (plan.action==="verify") {
      const form=new URLSearchParams(await request.text());
      const result=await this.auth.verify(form.get("username")??"",form.get("password")??"",policy,this.disabled,this.credentials);
      plan=decide({user:result instanceof Response?undefined:result.name,current:generation===this.generation,
        verification:result instanceof Response?result.status:200});
      if (plan.action==="issue" && !(result instanceof Response)) {
        const value=crypto.randomUUID().replaceAll("-","")+crypto.randomUUID().replaceAll("-","");
        const next=await sessionDigest(value);
        if (generation!==this.generation) return forbidden();
        if (digest) this.db.closeConsole(digest);
        this.db.openConsole(next,result.name,Date.now()+plan.count*1000);
        return consoleRedirect(value,plan.count);
      }
    } else if (plan.action==="credentials") {
      if (!fits) return forbidden();
      const data=await request.json<{login:string;password:string}>().catch(()=>null);
      if (generation!==this.generation) return forbidden();
      const valid=typeof data?.login==="string" && data.login.trim()===data.login &&
        typeof data.password==="string" && !/[\r\n\x00]/.test(data.password);
      plan=decide({edit:true,valid,login:valid?data.login:"",passwordBytes:valid?new TextEncoder().encode(data.password).length:0});
      if (plan.action==="save" && valid) {
        const target=policy.users.find(u=>u.name===plan.id)!;
        const next=credential(target,this.credentials,data.login,data.password);
        const credentials=[...this.credentials.filter(c=>c.id!==target.name),next];
        this.db.updateAccount({...this.snapshot(),credentials},target.name);
        this.credentials=credentials;
        this.recheck(false,target.name);
        return json({saved:true,signInAgain:plan.again});
      }
    } else if (plan.action==="probe" || plan.action==="retry") {
      await this.probe(plan.id,plan.action==="retry");
      if (generation!==this.generation) return console?forbidden():challenge();
      plan=decide({probed:true});
    }
    const {action,id,status,body,type,etag}=plan;
    switch (action) {
      case "reply": return reply(body,type,status);
      case "challenge": return challenge();
      case "missing": return missing();
      case "logout":
        if (digest) this.db.closeConsole(digest);
        return consoleRedirect("");
      case "login": case "console": return consoleHtml(body,status);
      case "style": return reply(css.replace("/manrope.woff2","/admin/manrope.woff2"),"text/css");
      case "font": return reply(font,"font/woff2");
      case "asset": {
        const asset=assets.get(id);
        return asset?reply(...asset):missing();
      }
      case "disconnect": {
        const s=this.sessions.get(id);
        if (!s) return missing();
        s.controller.abort();
        return json({disconnected:true});
      }
      case "disable":
        this.db.updateAccount({...this.snapshot(),disabled:plan.disabled},id);
        this.disabled=plan.disabled;
        this.recheck();
        return json({name:id,disabled:this.disabled.includes(id)});
      case "art": {
        const headers={"Cache-Control":"private, no-cache",ETag:etag,Vary:"Authorization",
          "Content-Type":type,"X-Content-Type-Options":"nosniff"};
        if (status===304) return new Response(null,{status,headers});
        const source=await this.env.RADIO.get(id);
        if (!source || !matches(source,id) || generation!==this.generation) {
          await source?.body.cancel();return missing();
        }
        return new Response(source.body,{headers});
      }
      case "now": case "schedule": case "history":
        return reply(this.stations.get(id)!.feed(action,now(),plan.count),type);
      case "join": case "music": case "events": case "mp3": case "control":
        return this.stream(this.stations.get(id)!,user,request,action,url);
      default: return forbidden();
    }
  }
}
