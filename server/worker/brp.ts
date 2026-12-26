import {now, Station, clock, project} from "./station";
import {matches} from "./storage";

// Browsers cannot set Authorization on a WebSocket. A same-origin GET
// issues a one-use upgrade ticket, carried outside the URL.
export function ticket(request:Request) {
  if (request.headers.get("Upgrade")?.toLowerCase()!=="websocket") return;
  return /^brp1,\s*ticket\.([0-9a-f-]{36})$/.exec(request.headers.get("Sec-WebSocket-Protocol")??"")?.[1];
}

export function control(request:Request,id:string,rev:number,signal:AbortSignal,release:(code:number)=>void) {
  const [client, socket] = Object.values(new WebSocketPair());
  socket.accept();
  let closed=false,timer:ReturnType<typeof setTimeout>;
  function finish(code:number) {
    if (closed) return;
    closed=true;
    clearTimeout(timer);
    release(code);
    if (socket.readyState===WebSocket.OPEN) socket.close(code);
  }
  socket.addEventListener("close",()=>finish(1000));
  socket.addEventListener("error",()=>finish(4000));
  signal.addEventListener("abort",()=>finish(signal.reason==="rotation"?4002:4003),{once:true});
  function state(echo: string | null, received = now()) {
    if (closed) return;
    clearTimeout(timer);
    timer=setTimeout(()=>finish(4000),35000);
    try {
      socket.send(project({echo,received,sent:now(),rev,session:id},512,clock.bl_reply));
    } catch {finish(4001);}
  }
  state(null);
  socket.addEventListener("message", ({data}) => {
    if (typeof data !== "string" || data.length>16) finish(4001);
    else state(data);
  });
  return new Response(null, {status:101, webSocket:client,
    headers:ticket(request)?{"Sec-WebSocket-Protocol":"brp1"}:{}});
}

export async function music(station: Station, bucket: R2Bucket, params: URLSearchParams,
    signal:AbortSignal,delivered:(bytes:number,through:number)=>void) {
  const error = (status: number) => new Response(null, {status, headers:{"Cache-Control":"no-store"}});
  const {status:code,key,offset,length,size,through,header}=station.music(params);
  if (code!==200) return error(code);
  const source=await bucket.get(key,{range:{offset,length}}).catch(()=>null);
  const verified=matches(source,key,size);
  let body:ArrayBuffer|null=null;
  if (source && verified && !signal.aborted) body=await source.arrayBuffer().catch(()=>null);
  else await source?.body.cancel().catch(()=>{});
  const status=clock.bl_brp_result(+signal.aborted,+(signal.reason==="rotation"),+verified,length,body?.byteLength??0);
  if (status!==200) return error(status);
  delivered(length,through);
  return new Response(body, {headers:{
    "Cache-Control":"private, no-store, no-transform",
    "Content-Type":"application/octet-stream", "Content-Length":String(length),
    "BRP-Cue":header,
  }});
}
