// BRP/1 recorded profile. A new decoder receives up to eight warm-up
// packets. Each subsequent GET continues at the last complete packet.
const hz = 48000;
const local = () => Math.round(performance.now()*48);
// A healthy queue can sleep for three seconds. A lost grant, suspension
// or station edit must wake it immediately, even with no HTTP read pending.
function wait(ms,signal) {
  return new Promise(resolve=>{
    if (signal?.aborted) return resolve();
    const timer=setTimeout(done,ms);
    signal?.addEventListener("abort",done,{once:true});
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort",done);
      resolve();
    }
  });
}

export class Broadcast {
  static openContext() {
    return new AudioContext({sampleRate:hz, latencyHint:"interactive"});
  }

  constructor(core, listener, volume, status, station="after-hours",context=Broadcast.openContext()) {
    this.core = core;
    this.listener=listener;
    this.status = status;
    this.base = `/brp/1/${station}`;
    this.ctx = context;
    this.gain = this.ctx.createGain();
    this.gain.gain.value = volume;
    this.gain.connect(this.ctx.destination);
    this.sources=new Set();
    this.ctx.onstatechange=()=>{
      if (!this.closed && this.ctx.state!=="running") {
        this.failure(3);
        this.request?.abort();
        this.socket?.close();
      }
    };
    this.size=core.bl_radio_size()+16408;
    this.output=core.blood_alloc(this.size,16);
    if (!this.output) throw Error("Receiver allocation failed");
    this.scratch=this.output+core.bl_radio_size();
    this.effects=this.scratch+16384;
    core.bl_radio_open(this.output,listener);
  }

  // Synchronous scratch space for one message, session ID or read plan.
  message(text) {
    if (typeof text!=="string" || text.length>16384) return 0;
    const bytes=new Uint8Array(this.core.memory.buffer,this.scratch,16384);
    const {read,written}=new TextEncoder().encodeInto(text,bytes);
    return read===text.length?written:0;
  }

  discard() {
    for (const source of this.sources) source.stop();
    this.sources.clear();
  }

  stop() {
    if (this.closed) return;
    this.closed = true;
    this.backoff?.abort();
    this.discard();
    clearTimeout(this.timer);
    this.request?.abort();
    this.socket?.close();
    if (this.decoder?.state==="configured") this.decoder.close();
    this.decoder = null;
    this.ctx.close();
    this.core.blood_free(this.output,this.size);
  }

  now() { return this.closed?0:this.core.bl_radio_now(this.output,local()); }

  failure(source,code=0) {
    if (!this.closed && this.core.bl_radio_failure(this.output,source,code)) {
      this.discard();
      this.backoff?.abort();
    }
  }

  // Don't burn through the reconnect budget during a reported outage.
  // Online is only a wake-up hint: always recheck the grant and serial in
  // bl_radio_join, and keep a watchdog for missed/incorrect network events.
  async reconnect(delay) {
    const wake=this.backoff=new AbortController();
    window.addEventListener("online",()=>wake.abort(),{signal:wake.signal});
    await wait(navigator.onLine===false?30000:delay,wake.signal);
    wake.abort();
    this.backoff=null;
  }

  async run() {
    // Some browsers expose Web Audio but never start the output device.
    try {await Promise.race([this.ctx.resume(),wait(2500)]);}
    catch {this.failure(2);}
    if (this.closed) return;
    if (this.ctx.state!=="running") this.failure(2);
    while (!this.closed) {
      const timeout=this.core.bl_radio_join(this.output,this.listener);
      if (!timeout) return this.core.bl_radio_retry(this.output,this.listener,0);
      if (this.ctx.state!=="running") {await wait(100);continue;}
      this.request = new AbortController();
      try {
        await this.sync(timeout);
        while (!this.closed && !this.request.signal.aborted) {
          const delay=this.core.bl_radio_read(this.output,BigInt(local()),this.scratch,64);
          if (delay<0) throw Error("Grant expired");
          if (delay) { await wait(delay,this.request.signal); continue; }
          const bytes=new Uint8Array(this.core.memory.buffer,this.scratch,64);
          await this.read(new TextDecoder().decode(bytes.subarray(0,bytes.indexOf(0))));
          if (!this.closed) this.status("");
        }
      } catch (error) {
        if (error.name==="NotSupportedError" || error.name==="NotAllowedError") this.failure(2);
      } finally {
        clearTimeout(this.timer);
        this.socket?.close();
        this.request.abort();
      }
      if (this.closed) break;
      const delay=this.core.bl_radio_retry(this.output,this.listener,Math.random());
      if (delay<0) return delay;
      this.status("Reconnecting…");
      await this.reconnect(delay);
    }
  }

