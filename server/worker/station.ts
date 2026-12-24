import engine from "./station.wasm";

type Clock = {
  memory: WebAssembly.Memory;
  __wasm_call_ctors(): void;
  blood_alloc(bytes: number, align: number): number;
  blood_free(pointer:number,bytes:number):void;
  bl_cycle(now: bigint, epoch: bigint, period: bigint): bigint;
  bl_track(elapsed: bigint, ends: number, count: number): bigint;
  bl_shuffle(order:number, count:number, seed:bigint, cycle:bigint):void;
  bl_listen(access:bigint, signed:bigint, grant:bigint):bigint;
  bl_mp3_frame(elapsed: bigint, hz: bigint): bigint;
  bl_ticks(samples: bigint, hz: bigint): bigint;
  bl_opus_first(elapsed: bigint, skip: bigint, warm: bigint): bigint;
};
export const clock = new WebAssembly.Instance(engine).exports as Clock;
clock.__wasm_call_ctors();
export const now = () => Date.now()*48;

export type Track = {
  id:string; key:string; indexKey:string; size:number; frames:number; title:string; artist:string;
  album?:string; albumArtist?:string; disc?:number; number?:number; rate:number; channels:number;
  bitrate:number; duration:number; opus?:string; waveform?:string; art?:{key:string;type:string};
};
export type Catalog = {id:string;epoch:number;rotation:string;seed:number;brp:boolean;tracks:Track[];fallback?:Track};
export type Spec = {id:string;name:string;access:string;listed:boolean;key:string;limit:number;history:number};
export type Play = {track:Track;i:number;start:number;end:number};
export type Plan = {epoch:number;prior:Play[];bad:string[];changed:number;reason:string;storageDown?:boolean;revision?:number};

// Reuse one synchronous scratch vector for all stations. Frame offsets live
// in separate R2 objects; the clock only needs the cumulative durations.
let ptr=0, capacity=0;
function scratch(count:number) {
  if (count>capacity) {
    if (ptr) clock.blood_free(ptr,capacity*8);
    capacity=Math.max(2*capacity,count);
    ptr=clock.blood_alloc(capacity*8,16);
    if (!ptr) throw Error("Clock allocation failed");
  }
  return new BigUint64Array(clock.memory.buffer,ptr,count);
}

function albums(tracks:Track[]) {
  const grouped=new Map<string,number[]>();
  tracks.forEach((t,i)=>{
    const key=t.album?JSON.stringify([t.albumArtist||t.artist,t.album]):String(i);
    if (!grouped.has(key)) grouped.set(key,[]);
    grouped.get(key)!.push(i);
  });
  return [...grouped.values()].map(group=>group.sort((a,b)=>
    (tracks[a].disc||1)-(tracks[b].disc||1) || (tracks[a].number||0)-(tracks[b].number||0)));
}

export class Station {
  readonly groups:number[][];
  readonly tracks:Track[];
  readonly period:number;
  readonly health:string;
  private cycles=new Map<number,{order:number[];ends:BigUint64Array}>();
  constructor(readonly spec:Spec,readonly catalog:Catalog,readonly plan:Plan={
    epoch:catalog.epoch,prior:[],bad:[],changed:Date.now(),reason:""
  }) {
    const primary=plan.storageDown?[]:catalog.tracks.filter(t=>!plan.bad.includes(t.key));
    const backup=catalog.fallback;
    this.tracks=primary.length?primary:backup&&!plan.bad.includes(backup.key)?[backup]:[];
    this.health=!this.tracks.length?"offline":!primary.length?"fallback":plan.bad.length?"degraded":"healthy";
    this.period=this.tracks.reduce((n,t)=>n+t.duration,0);
    if (!Number.isSafeInteger(this.period)) throw Error("Invalid rotation");
    this.groups=catalog.rotation==="album"?albums(this.tracks):this.tracks.map((_,i)=>[i]);
  }

