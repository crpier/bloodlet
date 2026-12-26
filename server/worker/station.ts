import engine from "./station.wasm";

type Projection=(input:number,n:number,out:number,capacity:number)=>number;
type Clock = {
  memory: WebAssembly.Memory;
  __wasm_call_ctors(): void;
  blood_alloc(bytes: number, align: number): number;
  blood_free(pointer:number,bytes:number):void;
  bl_catalog:Projection;
  bl_inventory:Projection;
  bl_mirror_span(offset:bigint,remaining:number,row:bigint,size:number):bigint;
  bl_release:Projection;
  bl_operator:Projection;
  bl_reconcile:Projection;
  bl_gateway:Projection;
  bl_ledger():bigint;
  bl_ledger_step(id:bigint,event:number,now:bigint,input:number,n:number):number;
  bl_ledger_take(id:bigint,out:number,n:number):number;
  bl_delivery(id:bigint,handle:number,event:number,now:bigint,bytes:bigint,through:bigint):number;
  bl_upgrade:Projection;
  bl_icy_interval():number;
  bl_continuous_size():number;
  bl_continuous_open(p:number,lag:number,burst:number,icy:number):void;
  bl_continuous_track(p:number,at:bigint,joining:number,start:bigint,end:bigint,frames:bigint,hz:bigint,size:bigint):number;
  bl_continuous_step(p:number,event:number,now:bigint,argument:bigint,flags:number,data:number,n:number):number;
  bl_continuous_title(p:number,block:number,n:number,label:number,size:number,out:number,capacity:number):number;
  bl_brp_result(aborted:number,rotation:number,verified:number,expected:number,received:number):number;
  bl_reply:Projection;
};
export const clock = new WebAssembly.Instance(engine).exports as Clock;
clock.__wasm_call_ctors();
export const now = () => Date.now()*48;

export type Answer={
  action:string;status:number;id:string;body:string;type:string;etag:string;count:number;
  disabled:string[];again:boolean;
};

export function model<T>(run:Projection,input:unknown,capacity=256):T {
  return JSON.parse(project(input,capacity,run));
}

// No view may survive a call into Wasm: the allocator can grow its memory.
export function project(input:unknown,capacity:number,run:Projection) {
  const bytes=new TextEncoder().encode(JSON.stringify(input));
  const aligned=Math.ceil(bytes.length/8)*8;
  for (let attempt=0;attempt<2;attempt++) {
    const size=aligned+capacity,p=clock.blood_alloc(size,16);
    if (!p) throw Error("Station allocation failed");
    try {
      new Uint8Array(clock.memory.buffer,p,bytes.length).set(bytes);
      const out=p+aligned;
      const result=run(p,bytes.length,out,capacity);
      if (result<0) {capacity=-result;continue;}
      if (result<=0 || result>capacity) throw Error("Invalid station input");
      return new TextDecoder().decode(new Uint8Array(clock.memory.buffer,out,result));
    } finally {clock.blood_free(p,size);}
  }
  throw Error("Invalid station output size");
}

export type Track = {
  id:string; key:string; indexKey:string; size:number; frames:number; title:string; artist:string;
  album?:string; albumArtist?:string; disc?:number; number?:number; rate:number; channels:number;
  bitrate:number; duration:number; opus?:string; waveform?:string; art?:{key:string;type:string};
};
export type Catalog = {id:string;epoch:number;rotation:string;seed:number;brp:boolean;tracks:Track[];fallback?:Track};
export type Spec = {id:string;name:string;access:string;listed:boolean;key:string;limit:number;history:number};
export type Play = {track:Track;i:number;start:number;end:number};
export type Plan = {epoch:number;prior:Play[];bad:string[];changed:number;reason:string;storageDown?:boolean;revision?:number};
type StationView={health:string;plan:Plan;handle:number};

// Shared between synchronous index reads and ICY insertions only.
let ptr=0, capacity=0;
function scratch(count:number) {
  if (count>capacity) {
    if (ptr) clock.blood_free(ptr,capacity*8);
    capacity=Math.max(2*capacity,count);
    ptr=clock.blood_alloc(capacity*8,16);
    if (!ptr) throw Error("Clock allocation failed");
  }
}

