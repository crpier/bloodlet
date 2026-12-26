import {createHash} from "node:crypto";
import {mkdtemp,readFile,rm,stat,writeFile} from "node:fs/promises";
import assert from "node:assert/strict";
import {invoke,localOperator,localPublish} from "../tools/native.mjs";

// Fixtures can deliberately create invalid releases outside the publisher.
export async function store(bucket,bytes,kind) {
  const sha256=createHash("sha256").update(bytes).digest("hex");
  const key=`${kind}/${sha256}`;
  await bucket.put(key,bytes,{sha256});
  return key;
}

export async function pathsFor(sources) {
  return invoke(["--paths"],JSON.stringify(sources));
}

export function operator(origin,token) {
  const run=(...args)=>localOperator(origin,token,args);
  async function snapshot(task) {
    const dir=await mkdtemp(".local/snapshot-");
    try {return await task(`${dir}/state`);}
    finally {await rm(dir,{recursive:true});}
  }
  return {
    publish:(config,secrets,prepared)=>localPublish(origin,token,config,secrets,new Map(),prepared),
    status:()=>run("status"),
    rollback:()=>run("rollback"),
    backup:()=>snapshot(async file=>{
      await run("backup",file);
      assert.equal((await stat(file)).mode&0o777,0o600);
      const data=await readFile(file,"utf8");
      await assert.rejects(run("backup",file));
      assert.equal(await readFile(file,"utf8"),data);
      return JSON.parse(data);
    }),
    restore:data=>snapshot(async file=>{
      await writeFile(file,JSON.stringify(data),{mode:0o600});
      return run("restore",file);
    })
  };
}