  private rotation(origin:number) {
    const cycle=this.catalog.rotation==="sequential"?0:(origin-this.plan.epoch)/this.period;
    const cached=this.cycles.get(cycle);
    if (cached) return cached;
    const indexes=scratch(this.groups.length);
    for (let i=0;i<indexes.length;i++) indexes[i]=BigInt(i);
    if (this.catalog.rotation!=="sequential")
      clock.bl_shuffle(ptr,indexes.length,BigInt(this.catalog.seed),BigInt(cycle));
    const order=Array.from(indexes,i=>this.groups[Number(i)]).flat();
    let tick=0;
    const ends=BigUint64Array.from(order.map(i=>BigInt(tick+=this.tracks[i].duration)));
    if (this.cycles.size>=3) this.cycles.delete(this.cycles.keys().next().value!);
    this.cycles.set(cycle,{order,ends});
    return {order,ends};
  }

  at(tick:number):Play {
    if (tick<this.plan.epoch) {
      const previous=this.plan.prior.find(p=>p.start<=tick && tick<p.end);
      if (previous) return previous;
      throw Error("Outside retained history");
    }
    if (!this.period) throw Error("Station offline");
    const origin=Number(clock.bl_cycle(BigInt(tick),BigInt(this.plan.epoch),BigInt(this.period)));
    const {order,ends}=this.rotation(origin);
    scratch(ends.length).set(ends);
    const pos=Number(clock.bl_track(BigInt(tick-origin),ptr,ends.length));
    const i=order[pos],track=this.tracks[i],end=origin+Number(ends[pos]);
    return {track,i,start:end-track.duration,end};
  }

  before(cursor:number,count:number,retainAfter=Infinity) {
    const plays:Play[]=[];
    let remaining=count;
    while (cursor>this.plan.epoch && this.period && remaining>0) {
      const play=this.at(cursor-1);
      plays.push({...play,end:cursor});
      if (cursor<=retainAfter) remaining--;
      cursor=play.start;
    }
    for (const play of this.plan.prior) {
      if (remaining<=0) break;
      if (play.start<cursor) {
        plays.push({...play,end:Math.min(cursor,play.end)});
        if (play.end<=retainAfter) remaining--;
      }
    }
    return plays;
  }

  // An edit preserves finished plays and the entire current occurrence.
  change(spec:Spec,catalog:Catalog,cut:number,bad:string[]=[],reason="",storageDown=false) {
    return new Station(spec,catalog,{epoch:cut,prior:this.before(cut,spec.history+1,now()),
      bad,reason,storageDown,changed:Date.now(),revision:(this.plan.revision??1)+1});
  }

  info() {
    const {id,name,history}=this.spec;
    return {id,name,history,brp:this.catalog.brp,stream:`/${id}.mp3`,
      trackCount:this.catalog.tracks.length,health:this.health};
  }
  describe(tick:number,play=this.at(tick),withWaveform=true) {
    const {track,start,end,i}=play;
    const {key,art,opus,waveform,indexKey,size,frames,...metadata}=track;
    return {station:this.spec.id,start,end,tick,track:{...metadata,index:i,waveform:withWaveform?waveform:undefined,
      artwork:art || (start<this.plan.epoch && this.artwork(track.id))?
        `/api/stations/${this.spec.id}/art/${track.id}`:null}};
  }
  history(tick:number,count:number) {
    return this.before(this.period?this.at(tick).start:this.plan.epoch,count).map(p=>this.describe(p.end-1,p,false));
  }
  schedule(tick:number,play=this.at(tick)) {
    // Walk the actual broadcast boundaries, including shuffle cycles and
    // pending rotation changes. Both lists share the current play's clock.
    const upcoming=[];
    let cursor=play.end;
    for (let i=0;i<3;i++) {
      const next=this.at(cursor);
      upcoming.push(this.describe(next.start,next,false));
      cursor=next.end;
    }
    const recent=this.before(play.start,Math.min(3,this.spec.history)).map(p=>this.describe(p.end-1,p,false));
    return {...this.describe(tick,play),upcoming,recent};
  }
  artwork(id:string) {
    return this.catalog.tracks.find(t=>t.id===id)?.art ??
      (this.catalog.fallback?.id===id?this.catalog.fallback.art:undefined) ??
      this.plan.prior.find(p=>p.track.id===id)?.track.art;
  }
}
