import {spawnSync} from "node:child_process";
import {createHash, randomBytes} from "node:crypto";
import {readFile, stat, realpath,mkdtemp,rm,writeFile} from "node:fs/promises";
import {basename, extname} from "node:path";
import {parseBuffer} from "music-metadata";
import {argon2id} from "@noble/hashes/argon2.js";
import {pathsFor, adjacent, picture} from "./library.mjs";
import {encodeOpus} from "./opus.mjs";
import {envelope} from "./waveform.mjs";

export function publisher(...args) {
  const result = spawnSync(".local/publisher", args, {encoding: "utf8", maxBuffer: 32*1024*1024});
  if (result.error) throw result.error;
  if (result.status !== 0 || !result.stdout) {
    throw Error(`${args[0] || "station"}: ${result.stderr.trim() || "publisher failed"}`);
  }
  return JSON.parse(result.stdout);
}

export const digest = data => createHash("sha256").update(data).digest("hex");

export async function store(bucket, data, type) {
  const key = `${type}/${digest(data)}`;
  const saved = await bucket.head(key) ?? await bucket.put(key,data,{sha256:key.split("/")[1]});
  if (saved?.size !== data.length || saved.checksums?.toJSON().sha256 !== key.split("/")[1])
    throw Error(`Incomplete publication of ${key}`);
  return key;
}

async function recording(bucket,path,peaks) {
  const before = await stat(path);
  const {start,rate,channels,duration,offsets} = publisher(path);
  const file = await readFile(path);
  const audio = file.subarray(start,start+offsets.at(-1));
  if (audio.length !== offsets.at(-1) || before.ctimeMs !== (await stat(path)).ctimeMs)
    throw Error(`${path}: source changed while indexing`);
  const {common} = await parseBuffer(file,{mimeType:"audio/mpeg"});
  const title = common.title || basename(path,extname(path)), artist = common.artist || "";
  if (Buffer.byteLength([artist,title].join(" — ")) > 1024) throw Error(`${path}: title too long`);
  const cover = common.picture?.find(p=>["image/jpeg","image/png","image/webp"].includes(p.format))
    ?? await adjacent(path);
  const index = Buffer.alloc(offsets.length*4);
  offsets.forEach((v,i)=>index.writeUInt32LE(v,i*4));
  const track = {
    id:digest(file).slice(0,24), key:await store(bucket,audio,"mp3"), rate, channels, duration,
    size:audio.length, indexKey:await store(bucket,index,"index"), frames:offsets.length-1,
    codec:"mp3", title, artist, album:common.album, year:common.year, genre:common.genres,
    albumArtist:common.albumArtist, number:common.trackNumber, disc:common.discNumber,
    bitrate:Math.round(audio.length*8*48000/duration), peaks,
    art:cover && {key:await store(bucket,cover.data,"art"),type:cover.format},
  };
  if (peaks) {
    const packets = await readFile(path.replace(/\.mp3$/, ".brp"));
    if (packets.length !== Math.ceil((duration+312)/960)*400) throw Error("Mismatched demo pair");
    track.opus = await store(bucket,packets,"opus");
  }
  return track;
}

const valid = name=>typeof name==="string" && /^[a-z][a-z0-9-]{0,62}$/.test(name);
function names(items,field) {
  const ids = new Set(items.map(item=>item[field]));
  if (ids.size!==items.length || ![...ids].every(valid)) throw Error(`Invalid or duplicate ${field}`);
  return ids;
}
function integer(value,min=0,max=Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value<min || value>max) throw Error(`Invalid setting: ${value}`);
  return value;
}

