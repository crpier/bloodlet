import {execFile,spawnSync} from "node:child_process";

// Keep configuration and raw PCM off the command line.
export function invoke(args,input) {
  const result = spawnSync(".local/publisher", args, {input,encoding:"utf8",maxBuffer:32*1024*1024});
  if (result.error) throw result.error;
  if (result.status !== 0 || !result.stdout)
    throw Error(`${args[0] || "station"}: ${result.stderr.trim() || "publisher failed"}`);
  return JSON.parse(result.stdout);
}

export const publisher=(...args)=>invoke(args);

// Keep Miniflare's event loop available while the native operator makes
// real HTTP requests to it. Only --local accepts fixture input over stdin.
export function localOperator(origin,token,args,input="",secrets={}) {
  const env={PATH:process.env.PATH,...secrets,BLOODLET_ORIGIN:origin,BLOODLET_PUBLISH_TOKEN:token};
  return new Promise((resolve,reject)=>{
    const child=execFile(".local/publisher",args,{env,maxBuffer:32*1024*1024},(error,out,err)=>{
      if (error) return reject(Error(err.trim() || error.message));
      try {resolve(JSON.parse(out));} catch (e) {reject(e);}
    });
    child.stdin.on("error",e=>{if (e.code!=="EPIPE") reject(e);});
    child.stdin.end(input);
  });
}

export function localPublish(origin,token,config,secrets,peaks=new Map(),prepared=new Map()) {
  const selected=Object.fromEntries((config.users??[]).map(({secret})=>[secret,secrets[secret]??""]));
  const rows=Object.fromEntries(Array.from(prepared,([id,tracks])=>[id,JSON.stringify(tracks)]));
  return localOperator(origin,token,["--local"],
    JSON.stringify({config,peaks:Object.fromEntries(peaks),prepared:rows}),selected);
}
