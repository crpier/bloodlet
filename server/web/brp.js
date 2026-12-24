// BRP/1 recorded profile. A new decoder receives up to eight warm-up
// packets. Each subsequent GET continues at the last complete packet.
const hz = 48000;
const local = () => Math.round(performance.now()*48);
const wait = ms => new Promise(resolve => setTimeout(resolve,ms));

export class Broadcast {
  static openContext() {
    return new AudioContext({sampleRate:hz, latencyHint:"interactive"});
  }

  constructor(core, volume, status, station="after-hours",context=Broadcast.openContext()) {
    this.core = core;
    this.status = status;
    this.base = `/brp/1/${station}`;
    this.ctx = context;
    this.gain = this.ctx.createGain();
    this.gain.gain.value = volume;
    this.gain.connect(this.ctx.destination);
    this.sources=new Set();
    this.ctx.onstatechange=()=>{
      if (!this.closed && this.ctx.state!=="running") {
        this.discard();
        this.request?.abort();
        this.socket?.close();
      }
    };
    this.receiver=core.blood_alloc(core.bl_receiver_size(),16);
    core.bl_receiver_init(this.receiver);
  }

  // Read a fresh view each time: growing Wasm memory detaches old views.
  get plan() { return new Float64Array(this.core.memory.buffer,this.receiver,5); }

  discard() {
    for (const source of this.sources) source.stop();
    this.sources.clear();
    this.core.bl_discard(this.receiver);
  }

  stop() {
    if (this.closed) return;
    this.closed = true;
    this.discard();
    clearTimeout(this.timer);
    this.request?.abort();
    this.socket?.close();
    if (this.decoder?.state==="configured") this.decoder.close();
    this.decoder = null;
    this.ctx.close();
    this.core.blood_free(this.receiver,this.core.bl_receiver_size());
  }

  now() { return local()+this.offset; }

  failure(code,join=false) {
    const action=this.core.bl_failure(join,code);
    if (action===1) this.denied=true;
    if (action===2) this.fallback=true;
  }

  async run() {
    // Some browsers expose Web Audio but never start the output device.
    await Promise.race([this.ctx.resume(),wait(2500)]);
    if (this.ctx.state!=="running") throw Error("Audio unavailable");
    let attempts = 0;
    while (!this.closed) {
      if (this.ctx.state!=="running") {await wait(100);continue;}
      this.request = new AbortController();
      try {
        await this.sync();
        while (!this.closed && !this.request.signal.aborted) {
          const count=this.core.bl_request(this.receiver,BigInt(this.now()));
          if (count<0) throw Error("Grant expired");
          if (!count) { await wait(100); continue; }
          await this.read(this.plan[1],this.core.bl_warm(this.receiver),count);
          attempts = 0;
          if (!this.closed) this.status("");
        }
      } catch (error) {
        if (error.name==="NotSupportedError") this.fallback=true;
        if (this.fallback || this.denied || error.name==="NotAllowedError") throw error;
      } finally {
        clearTimeout(this.timer);
        this.socket?.close();
        this.request.abort();
      }
      if (this.closed) break;
      const delay=this.core.bl_retry(0,!!this.started,attempts++,Math.random());
      if (this.denied || delay<0) throw Error("Station unavailable");
      this.status("Reconnecting…");
      await wait(delay);
    }
  }

  async sync() {
    const request = this.request;
    const join=await fetch(this.base+"/join",{cache:"no-store",redirect:"error",headers:{"X-Bloodlet":"brp"},
      signal:AbortSignal.any([request.signal,AbortSignal.timeout(5000)])});
    if (!join.ok) {
      this.failure(join.status,true);
      throw Error(`Join: ${join.status}`);
    }
    const {ticket}=await join.json();
    request.signal.throwIfAborted();
    const url = new URL(this.base+"/control",location.href);
    url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
    const ws = this.socket = new WebSocket(url,["brp1",`ticket.${ticket}`]);
    this.core.bl_sync(this.receiver);
    let pending;
    return new Promise((resolve,reject) => {
      const fail = () => { request.abort(); reject(Error("Lost clock")); };
      const probe = () => {
        if (request.signal.aborted || ws.readyState!==WebSocket.OPEN) return fail();
        clearTimeout(this.timer);
        pending = local();
        ws.send(String(pending));
        this.timer = setTimeout(fail,1250);
      };
      this.timer = setTimeout(fail,3000);
      ws.onopen = probe;
      ws.onclose = e => {
        if (!this.closed && ws===this.socket) {
          this.failure(e.code);
          if (this.denied || e.code===4002) this.discard();
        }
        fail();
      };
      ws.onmessage = ({data}) => {
        if (request.signal.aborted) return;
        const received = local();
        const s = JSON.parse(data);
        if (![s.rev,s.received,s.sent,s.until].every(n=>Number.isSafeInteger(n) && n>0) ||
            !s.session || s.cut !== null || s.type !== "state") return fail();
        if (s.echo !== String(pending)) return;
        const delay=this.core.bl_probe(this.receiver,pending,s.received,s.sent,received,BigInt(s.rev),BigInt(s.until));
        if (!delay) return fail();
        this.offset=this.plan[0];
        if (this.rev!==s.rev) this.discard();
        this.rev=s.rev;
        this.session=s.session;
        pending = null;
        clearTimeout(this.timer);
        this.timer = setTimeout(probe,delay);
        resolve();
      };
    });
  }

