import {test} from "node:test";
import assert from "node:assert/strict";
import {execFile} from "node:child_process";
import {randomBytes} from "node:crypto";
import {copyFile,mkdir,mkdtemp,readFile,readdir,rm,symlink,writeFile} from "node:fs/promises";
import {existsSync} from "node:fs";
import {createServer} from "node:http";
import {createServer as createTLS} from "node:https";
import {homedir} from "node:os";
import {resolve} from "node:path";
import {promisify} from "node:util";
import {start} from "../tools/local.mjs";
import {localOperator} from "../tools/native.mjs";

const run=promisify(execFile);
const secret=()=>randomBytes(32).toString("hex");

test("operator refuses an untrusted HTTPS peer before sending authorization",async t=>{
  const dir=await mkdtemp(".local/tls-");
  t.after(()=>rm(dir,{recursive:true,force:true}));
  try {
    await run("openssl",["req","-x509","-newkey","ec","-pkeyopt","ec_paramgen_curve:prime256v1",
      "-nodes","-days","1","-subj","/CN=localhost","-addext","subjectAltName=DNS:localhost",
      "-addext","basicConstraints=critical,CA:FALSE","-keyout","key","-out","cert"],{cwd:dir});
  } catch (e) {
    if (e.code==="ENOENT") return t.skip("requires openssl");
    throw e;
  }
  let requests=0;
  const tls=createTLS({key:await readFile(`${dir}/key`),cert:await readFile(`${dir}/cert`),
    minVersion:"TLSv1.3"},(_,res)=>{requests++;res.end("{}");});
  await new Promise(resolve=>tls.listen(0,"127.0.0.1",resolve));
  t.after(()=>tls.close());
  const token=secret();
  await assert.rejects(localOperator(`https://localhost:${tls.address().port}`,token,["status"]),
    e=>/tls.*cert/i.test(e.message) && !e.message.includes(token));
  assert.equal(requests,0);
});

test("operator caps status bodies and maps HTTP localhost to loopback",async t=>{
  let host;
  const http=createServer((req,res)=>{
    host=req.headers.host;
    res.writeHead(200,{"Content-Length":8388609});
    res.end(" ".repeat(8388607)+"{}");
  });
  await new Promise(resolve=>http.listen(0,"127.0.0.1",resolve));
  t.after(()=>http.close());
  await assert.rejects(localOperator(`http://localhost:${http.address().port}`,secret(),["status"]));
  assert.equal(host,`127.0.0.1:${http.address().port}`);
});

test("operator rejects redirects and incomplete backups without creating the destination",async t=>{
  const dir=await mkdtemp(".local/incomplete-");
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const requests=[];
  const http=createServer((req,res)=>{
    requests.push(req.url);
    if (req.url==="/internal/status") res.writeHead(307,{Location:"/redirect"});
    res.end('{"version":1}');
  });
  await new Promise(resolve=>http.listen(0,"127.0.0.1",resolve));
  t.after(()=>http.close());
  const run=(...args)=>localOperator(`http://127.0.0.1:${http.address().port}`,secret(),args);
  await assert.rejects(run("status"),/307/);
  await assert.rejects(run("backup",`${dir}/state`),/Invalid operator data/);
  assert.deepEqual(requests,["/internal/status","/internal/backup"]);
  assert.deepEqual(await readdir(dir),[]);
});

test("standalone Blood publisher validates and restores a compiled station with only codec tools",async t=>{
  const dir=resolve(await mkdtemp(".local/standalone-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const cwd=`${dir}/radio`,bin=`${dir}/bin`;
  await mkdir(`${cwd}/.local`,{recursive:true});
  await mkdir(bin);
  for (const entry of await readdir(".",{withFileTypes:true}))
    if (entry.isFile() && entry.name.endsWith(".blood")) await copyFile(entry.name,`${cwd}/${entry.name}`);
  await copyFile("package.lock",`${cwd}/package.lock`);
  const code=await readFile("station.blood","utf8");
  await writeFile(`${cwd}/station.blood`,code.replace("pub fn radio() -> Radio {",
    "pub fn radio() -> Radio { preflight() }\nfn examples() -> Radio {"));
  const installed=`${homedir()}/.blood/bin/blood`;
  await run(process.env.BLOOD || (existsSync(installed)?installed:"blood"),
    ["build","--release","-o",".local/publisher"],{cwd});
  for (const tool of ["ffmpeg","ffprobe"]) {
    const path=process.env.PATH.split(":").map(d=>resolve(d,tool)).find(p=>existsSync(p));
    await symlink(path,`${bin}/${tool}`);
  }
  const png=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=","base64");
  await writeFile(`${cwd}/picture.png`,png);
  for (const side of ["a","b"])
    await run("ffmpeg",["-nostdin","-v","error","-f","lavfi","-i","anullsrc=r=44100:cl=stereo",
      "-i","picture.png","-map","0:a","-map","1:v","-c:v","copy","-disposition:v","attached_pic",
      "-t","2","-metadata",`title=Été 🌍 ${side}`,"-metadata","track=02/12",
      "-c:a","libmp3lame",`.local/blank-${side}.mp3`],{cwd});
  const env={PATH:bin,STAGING_LISTENER:secret(),STAGING_MONITOR:secret()};
  const operator=async (...args)=>JSON.parse((await run(".local/publisher",args,{cwd,env})).stdout);
  assert.deepEqual(await operator("validate"),[{id:"signal-check",tracks:2}]);
  const token=secret();
  const server=await start({resume:true,token});
  t.after(()=>server.runtime.dispose());
  Object.assign(env,{BLOODLET_ORIGIN:server.origin,BLOODLET_PUBLISH_TOKEN:token});
  const {revision}=await operator("publish");
  assert.equal((await operator("status")).revision,revision);
  await operator("backup","state.backup");
  assert.equal((await operator("restore","state.backup")).revision,revision);
  const changed=JSON.parse(await readFile(`${cwd}/state.backup`,"utf8"));
  changed.channels[0].catalog.tracks[0].title="Changed";
  await writeFile(`${cwd}/changed.backup`,JSON.stringify(changed),{mode:0o600});
  await assert.rejects(operator("restore","changed.backup"),/Catalog mismatch/);
  assert.equal((await operator("status")).revision,revision);
  const row=(await server.internal("backup")).channels[0].catalog.tracks[0];
  assert.equal(row.title,"Été 🌍 a");
  assert.equal(row.number,2);
  assert.equal(row.waveform.length,192);
  assert.ok(row.opus);
  assert.equal(row.art.type,"image/png");
  assert.deepEqual(Buffer.from(await (await server.bucket.get(row.art.key)).arrayBuffer()),png);
  assert.deepEqual((await readdir(`${cwd}/.local`)).filter(f=>f.startsWith("operator-")),[]);
});