function accounts(config,secrets,ids) {
  const {users=[],roles=[],grants=[]} = config;
  const people=names(users,"name"), titles=names(roles,"name");
  for (const role of roles) if (!role.permissions.every(p=>["listen","manage","monitor","disconnect"].includes(p)))
    throw Error(`Unknown permission on ${role.name}`);
  for (const g of grants) {
    if (!titles.has(g.role) || !!g.user===!!g.group || (g.user?!people.has(g.user):!valid(g.group)) ||
        !!g.server===!!g.stations?.length || g.stations?.some(id=>!ids.has(id))) throw Error("Invalid grant");
  }
  return {roles,grants,users:users.map(({name,groups=[],limit=0,secret})=>{
    if (!groups.every(valid)) throw Error(`Invalid groups for ${name}`);
    const password=secrets[secret];
    if (!/^[A-Z][A-Z0-9_]+$/.test(secret) || !password || typeof password!=="string" ||
        Buffer.byteLength(password)>1024) throw Error(`Set ${secret} for ${name}`);
    const salt=randomBytes(16).toString("hex");
    const hash=Buffer.from(argon2id(password,salt,{m:19456,t:2,p:1,dkLen:32})).toString("hex");
    return {name,groups,limit:integer(limit),salt,hash};
  })};
}

export async function publish(bucket,config,{secrets=process.env,peaks=new Map(),prepared}={}) {
  const ids = names(config.stations,"id");
  if (!ids.size) throw Error("No stations configured");
  const policy = accounts(config,secrets,ids);
  const settings = {limit:integer(config.limit??0), analytics:config.analytics??true,
    failures:integer(config.failures_per_minute??8,1,1000), burst:integer(config.burst_seconds??3,0,15),
    lag:integer(config.lag_seconds??30,1,300),stall:integer(config.stall_seconds??15,1,300)};
  const cache = new Map(), catalogs = [], stations = [];
  for (const spec of config.stations) {
    const {id,name,epoch_ms,demo=false,rotation="sequential",access="restricted",listed=true} = spec;
    if (["api","health","ready","play","brp","admin","internal","login"].includes(id) ||
        !name.trim() || /[\r\n]/.test(name) || name.length>200 || !["sequential","shuffle","album"].includes(rotation) ||
        !["public","authenticated","restricted"].includes(access)) throw Error(`Invalid station ${id}`);
    const paths = prepared?.has(id)?[]:await pathsFor(spec);
    const art = spec.artwork && await picture(spec.artwork);
    const defaultArt = art ? {key:await store(bucket,art.data,"art"),type:art.format} : undefined;
    const brp=demo || spec.brp===true;
    const read = async path=>{
      if (demo && !peaks.has(path)) throw Error("Demo sources must be generated recordings");
      if (!cache.has(path)) cache.set(path,await recording(bucket,path,peaks.get(path)));
      const track=cache.get(path);
      if (brp && !track.opus) {
        const dir=await mkdtemp(".local/opus-");
        try {
          const {start}=publisher(path);
          const audio=(await readFile(path)).subarray(start,start+track.size);
          if ("mp3/"+digest(audio)!==track.key) throw Error("Source changed during Opus preparation");
          await writeFile(dir+"/raw.mp3",audio,{mode:0o600});
          track.waveform=await envelope(dir+"/raw.mp3",track);
          track.opus=await store(bucket,await encodeOpus(dir+"/raw.mp3",track.duration),"opus");
        } finally {await rm(dir,{recursive:true,force:true});}
      }
      return {...track,art:track.art??defaultArt,opus:brp?track.opus:undefined};
    };
    const tracks=prepared?.get(id)??[];
    for (const path of paths) tracks.push(await read(path));
    const fallback=spec.fallback ? await read(await realpath(spec.fallback)) : undefined;
    const first=tracks[0]??fallback;
    if (!first) throw Error(`${id}: empty rotation without fallback`);
    if (tracks.concat(fallback??[]).some(t=>t.rate!==first.rate || t.channels!==first.channels))
      throw Error(`${id}: use one sample rate and channel layout per station`);
    if (brp && tracks.concat(fallback??[]).some(t=>!t.opus)) throw Error(`${id}: missing Opus companion`);
    const catalog={id,epoch:integer(epoch_ms,0,Date.now())*48,rotation,seed:integer(spec.seed??1),tracks,fallback,brp};
    const key=await store(bucket,Buffer.from(JSON.stringify(catalog)),"catalog");
    stations.push({id,name,access,listed,key,limit:integer(spec.limit??0),history:integer(spec.history??100,1,1000)});
    catalogs.push({...catalog,name});
  }
  const release={version:1,stations,settings,...policy};
  const revision=await store(bucket,Buffer.from(JSON.stringify(release)),"release");
  return {catalogs,catalog:catalogs[0],release,revision};
}