// A fresh memory per Durable Object gives its sessions the same lifetime as
// its controllers. Only one compiled module is needed across the isolate.
export class Ledger {
  private core=new WebAssembly.Instance(engine).exports as Clock;
  private id:bigint;
  constructor() {
    this.core.__wasm_call_ctors();
    this.id=this.core.bl_ledger();
  }
  deliver(handle:number,event:number,bytes:number,through:number) {
    return this.core.bl_delivery(this.id,handle,event,BigInt(Date.now()),BigInt(bytes),BigInt(through));
  }
  run<T>(event:number,data:unknown=null):T {
    const c=this.core,bytes=new TextEncoder().encode(JSON.stringify(data));
    const p=c.blood_alloc(bytes.length,16);
    if (!p) throw Error("Session allocation failed");
    let n:number;
    try {
      new Uint8Array(c.memory.buffer,p,bytes.length).set(bytes);
      n=c.bl_ledger_step(this.id,event,BigInt(Date.now()),p,bytes.length);
    } finally {c.blood_free(p,bytes.length);}
    if (!n) throw Error("Invalid session request");
    const out=c.blood_alloc(n,16);
    if (!out) throw Error("Session allocation failed");
    try {
      if (c.bl_ledger_take(this.id,out,n)!==n) throw Error("Incomplete session result");
      const view=new Uint8Array(c.memory.buffer,out,n);
      return event===11?view.slice() as T:JSON.parse(new TextDecoder().decode(view));
    } finally {c.blood_free(out,n);}
  }
}

export function continuousStep(p:number,event:number,arg:number,flags:number,page?:Uint8Array) {
  if (page) {
    if (page.length>65536) throw Error("Oversized index page");
    scratch(Math.ceil(page.length/8));
    new Uint8Array(clock.memory.buffer,ptr,page.length).set(page);
  }
  return clock.bl_continuous_step(p,event,BigInt(now()),BigInt(arg),flags,ptr,page?.length??0);
}

export function insertTitle(p:number,block:Uint8Array,{artist,title}:Track) {
  const label=new TextEncoder().encode(JSON.stringify({artist,title}));
  const capacity=block.length+4081,n=block.length+label.length;
  scratch(Math.ceil((n+capacity)/8));
  const input=new Uint8Array(clock.memory.buffer,ptr,n);
  input.set(block);
  input.set(label,block.length);
  const size=clock.bl_continuous_title(p,ptr,block.length,ptr+block.length,label.length,ptr+n,capacity);
  if (!size) throw Error("Invalid ICY interval");
  return new Uint8Array(clock.memory.buffer,ptr+n,size).slice();
}

export class Station {
  readonly handle:number;
  readonly health:string;
  readonly plan:Plan;
  constructor(private ledger:Ledger,readonly spec:Spec,readonly catalog:Catalog,plan?:Plan,old?:Station,same=false,checked=0) {
    const view=ledger.run<StationView|string>(8,{spec,catalog,plan,old:old?.handle,same,original:same?old?.plan:undefined,checked});
    if (typeof view==="string") throw Error(view);
    this.health=view.health;
    this.plan=view.plan;
    this.handle=view.handle;
  }
  private query<T>(kind:number,args:object):T {return this.ledger.run(kind,{handle:this.handle,...args});}
  at(tick:number) {
    const play=this.query<Play|null>(10,{tick});
    if (!play) throw Error("Outside retained history");
    return play;
  }
  feed(kind:"now"|"history"|"schedule"|"event",tick:number,count=0) {
    return this.query<Uint8Array>(11,{kind,tick,count});
  }
  music(params:URLSearchParams) {
    return this.query<{status:number;key:string;offset:number;length:number;size:number;through:number;header:string}>(
      12,{fields:params.size,at:params.get("at")??"",rev:params.get("rev")??"",
          count:params.get("count")??"",warm:params.get("warm")??""});
  }
  event(cursor:object) {
    return this.query<{wait:number;data:string;previous:number;last:number;start:number}|null>(13,cursor);
  }
  probes(force:boolean) {return this.query<{primary:Track|null;checks:(Track|null)[]}|null>(14,{force});}
  repair(results:boolean[]) {return this.query<Plan|null>(15,{results});}
  failure({track:{key,id},start}:Play,at:number,outage:boolean) {return this.query<Plan|null>(16,{key,id,start,at,outage});}
}
