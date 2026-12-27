// Run with Node 22+ against a built local Bloodlet checkout. Digital silence
// only. The optional control commands read stdin; no admin endpoint is added.
import {execFileSync} from "node:child_process";
import {mkdtemp, rm} from "node:fs/promises";
import {createServer,connect} from "node:net";
import {randomBytes} from "node:crypto";
import {resolve} from "node:path";
import {createInterface} from "node:readline";
import {pathToFileURL} from "node:url";

process.chdir(process.env.BLOODLET_SOURCE || resolve(import.meta.dirname,"../../server"));
const {start}=await import(pathToFileURL(resolve("tools/local.mjs")));
const dir=await mkdtemp(".local/android-");
const files=["First Light","Drift","Blue Hour","Afterglow"].map((title,i)=>{
  const file=`${dir}/${i}.mp3`;
  execFileSync("ffmpeg",["-nostdin","-loglevel","error","-f","lavfi","-i","anullsrc=r=44100:cl=stereo",
    "-t","12","-metadata",`title=${title}`,"-metadata","artist=Signal Check",
    "-metadata",`album=Volume ${i+1}`,"-c:a","libmp3lame",file]);
  return file;
});
const guest=process.argv.includes("--guest");
// Serve distinct test pictures through the authenticated artwork endpoint.
// Leave some rows without a picture to exercise the vinyl fallback too.
const colors=["ff7246","42d7cc","d991ff","f6c55e","568bfb","f77aa9"];
const covers=colors.map((color,i)=>{
  const file=`${dir}/test-${i}.png`;
  execFileSync("ffmpeg",["-nostdin","-loglevel","error","-f","lavfi","-i",
    `gradients=s=384x384:seed=${i}:t=${1+i%4}:n=4:c0=fff4cd:c1=${color}:c2=1b1638:c3=${color}`,
    "-frames:v","1",file]);
  return file;
});
const names=["North","South","East","West","Harbor","Solstice","Coast","Arcade","Dusk","Dawn","Summit",
  "Lighthouse","Nightfall","Bay","Horizon","Valley","Legacy"];
if (process.argv.includes("--pair")) names.length=2;
const stations=names.map((name,i)=>({
  id:name.toLowerCase(),name,files,epoch_ms:1767225600000+i*12000,
  brp:name!=="Legacy",access:guest?"public":"restricted",artwork:i===6?undefined:covers[i%covers.length]
}));
const config={stations,users:[{name:"listener",secret:"PASS",limit:1},{name:"admin",secret:"ADMIN"}],
  roles:[{name:"listen",permissions:["listen"]},{name:"ops",permissions:["monitor","manage","disconnect"]}],
  grants:[{user:"listener",role:"listen",server:true},{user:"admin",role:"ops",server:true}]};
const admin=randomBytes(16).toString("hex");
const pass=randomBytes(5).toString("hex");
const port=process.argv.includes("--ephemeral")?0:19071;
const brpDiagnostics=process.argv.includes("--diagnostics");
const jitter=process.argv.includes("--jitter");
const server=await start({brpDiagnostics,port:jitter?0:port,config,privateOnly:!guest,secrets:{PASS:pass,ADMIN:admin}});
const headers={Authorization:"Basic "+Buffer.from(`admin:${admin}`).toString("base64"),"X-Bloodlet":"admin"};
// One native request per socket. Stall just the music GET, not the clock,
// control messages, artwork or the admin channel used by the test driver.
let fault=0, relay, control, handshakeDelay=0;
if (jitter) {
  const upstream=new URL(server.origin);
  relay=createServer(client=>{
    const peer=connect(+upstream.port,"127.0.0.1");
    const close=()=>{client.destroy();peer.destroy();};
    for (const sock of [client,peer]) sock.on("error",close).on("close",close);
    let line="";
    client.on("data",function startRequest(chunk) {
      line+=chunk.toString("latin1");
      if (line.length>32768) return close();
      if (!line.includes("\r\n")) return;
      client.off("data",startRequest);
      let delay=0;
      if (line.startsWith("GET /brp/1/north/control ")) {
        control=client;
        delay=handshakeDelay;
        handshakeDelay=0;
      } else if (line.startsWith("GET /brp/1/north/music?")) {
        delay=fault;
        fault=0;
      }
      if (delay<0) return close();
      peer.write(line,"latin1");
      client.pipe(peer);
      if (delay) setTimeout(()=>peer.pipe(client),delay).unref();
      else peer.pipe(client);
    });
  });
  await new Promise(resolve=>relay.listen(port,"127.0.0.1",resolve));
}
const origin=relay?`http://127.0.0.1:${relay.address().port}`:server.origin;
console.log(JSON.stringify({origin,user:"listener",pass}));
const input=createInterface({input:process.stdin});
const streams=new Map();
for (const signal of ["SIGINT","SIGTERM"]) process.once(signal,()=>input.close());
try {
  for await (const command of input) {
    if (command==="quit") break;
    if (jitter && command==="cut") {
      console.log(JSON.stringify(!!control && !control.destroyed));
      handshakeDelay=2500; // Hold the next upgrade response while PCM drains.
      control?.destroy();
      continue;
    }
    if (jitter && ["slow","slower","drop"].includes(command)) {
      fault={slow:2400,slower:2700,drop:-1}[command];
      console.log(JSON.stringify(fault));
      continue;
    }
    if (brpDiagnostics && command==="diagnostics") {
      console.log(JSON.stringify(await server.internal("brp-diagnostics")));
      continue;
    }
    const url=server.origin+"/api/admin/sessions";
    const sessions=await (await fetch(url,{headers})).json();
    if (command==="disconnect") {
      for (const {id} of sessions) await fetch(url+"/"+id,{method:"DELETE",headers});
    }
    console.log(JSON.stringify(sessions.map(({id,station,format,bytes})=>{
      if (!streams.has(id)) streams.set(id,streams.size+1);
      return {station,format,bytes,stream:streams.get(id)};
    })));
  }
} finally {
  relay?.close();
  await server.runtime.dispose();
  await rm(dir,{recursive:true});
}