  async read(at,warm,countRequested) {
    const query = new URLSearchParams({at, rev:this.rev, count:countRequested, warm});
    const response = await fetch(`${this.base}/music?${query}`, {
      headers:{"BRP-Session":this.session},redirect:"error",
      signal:AbortSignal.any([this.request.signal,AbortSignal.timeout(3000)]), cache:"no-store",
    });
    if (!response.ok) {
      this.failure(response.status);
      throw Error(`Music: ${response.status}`);
    }
    const cue = JSON.parse(response.headers.get("BRP-Cue"));
    const {rev,start,skip,first,count,bytes,samples} = cue;
    this.request.signal.throwIfAborted();
    const fields=[rev,start,samples,skip,first,count,bytes,Number(response.headers.get("Content-Length"))];
    const decode=fields.every(n=>Number.isSafeInteger(n) && n>=0) &&
      this.core.bl_cue(this.receiver,...fields.map(BigInt));
    if (!decode) throw Error("Invalid cue");
    const raw = new Uint8Array(await response.arrayBuffer());
    if (raw.length !== count*bytes) throw Error("Truncated music");
    this.request.signal.throwIfAborted();
    if (decode===2 || this.decoder?.state !== "configured") {
      if (this.decoder?.state === "configured") this.decoder.close();
      this.decoder = new AudioDecoder({
        output: frame => {
          try {
            if (frame.numberOfFrames !== 960 || frame.numberOfChannels !== 2) throw Error("Wrong Opus format");
            // WebCodecs timestamps are microseconds. The Opus decoder
            // returns frames in order, even if it normalizes timestamps.
            for(let ch=0;ch<2;ch++) frame.copyTo(this.block.getChannelData(ch).subarray(this.frames*960),
              {format:"f32-planar",planeIndex:ch});
            this.frames++;
            if (this.frames===this.expected) this.complete();
          } catch (error) { this.failed(error); } finally { frame.close(); }
        },
        error: error => this.failed(error),
      });
      this.decoder.configure({codec:"opus",sampleRate:hz,numberOfChannels:2});
    }
    // Chromium resets Opus prediction on flush(). A transport block is
    // not an end of stream. Wait for one output per 20 ms packet instead.
    this.frames = 0;
    this.expected = count;
    this.block = this.ctx.createBuffer(2,count*960,hz);
    const signal=this.request.signal;
    signal.throwIfAborted();
    const abort=()=>this.failed(Error("Decode interrupted"));
    const deadline=setTimeout(abort,1500);
    try {
      await new Promise((resolve,reject)=>{
        this.complete=resolve;
        this.failed=reject;
        signal.addEventListener("abort",abort,{once:true});
        for(let i=0;i<count;i++) this.decoder.decode(new EncodedAudioChunk({
          type:"key",timestamp:(first+i)*20000,duration:20000,data:raw.subarray(i*bytes,(i+1)*bytes)
        }));
      });
    } catch (error) {
      if (this.decoder?.state==="configured") this.decoder.close();
      if (!this.closed) this.discard();
      throw error;
    } finally {
      clearTimeout(deadline);
      signal.removeEventListener("abort",abort);
    }
    if (this.closed || signal.aborted) return;
    if (this.core.bl_schedule(this.receiver,this.now(),this.ctx.currentTime,this.ctx.outputLatency||0)) {
      const source = this.ctx.createBufferSource();
      source.buffer = this.block;
      source.connect(this.gain);
      const [,,when,from,length]=this.plan;
      source.start(when,from,length);
      this.started=true;
      this.sources.add(source);
      source.onended=()=>this.sources.delete(source);
    }
  }
}
