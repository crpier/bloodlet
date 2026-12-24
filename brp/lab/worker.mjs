// BRP/1, one station. Only the small control and live paths pass through
// the station object. Each music response streams straight from an R2 range.
import wasm from "./clock.wasm";

const clock = new WebAssembly.Instance(wasm).exports;
clock.__wasm_call_ctors?.();
const now = () => Date.now() * 48;
const error = status => new Response(null, {status, headers: {"Cache-Control": "no-store"}});
const prefix = "/brp/1/";
const armed = 750 * 48;
const packetBytes = 400;

export class Station {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.listeners = new Set();
    this.joined = new Set();
    this.recent = [];
    this.source = null;
    this.epoch = now() - 48000 * 3600;
    this.until = now() + env.INITIAL_MS * 48;
    this.rev = 1;
    this.cut = null;
    this.back = null;
  }

  state(echo = null, received = now(), grant = true) {
    const sent = now();
    if (this.back !== null && sent >= this.back) {
      this.rev += 2;
      this.cut = this.back = null;
      this.recent.length = 0;
    }
    if (grant && (this.cut === null || this.back !== null))
      this.until = Math.max(this.until, sent + this.env.HORIZON_MS * 48);
    return {type: "state", echo, received, sent, rev: this.rev, until: this.until,
      cut: this.cut, back: this.back, title: this.cut === null ? null : "Live session"};
  }

  remove(ws) {
    this.listeners.delete(ws);
    this.joined.delete(ws);
  }

  broadcast(data, recipients = this.listeners) {
    for (const ws of recipients) {
      try { ws.send(data); } catch { this.remove(ws); }
    }
  }

  finish(ws) {
    if (this.source !== ws) return;
    this.source = null;
    clearTimeout(this.timer);
    // End even if the source disappears before its first packet.
    this.back = Math.max(this.cut, this.next, now());
    this.until = this.back + armed;
    this.broadcast(JSON.stringify(this.state()));
  }

  async fetch(request) {
    const route = new URL(request.url).pathname;
    if (route === "/plan")
      return Response.json({...this.state(null, now(), false), epoch: this.epoch});
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return error(426);
    const [client, ws] = Object.values(new WebSocketPair());
    if (route === prefix + "cast") {
      if (this.state(null, now(), false).cut !== null) return error(409);
      this.source = ws;
      ws.accept();
      ws.binaryType = "arraybuffer";
      // The first audible sample is the cut. The encoder needs 312 samples
      // of pre-skip. Normal capture starts 400 ms before presentation.
      this.until = this.cut = Number(clock.brp_cut(BigInt(now()), BigInt(this.until)));
      this.next = this.cut - 312;
      const notice = JSON.stringify(this.state());
      this.broadcast(notice);
      ws.send(notice);
      const timeout = () => { this.finish(ws); ws.close(4000, "source timeout"); };
      this.timer = setTimeout(timeout, (this.cut - now()) / 48 + 1500);
      ws.addEventListener("message", ({data}) => {
        if (ws !== this.source) return;
        const head = data instanceof ArrayBuffer && data.byteLength === 12+packetBytes
          ? new DataView(data) : null;
        if (!head || head.getUint32(0) !== this.rev + 1 ||
            head.getBigUint64(4) !== BigInt(this.next) ||
            this.next > now() + 48000 || this.next < now() - 48000) {
          this.finish(ws);
          ws.close(4001, "invalid live packet");
          return;
        }
        clearTimeout(this.timer);
        this.timer = setTimeout(timeout, 1500);
        this.next += 960;
        if (this.recent.length === 32) this.recent.shift();
        this.recent.push(data);
        if (this.next > now()) this.broadcast(data, this.joined);
      });
      for (const event of ["close", "error"])
        ws.addEventListener(event, () => this.finish(ws));
    } else {
      ws.accept();
      this.listeners.add(ws);
      ws.send(JSON.stringify(this.state()));
      for (const event of ["close", "error"])
        ws.addEventListener(event, () => this.remove(ws));
      ws.addEventListener("message", ({data}) => {
        const received = now();
        if (typeof data !== "string" || !/^[0-9]{1,16}$/.test(data)) {
          ws.close(4001, "invalid clock probe");
          return;
        }
        const state = this.state(data, received);
        ws.send(JSON.stringify(state));
        // No await between the initial burst and subscription to new audio.
        if (!this.joined.has(ws)) {
          if (state.cut !== null && this.recent.length && this.env.REPLAY !== false) {
            const count = Number(clock.brp_replay(BigInt(state.sent), BigInt(this.next),
                                                   BigInt(this.recent.length)));
            for (let i = this.recent.length - count; i < this.recent.length; i++)
              ws.send(this.recent[i]);
          }
          this.joined.add(ws);
        }
      });
    }
    return new Response(null, {status: 101, webSocket: client});
  }
}

async function music(params, env, station) {
  const keys = ["at", "rev", "count", "warm"];
  if (params.size !== 4 || keys.some(k => !/^\d{1,15}$/.test(params.get(k)))) return error(400);
  const [at, rev, count, warm] = keys.map(k => Number(params.get(k)));
  if (count < (warm ? 9 : 1) || count > 3000 || warm > 1) return error(400);
  const plan = await (await station.fetch("https://station/plan")).json();
  if (at < plan.sent - 2*48000 || at > plan.sent + 60*48000) return error(416);
  const after = plan.back !== null && at >= plan.back;
  if (rev !== plan.rev + (after ? 2 : 0) ||
      (!after && plan.cut !== null && at >= plan.cut)) return error(409);
  const tracks = JSON.parse(env.CATALOG);
  const period = tracks.reduce((n, track) => n + track.samples, 0);
  let start = Number(clock.brp_cycle(BigInt(at), BigInt(plan.epoch), BigInt(period)));
  for (const track of tracks) {
    const {samples, skip, id, title, bytes} = track;
    if (![320, 400, 480].includes(bytes)) return error(502);
    if (at >= start + samples) { start += samples; continue; }
    const first = Number(clock.brp_first(BigInt(at-start), BigInt(skip), BigInt(warm)));
    const stop = !after && plan.cut !== null ? Math.min(start+samples, plan.cut) : start+samples;
    const end = Math.min(first + count, Number(clock.brp_limit(BigInt(stop-start), BigInt(skip))));
    if (end <= first) return error(416);
    const length = (end - first)*bytes;
    const obj = await env.AUDIO.get(id, {range: {offset: first*bytes, length}});
    if (!obj || obj.size !== Number(clock.brp_limit(BigInt(samples), BigInt(skip)))*bytes)
      return error(502);
    const cue = {rev, id, start, samples, skip, first, count: end-first, bytes, title};
    return new Response(obj.body, {headers: {
      "Cache-Control": "private, no-store, no-transform",
      "Content-Type": "application/octet-stream",
      "Content-Length": String(length),
      "BRP-Cue": JSON.stringify(cue).replace(/[^\x20-\x7e]/g,
        c => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"))
    }});
  }
  return error(500);
}

export default {
  async fetch(request, env) {
    const {pathname, searchParams} = new URL(request.url);
    const role = pathname === prefix+"cast" ? env.SOURCE : env.LISTENER;
    if (!role || request.headers.get("Authorization") !== `Bearer ${role}`) return error(401);
    if (request.method !== "GET") return error(405);
    const station = env.STATION.get(env.STATION.idFromName("lab"));
    if (pathname === prefix+"music") return music(searchParams, env, station);
    if ([prefix+"control", prefix+"cast"].includes(pathname)) return station.fetch(request);
    return error(404);
  }
};
