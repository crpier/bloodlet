import {readFile,writeFile,realpath} from "node:fs/promises";
import {generate} from "./demo.mjs";
import {pathToFileURL} from "node:url";
import {publish,publisher,store,digest} from "./publish.mjs";

// Publication uses a separate operator credential. Never send it over
// plaintext beyond the loopback runner, or follow redirects with it.
export function operator(origin,token) {
  const url=new URL(origin);
  if (url.origin!==origin || !(url.protocol==="https:" ||
      url.protocol==="http:" && ["localhost","127.0.0.1"].includes(url.hostname)))
    throw Error("Set BLOODLET_ORIGIN to an HTTPS origin or the local runner");
  if (!token || token.length<32) throw Error("Set BLOODLET_PUBLISH_TOKEN (at least 32 characters)");
  const request=async (method,path,body)=>{
    const response=await fetch(`${origin}/internal/${path}`,{method,redirect:"error",body,
      headers:{Authorization:`Bearer ${token}`}});
    if (method==="HEAD" && response.status===404) return null;
    if (!response.ok) throw Error(`${method} ${path}: ${response.status} ${(await response.text()).slice(0,200)}`);
    return response;
  };
  const metadata=(key,size)=>({size,checksums:{toJSON:()=>({sha256:key.split("/")[1]})}});
  const bucket={
    async head(key) {
      const r=await request("HEAD","objects/"+key);
      return r && metadata(key,Number(r.headers.get("X-Size")));
    },
    async put(key,data) {
      const r=await request("PUT","objects/"+key,data);
      return metadata(key,(await r.json()).size);
    }
  };
  const post=async (path,body)=>(await request("POST",path,JSON.stringify(body))).json();
  return {
    async upload(data,type) {return store(bucket,data,type);},
    activate:revision=>post("activate",{revision}),
    async publish(config,secrets=process.env,prepared) {
      if (config.stations.some(s=>s.demo)) throw Error("Only MP3 file stations can be published. Remove demo entries.");
      const {revision}=await publish(bucket,config,{secrets,prepared});
      return post("activate",{revision});
    },
    async status() {return (await request("GET","status")).json();},
    async backup() {return (await request("GET","backup")).json();},
    async restore(snapshot) {
      if (snapshot.version!==1) throw Error("Unsupported backup");
      for (const [i,{catalog}] of snapshot.channels.entries()) {
        const key=await store(bucket,Buffer.from(JSON.stringify(catalog)),"catalog");
        if (key!==snapshot.release.stations[i].key) throw Error("Catalog mismatch");
      }
      const key=await store(bucket,Buffer.from(JSON.stringify(snapshot.release)),"release");
      if (key!==snapshot.revision) throw Error("Revision mismatch");
      return post("restore",snapshot);
    },
    rollback:()=>post("rollback",{})
  };
}

async function main(command,file) {
  if (command==="validate") {
    const sizes=new Map();
    const bucket={head:key=>sizes.get(key),put(key,data){
      const item={size:data.length,checksums:{toJSON:()=>({sha256:digest(data)})}};
      sizes.set(key,item);return item;
    }};
    const config=publisher(),peaks=new Map();
    if (config.stations.some(s=>s.demo)) for (const [i,p] of generate().entries())
      peaks.set(await realpath(`.local/demo/side-${"abcde"[i]}.mp3`),p);
    const {catalogs}=await publish(bucket,config,{peaks});
    return catalogs.map(({id,tracks})=>({id,tracks:tracks.length}));
  }
  const api=operator(process.env.BLOODLET_ORIGIN,process.env.BLOODLET_PUBLISH_TOKEN);
  switch (command) {
    case "publish": return api.publish(publisher());
    case "status": return api.status();
    case "rollback": return api.rollback();
    case "backup": {
      if (!file) throw Error("Provide a destination outside the repository");
      await writeFile(file,JSON.stringify(await api.backup()),{mode:0o600,flag:"wx"});
      return {saved:file};
    }
    case "restore": return api.restore(JSON.parse(await readFile(file,"utf8")));
    default: throw Error("Expected validate, publish, status, rollback, backup FILE or restore FILE");
  }
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href)
  main(...process.argv.slice(2)).then(console.log).catch(e=>{console.error(e.message);process.exitCode=1;});
