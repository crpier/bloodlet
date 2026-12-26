import {now,clock,continuousStep,insertTitle,type Station,type Play} from "./station";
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

// Matches the commands in pump.blood. Each call consumes a completion
// synchronously; only the stream's private state survives an await.
const enum Command { Close, Seek, Wait, Index, LocalIndex, Audio, LocalAudio, Retry, Quarantine, Outage, Push, Title }

// Each stream owns at most one range reader. Pull at most eight frames,
// pacing by sample count even when the frame lengths vary.
export function mp3(bucket:R2Bucket,settings:Settings,connection:Connection,icy:boolean) {
  const {signal,current}=connection;
  const bytes=clock.bl_continuous_size(),p=clock.blood_alloc(bytes,16);
  if (!p) throw Error("Stream allocation failed");
  clock.bl_continuous_open(p,settings.lag,settings.burst,+icy);
  let play:Play;
  let reader:ReadableStreamDefaultReader<Uint8Array>|undefined;
  let remainder:Uint8Array=new Uint8Array();
  let stopped=false, timeout:ReturnType<typeof setTimeout>;
  let controller:ReadableStreamDefaultController<Uint8Array>;
  function seek(tick:number,joining=false) {
    play=current().at(tick);
    connection.commit(play.end);
    const {start,end,track:t}=play;
    if (!clock.bl_continuous_track(p,BigInt(tick),+joining,BigInt(start),BigInt(end),BigInt(t.frames),
        BigInt(t.rate),BigInt(t.size))) throw Error("Invalid track");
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
    clock.blood_free(p,bytes);
    connection.release();
  }
  function close() {
    if (stopped) return;
    release();
    controller.close();
  }
  const arm=()=>{clearTimeout(timeout);timeout=setTimeout(close,settings.stall*1000);};
  async function read(key:string,offset:number,length:number,size:number,index:boolean) {
    let object;
    if (index || !reader) {
      object=await bucket.get(key,{range:{offset,length:index?length:size-offset}}).catch(storageError);
      if (!object || !matches(object,key,size) || stopped) {
        await object?.body.cancel();
        throw Error("Invalid range");
      }
      if (index) return new Uint8Array(await object.arrayBuffer().catch(storageError));
      reader=object.body.getReader();
    }
    const block=new Uint8Array(length);
    let filled=0;
    while (filled<block.length) {
      if (!remainder.length) {
        const chunk=await reader.read().catch(storageError);
        if (stopped) return;
        if (chunk.done) throw Error("Short audio read");
        remainder=chunk.value;
      }
      const used=Math.min(remainder.length,block.length-filled);
      block.set(remainder.subarray(0,used),filled);
      remainder=remainder.subarray(used);
      filled+=used;
    }
    return block;
  }
  return new ReadableStream<Uint8Array>({
    start(c) {
      controller=c;
      try { seek(now(),true); } catch (error) { release(); throw error; }
      signal.addEventListener("abort",close,{once:true});
      arm();
    },
    async pull() {
      try {
        let station=current(),block:Uint8Array|undefined;
        const step=(event:number,arg=0,page?:Uint8Array,extra=0):Command=>
          continuousStep(p,event,arg,extra|(station===current()?4:0),page);
        let command=step(0);
        while (!stopped) {
          const [offset,length,size,due]=Array.from(new BigUint64Array(clock.memory.buffer,p,4),Number);
          const t=play.track;
          switch (command) {
            case Command.Seek:
              reset();
              seek(offset);
              command=step(0);
              break;
            case Command.Wait:
            case Command.Retry: {
              const retry=command===Command.Retry;
              if (retry) reset();
              if (offset) await delay(retry?offset:offset/48);
              if (stopped) return;
              if (!retry) {arm();station=current();}
              const flags=Number(station.catalog.fallback?.key===t.key)|(station.health==="fallback"?2:0);
              command=step(retry?5:1,station.plan.epoch,undefined,flags);
              break;
            }
            case Command.Index: case Command.LocalIndex:
            case Command.Audio: case Command.LocalAudio: {
              const index=command===Command.Index || command===Command.LocalIndex;
              const key=index?t.indexKey:t.key;
              try {
                block=command===Command.LocalAudio || command===Command.LocalIndex?
                  connection.backup(key,offset,length):await read(key,offset,length,size,index);
              } catch (error) {
                if (stopped) return;
                command=step(4,0,undefined,error instanceof StorageUnavailable?8:0);
                break;
              }
              if (stopped || !block) return;
              command=index?step(2,0,block):step(3,block.length);
              break;
            }
            case Command.Quarantine: case Command.Outage:
              reset();
              await connection.failed(play,due,command===Command.Outage);
              if (stopped) return;
              command=step(6);
              break;
            case Command.Title: case Command.Push: {
              const output=command===Command.Title?insertTitle(p,block!,t):block!;
              controller.enqueue(output);
              connection.sent(output.length);
              return;
            }
            default: return close();
          }
        }
      } catch { close(); }
    },
    cancel:release,
  });
}

export function events(current:()=>Station,signal:AbortSignal,release:()=>void) {
  let stopped=false,timer:ReturnType<typeof setTimeout>,wake:(()=>void)|undefined;
  let cursor={};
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
        const next=current().event(cursor);
        if (!next) {cancel();controller.close();return;}
        const {wait,data,...position}=next;
        if (!wait) {
          cursor=position;
          controller.enqueue(new TextEncoder().encode(data));
          return;
        }
        await new Promise<void>(resolve=>{
          wake=resolve;timer=setTimeout(resolve,wait);
        });
      }
    },
    cancel,
  });
}