  async sync(timeout) {
    const request = this.request;
    const join=await fetch(this.base+"/join",{cache:"no-store",redirect:"error",headers:{"X-Bloodlet":"brp"},
      signal:AbortSignal.any([request.signal,AbortSignal.timeout(timeout)])});
    if (!join.ok) {
      this.failure(0,join.status);
      throw Error(`Join: ${join.status}`);
    }
    const {ticket}=await join.json();
    request.signal.throwIfAborted();
    const url = new URL(this.base+"/control",location.href);
    url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
    const ws = this.socket = new WebSocket(url,["brp1",`ticket.${ticket}`]);
    return new Promise((resolve,reject) => {
      const fail = () => { request.abort(); reject(Error("Lost clock")); };
      const probe = () => {
        if (request.signal.aborted || ws.readyState!==WebSocket.OPEN) return fail();
        clearTimeout(this.timer);
        const pending = local(),timeout=this.core.bl_radio_ping(this.output,BigInt(pending));
        if (!timeout) return fail();
        ws.send(String(pending));
        this.timer = setTimeout(fail,timeout);
      };
      this.timer = setTimeout(fail,this.core.bl_timeout(0,0));
      ws.onopen = probe;
      ws.onclose = e => {
        if (ws===this.socket) this.failure(1,e.code);
        fail();
      };
      ws.onmessage = ({data}) => {
        if (request.signal.aborted) return;
        const received = local();
        const delay=this.core.bl_radio_reply(this.output,this.scratch,16384,this.message(data),BigInt(received),this.effects,2);
        if (delay<0) return fail();
        if (!delay) return;
        const [n,discard]=new Uint32Array(this.core.memory.buffer,this.effects,2);
        if (discard) this.discard();
        if (n) this.session=new TextDecoder().decode(new Uint8Array(this.core.memory.buffer,this.scratch,n));
        clearTimeout(this.timer);
        this.timer = setTimeout(probe,delay);
        resolve();
      };
    });
  }

  // A dropped GET needn't cost a new ticket, socket and clock sync. Retry
  // once before headers, on the same live grant and within the original
  // deadline. Never replay a status, a reserved body or a decoder block.
  async music(query) {
    const signal=AbortSignal.any([this.request.signal,AbortSignal.timeout(this.core.bl_timeout(0,2))]);
    const get=()=>fetch(`${this.base}/music?${query}`, {
      headers:{"BRP-Session":this.session},redirect:"error",signal,cache:"no-store",
    });
    try { return await get(); }
    catch (error) {
      if (error.name!=="TypeError" || signal.aborted) throw error;
      await wait(this.core.bl_retry(0,1,0,Math.random()),signal);
      signal.throwIfAborted();
      if (this.socket.readyState!==WebSocket.OPEN) throw error;
      return get();
    }
  }

  async read(query) {
    const response = await this.music(query);
    if (this.closed) return;
    const length=this.core.bl_radio_header(this.output,response.status,Number(response.headers.get("Content-Length")));
    if (!length) throw Error("Invalid music response");
    this.request.signal.throwIfAborted();
    const raw = new Uint8Array(await response.arrayBuffer());
    this.request.signal.throwIfAborted();
    const n=this.message(response.headers.get("BRP-Cue"));
    const decode=this.core.bl_radio_block(this.output,this.scratch,n,raw.length,
      this.decoder?.state==="configured");
    if (!decode) throw Error("Invalid cue");
    // Copy scalars before any further calls can grow Wasm memory.
    const [count,,bytes,frames,channels,rate,duration]=new Uint32Array(this.core.memory.buffer,this.output,7);
    const first=new Float64Array(this.core.memory.buffer,this.output+32,1)[0];
    if (decode===2) {
      if (this.decoder?.state === "configured") this.decoder.close();
      const decoder = this.decoder = new AudioDecoder({
        output: frame => {
          try {
            if (this.closed || this.decoder!==decoder) return;
            const offset=this.core.bl_web_frame(this.output,frame.numberOfFrames,frame.numberOfChannels,frame.sampleRate);
            if (offset<0) throw Error("Wrong Opus format");
            for(let ch=0;ch<channels;ch++) frame.copyTo(this.block.getChannelData(ch).subarray(offset),
              {format:"f32-planar",planeIndex:ch});
            if (offset+frames===this.block.length) this.complete();
          } catch (error) { this.failed(error); } finally { frame.close(); }
        },
        error: error => {if (!this.closed && this.decoder===decoder) this.failed(error);},
      });
      decoder.configure({codec:"opus",sampleRate:rate,numberOfChannels:channels});
    }
    // Chromium resets Opus prediction on flush(). A transport block is
    // not an end of stream. Wait for one output per 20 ms packet instead.
    this.block = this.ctx.createBuffer(channels,count*frames,rate);
    const signal=this.request.signal;
    signal.throwIfAborted();
    const abort=()=>this.failed(Error("Decode interrupted"));
    const deadline=setTimeout(abort,this.core.bl_timeout(0,4));
    try {
      await new Promise((resolve,reject)=>{
        this.complete=resolve;
        this.failed=reject;
        signal.addEventListener("abort",abort,{once:true});
        for(let i=0;i<count;i++) this.decoder.decode(new EncodedAudioChunk({
          type:"key",timestamp:first+i*duration,duration,data:raw.subarray(i*bytes,(i+1)*bytes)
        }));
      });
    } catch (error) {
      if (this.decoder?.state==="configured") this.decoder.close();
      this.failure(3);
      throw error;
    } finally {
      clearTimeout(deadline);
      signal.removeEventListener("abort",abort);
    }
    if (this.closed || signal.aborted) return;
    const result=this.core.bl_radio_finish(this.output,local(),this.ctx.currentTime,this.ctx.outputLatency||0,this.effects,3);
    if (result<0) throw Error("Incomplete decode");
    if (result) {
      const source = this.ctx.createBufferSource();
      source.buffer = this.block;
      source.connect(this.gain);
      const [when,from,length]=new Float64Array(this.core.memory.buffer,this.effects,3);
      source.start(when,from,length);
      this.core.bl_radio_ready(this.output,this.listener);
      this.sources.add(source);
      source.onended=()=>this.sources.delete(source);
    }
  }
}
