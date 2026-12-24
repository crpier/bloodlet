import {now, Station, clock} from "./station";
import {matches} from "./storage";

// Browsers cannot set Authorization on a WebSocket. A same-origin GET
// issues a one-use upgrade ticket, carried outside the URL.
export function ticket(request:Request) {
  if (request.headers.get("Upgrade")?.toLowerCase()!=="websocket") return;
  return /^brp1,\s*ticket\.([0-9a-f-]{36})$/.exec(request.headers.get("Sec-WebSocket-Protocol")??"")?.[1];
}

export function control(request:Request,id:string,rev:number,signal:AbortSignal,release:()=>void) {
  const [client, socket] = Object.values(new WebSocketPair());
  socket.accept();
  let closed=false,timer:ReturnType<typeof setTimeout>;
  function finish(code:number) {
    if (closed) return;
    closed=true;
    clearTimeout(timer);
    release();
    if (socket.readyState===WebSocket.OPEN) socket.close(code);
  }
  socket.addEventListener("close",()=>finish(1000));
  socket.addEventListener("error",()=>finish(4000));
  signal.addEventListener("abort",()=>finish(signal.reason==="rotation"?4002:4003),{once:true});
  function state(echo: string | null, received = now()) {
    if (closed) return;
    clearTimeout(timer);
    timer=setTimeout(()=>finish(4000),35000);
    const sent = now();
    socket.send(JSON.stringify({type:"state", echo, received, sent, rev, session:id,
      until:sent+60*48000, cut:null, back:null, title:null}));
  }
  state(null);
  socket.addEventListener("message", ({data}) => {
    if (typeof data !== "string" || !/^\d{1,16}$/.test(data)) finish(4001);
    else state(data);
  });
  return new Response(null, {status:101, webSocket:client,
    headers:ticket(request)?{"Sec-WebSocket-Protocol":"brp1"}:{}});
}

export async function music(station: Station, bucket: R2Bucket, params: URLSearchParams,
    signal:AbortSignal,delivered:(bytes:number,through:number)=>void) {
  const error = (status: number) => new Response(null, {status, headers:{"Cache-Control":"no-store"}});
  const keys = ["at", "rev", "count", "warm"];
  if (params.size !== 4 || keys.some(k => !/^\d{1,15}$/.test(params.get(k) ?? ""))) return error(400);
  const [at, rev, count, warm] = keys.map(k => Number(params.get(k)));
  if (warm > 1 || count < (warm ? 9 : 1) || count > 150) return error(400);
  if (rev !== (station.plan.revision??1)) return error(409);
  const tick = now();
  if (at < tick-96000 || at > tick+6*48000) return error(416);
  if (at<station.plan.epoch && !station.plan.prior.some(p=>p.start<=at && at<p.end)) return error(416);
  const {track, start,end} = station.at(at);
  if (!track.opus) return error(502);
  const skip = 312, bytes = 400;
  const first = Number(clock.bl_opus_first(BigInt(at-start), BigInt(skip), BigInt(warm)));
  const total = Math.ceil((track.duration+skip)/960);
  const length = Math.min(count,Math.ceil((end-start+skip)/960)-first)*bytes;
  const source = await bucket.get(track.opus, {range:{offset:first*bytes, length}}).catch(()=>null);
  const interrupted=()=>error(signal.reason==="rotation"?409:403);
  if (!source || !matches(source,track.opus,total*bytes) || signal.aborted) {
    await source?.body.cancel();
    return signal.aborted?interrupted():error(502);
  }
  // At most 60 kB. Recheck admission after R2 I/O, before handing out bytes.
  const body=await source.arrayBuffer().catch(()=>null);
  if (signal.aborted) return interrupted();
  if (!body || body.byteLength!==length) return error(502);
  delivered(length,Math.min(end,start-skip+(first+length/bytes)*960));
  const title = [track.artist,track.title].filter(Boolean).join(" — ");
  const cue = {rev, id:track.id, start, samples:end-start, skip, first, count:length/bytes, bytes, title};
  return new Response(body, {headers:{
    "Cache-Control":"private, no-store, no-transform",
    "Content-Type":"application/octet-stream", "Content-Length":String(length),
    "BRP-Cue":JSON.stringify(cue).replace(/[^\x20-\x7e]/g, c =>
      "\\u"+c.charCodeAt(0).toString(16).padStart(4,"0")),
  }});
}
