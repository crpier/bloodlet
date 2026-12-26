import {readFile, mkdtemp, rm,realpath} from "node:fs/promises";
import {randomBytes} from "node:crypto";
import {pathToFileURL} from "node:url";
import {Miniflare,convertV4MiniflareOptions} from "miniflare";
import {generate} from "./demo.mjs";
import {publisher,localPublish} from "./native.mjs";

export async function start({port=0,bars=16,password="",config=publisher(),peaks,dir=".local/demo",
    secrets=process.env,persist,token=randomBytes(32).toString("hex"),resume=false,privateOnly=false,brpDiagnostics=false}={}) {
  if (!config.stations) config={stations:[{access:config.demo?"public":"restricted",...config}]};
  if (password && (!config.users?.length || config.users.every(u=>u.secret==="BLOODLET_ADMIN_PASSWORD"))) {
    config={...config,stations:config.stations.map(s=>({...s,access:"restricted"})),
      users:[...config.users??[],{name:"listener",secret:"BLOODLET_PASSWORD"}],
      roles:[...config.roles??[],{name:"listener",permissions:["listen"]}],
      grants:[...config.grants??[],{role:"listener",user:"listener",server:true}]};
    secrets={...secrets,BLOODLET_PASSWORD:password};
  }
  if (!resume && !config.users?.length && config.stations.some(s=>s.access!=="public"))
    throw Error("Configure users or set BLOODLET_PASSWORD for a local file station");
  const generated=new Map();
  if (!resume && config.stations.some(s=>s.demo)) {
    peaks??=generate(bars,dir);
    for (const [i,p] of peaks.entries()) generated.set(await realpath(`${dir}/side-${"abcde"[i]}.mp3`),p);
  }
  const wasm = await readFile(".local/station.wasm");
  const options=convertV4MiniflareOptions({
    host:"127.0.0.1", port, compatibilityDate:"2026-12-17", cache:false,
    modules:[
      {type:"ESModule", path:"worker.mjs", contents:await readFile(".local/worker.mjs","utf8")},
      {type:"CompiledWasm", path:"station.wasm", contents:wasm},
      {type:"Data", path:"player.bin", contents:await readFile(".local/player.bin")},
      {type:"Data", path:"directory.bin", contents:await readFile(".local/directory.bin")},
      {type:"Data", path:"font.bin", contents:await readFile("node_modules/@fontsource-variable/manrope/files/manrope-latin-wght-normal.woff2")},
    ],
    bindings:{LOCAL:true,PUBLISH_TOKEN:token,PRIVATE_ONLY:privateOnly,BRP_DIAGNOSTICS:brpDiagnostics},
    durableObjects:{COORDINATOR:{className:"Radio",useSQLite:true}},
    r2Buckets:["RADIO"],
  });
  const runtime=new Miniflare({...options,telemetry:{enabled:false},resourcePersistencePath:persist});
  try {
    const bucket = await runtime.getR2Bucket("RADIO");
    const origin=(await runtime.ready).origin;
    const internal=async (path,body)=>{
      const response=await fetch(`${origin}/internal/${path}`,{method:body?"POST":"GET",
        headers:{Authorization:`Bearer ${token}`},body:body?JSON.stringify(body):undefined});
      if (!response.ok) throw Error(await response.text());
      return response.json();
    };
    const reload=async next=>{
      const {revision}=await localPublish(origin,token,next,secrets,generated);
      const release=await (await bucket.get(revision)).json();
      const catalogs=[];
      for (const {key,name} of release.stations)
        catalogs.push({...await (await bucket.get(key)).json(),name});
      return {revision,release,catalogs,catalog:catalogs[0]};
    };
    const result=resume?{}:await reload(config);
    return {runtime,bucket,origin,internal,reload,config,...result};
  } catch (error) {
    await runtime.dispose();
    throw error;
  }
}

// Never import the operator's files when running tests.
export async function fixture(password="",options={}) {
  const dir = await mkdtemp(".local/fixture-");
  const config = {id:"after-hours",name:"After Hours",epoch_ms:1767225600000,demo:true,
    files:[..."abc"].map(letter=>`${dir}/side-${letter}.mp3`)};
  const server = await start({config,password,dir,peaks:generate(1,dir,3),...options});
  return {...server, files:config.files, async close() {
    await server.runtime.dispose();
    await rm(dir,{recursive:true});
  }};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const {runtime, origin, catalogs} = await start({
    config:process.env.BLOODLET_ADMIN_PASSWORD?publisher("--demo-console"):publisher(),
    port:Number(process.env.PORT ?? 8787), password:process.env.BLOODLET_PASSWORD,
    token:process.env.BLOODLET_PUBLISH_TOKEN,
    persist:process.env.BLOODLET_STATE,
  });
  for (const catalog of catalogs)
    console.log(`Bloodlet · ${catalog.name}\nPlayer: ${origin}/play/${catalog.id}\nMP3: ${origin}/${catalog.id}.mp3`);
  for (const signal of ["SIGINT","SIGTERM"]) process.once(signal, () => runtime.dispose());
}
