import {now, clock, type Station,type Play} from "./station";
import {matches} from "./storage";
import type {Settings} from "./access";

const delay=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
type Connection={
  current:()=>Station;
  failed:(play:Play,at:number,storageDown:boolean)=>Promise<void>;
  release:()=>void;
  sent:(bytes:number)=>void;
  commit:(through:number)=>void;
  backup:(key:string,offset:number,length:number)=>Uint8Array;
  signal:AbortSignal;
};
class StorageUnavailable extends Error {}
const storageError=():never=>{throw new StorageUnavailable();};

class Titles {
  private remaining=16384;
  private last="";
  insert(block:Uint8Array,play:Play) {
    if (block.length<this.remaining) { this.remaining-=block.length; return block; }
    const {artist,title}=play.track;
    const text=[artist,title].filter(Boolean).join(" — ").replace(/[';\x00-\x1f]/g," ");
    const data=new TextEncoder().encode(text===this.last?"":`StreamTitle='${text}';`);
    this.last=text;
    const count=Math.ceil(data.length/16),out=new Uint8Array(block.length+1+count*16);
    out.set(block.subarray(0,this.remaining));
    out[this.remaining]=count;
    out.set(data,this.remaining+1);
    out.set(block.subarray(this.remaining),this.remaining+1+count*16);
    this.remaining+=16384-block.length;
    return out;
  }
}

// Each stream owns at most one range reader. Pull at most eight frames,
// pacing by sample count even when the frame lengths vary.
export function mp3(bucket:R2Bucket,settings:Settings,connection:Connection,icy:boolean) {
  const {signal,current}=connection;
  const titles=icy?new Titles():undefined;
  let play:Play, frame=0, offsets:Uint32Array|undefined, base=0;
  let reader:ReadableStreamDefaultReader<Uint8Array>|undefined;
  let remainder:Uint8Array=new Uint8Array();
  let stopped=false, timeout:ReturnType<typeof setTimeout>;
  let controller:ReadableStreamDefaultController<Uint8Array>;
  function seek(tick:number,joining=false) {
    play=current().at(tick);
    connection.commit(play.end);
    const initial=Number(clock.bl_mp3_frame(BigInt(tick-play.start),BigInt(play.track.rate)));
    frame=Math.max(0,initial-(joining?4:0));
    offsets=undefined;
  }
  function reset() {
    reader?.cancel().catch(()=>{});
    reader=undefined;
    remainder=new Uint8Array();
  }
  function release() {
    if (stopped) return;
    stopped=true;
    clearTimeout(timeout);
    reset();
    connection.release();
  }
  function close() {
    if (stopped) return;
    release();
    controller.close();
  }
  const arm=()=>{clearTimeout(timeout);timeout=setTimeout(close,settings.stall*1000);};
  async function read() {
    const t=play.track;
    const next=Math.min(frame+8,t.frames);
    if (current().catalog.fallback?.key===t.key && (current().health==="fallback" || play.start<current().plan.epoch)) {
      const index=new Uint32Array(connection.backup(t.indexKey,frame*4,(next-frame+1)*4).buffer as ArrayBuffer);
      return {next,block:connection.backup(t.key,index[0],index[next-frame]-index[0])};
    }
    if (!offsets || next-base>=offsets.length) {
      base=frame;
      // Cap the index window at 64 KiB, including its end sentinel.
      const length=Math.min(t.frames+1-base,16384)*4;
      const index=await bucket.get(t.indexKey,{range:{offset:base*4,length}}).catch(storageError);
      if (!index || !matches(index,t.indexKey,(t.frames+1)*4)) {
        await index?.body.cancel();
        throw Error("Invalid frame index");
      }
      offsets=new Uint32Array(await index.arrayBuffer());
      if (offsets.byteLength!==length || (t.frames-base<offsets.length && offsets[t.frames-base]!==t.size))
        throw Error("Incorrect index length");
    }
    if (stopped) return;
    if (!reader) {
      const offset=offsets[frame-base];
      const object=await bucket.get(t.key,{range:{offset,length:t.size-offset}}).catch(storageError);
      if (!object || !matches(object,t.key,t.size) || stopped) {
        await object?.body.cancel();
        throw Error("Invalid audio");
      }
      reader=object.body.getReader();
    }
    const block=new Uint8Array(offsets[next-base]-offsets[frame-base]);
    let filled=0;
    while (filled<block.length) {
      if (!remainder.length) {
        const chunk=await reader.read();
        if (stopped) return;
        if (chunk.done) throw Error("Short audio read");
        remainder=chunk.value;
      }
      const used=Math.min(remainder.length,block.length-filled);
      block.set(remainder.subarray(0,used),filled);
      remainder=remainder.subarray(used);
      filled+=used;
    }
    return {next,block};
  }
  return new ReadableStream<Uint8Array>({
    start(c) {
      controller=c;
      seek(now(),true);
      signal.addEventListener("abort",close,{once:true});
      arm();
    },
    async pull() {
      try {
        if (frame===play.track.frames) {
          reset();
          seek(play.end);
        }
        const due=play.start+Number(clock.bl_ticks(BigInt(frame*1152),BigInt(play.track.rate)));
        const ahead=due-now();
        if (ahead < -settings.lag*48000) return close();
        if (ahead>settings.burst*48000) await delay((ahead-settings.burst*48000)/48);
        if (stopped) return;
        arm();
        const station=current();
        if (play.start<station.plan.epoch && due>=station.plan.epoch) {
          reset();
          seek(Math.max(due,now()));
          return;
        }
        const result=await read().catch(async ()=>{
          reset();
          await delay(80);
          if (stopped) return;
          return read().catch(async error=>{
            if (stopped) return;
            reset();
            await connection.failed(play,Math.max(play.start,due),error instanceof StorageUnavailable);
            if (!stopped) seek(Math.max(due,now()));
          });
        });
        if (!result || stopped) return;
        const block=titles?titles.insert(result.block,play):result.block;
        controller.enqueue(block);
        frame=result.next;
        connection.sent(block.length);
      } catch { close(); }
    },
    cancel:release,
  });
}

export function events(current:()=>Station,signal:AbortSignal,release:()=>void) {
  let stopped=false,timer:ReturnType<typeof setTimeout>,wake:(()=>void)|undefined;
  let previous="",last=0;
  function cancel() {
    stopped=true;
    clearTimeout(timer);
    wake?.();
    release();
  }
  return new ReadableStream({
    start(c) { signal.addEventListener("abort",()=>{if (!stopped) {cancel(); c.close();}},{once:true}); },
    async pull(controller) {
      while (!stopped) {
        const station=current(),tick=now();
        if (!station.period) {cancel();controller.close();return;}
        const play=station.at(tick),key=`${station.spec.key}:${station.plan.changed}:${play.start}:${play.track.id}`;
        if (key!==previous || tick-last>=15*48000) {
          const message=key!==previous?`data: ${JSON.stringify(station.schedule(tick,play))}\n\n`:": heartbeat\n\n";
          previous=key;last=tick;
          controller.enqueue(new TextEncoder().encode(message));
          return;
        }
        await new Promise<void>(resolve=>{
          wake=resolve;timer=setTimeout(resolve,Math.min(1000,Math.ceil((play.end-tick)/48)));
        });
      }
    },
    cancel,
  });
}
