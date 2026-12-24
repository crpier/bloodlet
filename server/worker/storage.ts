import {Station,type Track,type Plan,type Catalog} from "./station";
import type {Release,Credential} from "./access";

export type Snapshot={
  version:1;revision:string;release:Release;disabled:string[];
  credentials?:Credential[];
  channels:{catalog:Catalog;plan:Plan}[];
};
export type Totals={tuneIns:number;bytes:number};

// SQLite transactions switch pointers, catalog data and policy together.
// Chunk JSON below the per-row limit. Primary audio and indexes stay in R2.
export class Database {
  private sql:SqlStorage;
  constructor(private storage:DurableObjectStorage) {
    this.sql=storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS state (name TEXT, n INTEGER, data BLOB, PRIMARY KEY(name,n))");
    this.sql.exec("CREATE TABLE IF NOT EXISTS backup_audio (key TEXT, n INTEGER, data BLOB, PRIMARY KEY(key,n))");
    this.sql.exec("CREATE TABLE IF NOT EXISTS console_sessions (digest TEXT PRIMARY KEY, account TEXT, expires INTEGER)");
  }
  consoleUser(digest:string) {
    return this.sql.exec("SELECT account FROM console_sessions WHERE digest=? AND expires>?",digest,Date.now())
      .toArray()[0]?.account as string|undefined;
  }
  openConsole(digest:string,account:string,expires:number) {
    this.sql.exec("DELETE FROM console_sessions WHERE expires<=?",Date.now());
    this.sql.exec("INSERT INTO console_sessions VALUES(?,?,?)",digest,account,expires);
    this.sql.exec("DELETE FROM console_sessions WHERE digest IN (SELECT digest FROM console_sessions ORDER BY expires DESC LIMIT -1 OFFSET 64)");
  }
  closeConsole(digest:string) {
    this.sql.exec("DELETE FROM console_sessions WHERE digest=?",digest);
  }
  updateAccount(snapshot:Snapshot,account:string) {
    this.storage.transactionSync(()=>{
      this.put("active",snapshot);
      this.sql.exec("DELETE FROM console_sessions WHERE account=?",account);
    });
  }
  read<T>(name:string):T|undefined {
    const decoder=new TextDecoder();
    let data="";
    for (const row of this.sql.exec("SELECT data FROM state WHERE name=? ORDER BY n",name))
      data+=decoder.decode(row.data as ArrayBuffer,{stream:true});
    return data?JSON.parse(data+decoder.decode()):undefined;
  }
  private put(name:string,value:unknown) {
    const buffer=new TextEncoder().encode(JSON.stringify(value));
    this.sql.exec("DELETE FROM state WHERE name=?",name);
    for (let n=0;n<buffer.length;n+=512*1024)
      this.sql.exec("INSERT INTO state VALUES(?,?,?)",name,n,buffer.slice(n,n+512*1024));
  }
  write(name:string,value:unknown) {
    this.storage.transactionSync(()=>this.put(name,value));
  }
  activate(next:Snapshot,previous:Snapshot|undefined,channels:Station[],totals?:Map<string,Totals>) {
    this.storage.transactionSync(()=>{
      if (previous) this.put("previous",previous);
      this.put("active",next);
      this.sql.exec("DELETE FROM console_sessions");
      if (totals) this.put("totals",[...totals]);
      this.prune(channels);
    });
  }

  // Keep the configured fallback independent of R2 availability. The
  // content-addressed copy can be prepared before the active revision moves.
  async mirror(bucket:R2Bucket,key:string) {
    const object=await bucket.get(key);
    if (!object || !matches(object,key)) throw Error("Missing fallback");
    let offset=0;
    for await (const chunk of object.body) {
      for (let i=0;i<chunk.length;i+=65536) {
        const part=chunk.slice(i,i+65536);
        this.sql.exec("INSERT OR REPLACE INTO backup_audio VALUES(?,?,?)",key,offset,part);
        offset+=part.length;
      }
    }
    if (offset!==object.size) throw Error("Incomplete fallback");
  }
  backup(key:string,offset:number,length:number) {
    const result=new Uint8Array(length);
    let written=0;
    while (written<length) {
      const row=this.sql.exec("SELECT n,data FROM backup_audio WHERE key=? AND n<=? ORDER BY n DESC LIMIT 1",
        key,offset+written).toArray()[0];
      if (!row) throw Error("Fallback unavailable");
      const bytes=new Uint8Array(row.data as ArrayBuffer);
      const start=offset+written-Number(row.n);
      if (start>=bytes.length) throw Error("Short fallback");
      const part=bytes.subarray(start,start+length-written);
      result.set(part,written);
      written+=part.length;
    }
    return result;
  }
  private prune(stations:Station[]) {
    const keep=new Set(stations.flatMap(s=>s.catalog.fallback?
      [s.catalog.fallback.key,s.catalog.fallback.indexKey]:[]));
    for (const {key} of this.sql.exec("SELECT DISTINCT key FROM backup_audio").toArray())
      if (!keep.has(String(key))) this.sql.exec("DELETE FROM backup_audio WHERE key=?",key);
  }
}

export const matches=(object:R2Object|null,key:string,size?:number)=>
  !!object && (size===undefined || size===object.size) && object.checksums.toJSON().sha256===key.split("/")[1];

export async function material<T>(bucket:R2Bucket,key:string):Promise<T> {
  const object=await bucket.get(key);
  if (!object || !matches(object,key)) {
    await object?.body.cancel();
    throw Error("Missing or invalid catalog object");
  }
  return object.json<T>();
}

export async function playable(bucket:R2Bucket,track:Track) {
  try {
    return matches(await bucket.head(track.key),track.key,track.size) &&
      matches(await bucket.head(track.indexKey),track.indexKey,(track.frames+1)*4);
  } catch { return false; }
}

// Attaching display metadata or aligned Opus copies preserves the clock.
const timeline=(catalog:Catalog)=>JSON.stringify(catalog,(key,value)=>
  ["art","opus","brp","waveform"].includes(key)?undefined:value);

export async function prepare(bucket:R2Bucket,db:Database,revision:string,previous:Map<string,Station>,
    horizon:(id:string)=>number,restore?:Snapshot) {
  if (!/^release\/[a-f0-9]{64}$/.test(revision)) throw Error("Invalid revision");
  const release=await material<Release>(bucket,revision);
  if (release.version!==1 || !release.stations.length || restore && restore.version!==1) throw Error("Invalid release");
  if (restore && (!Array.isArray(restore.disabled) || restore.disabled.some(n=>typeof n!=="string") ||
      restore.channels.length!==release.stations.length)) throw Error("Invalid backup");
  const seen=new Map<string,number|undefined>();
  const pending:{key:string;size?:number}[]=[];
  const verify=async (t:Track)=>{
    for (const [key,size] of [[t.key,t.size],[t.indexKey,(t.frames+1)*4],[t.art?.key,undefined],
      [t.opus,Math.ceil((t.duration+312)/960)*400]] as const) {
      if (!key) continue;
      if (seen.has(key)) {
        if (seen.get(key)!==size) throw Error("Conflicting object sizes");
        continue;
      }
      seen.set(key,size);
      pending.push({key,size});
    }
  };
  const catalogs:Catalog[]=[];
  for (const spec of release.stations) {
    const catalog=await material<Catalog>(bucket,spec.key);
    if (catalog.id!==spec.id || (!catalog.tracks.length && !catalog.fallback)) throw Error("Invalid station");
    if (catalog.brp && catalog.tracks.concat(catalog.fallback??[]).some(t=>
      !/^opus\/[a-f0-9]{64}$/.test(t.opus??""))) throw Error("Missing Opus companion");
    for (const track of catalog.tracks) await verify(track);
    if (catalog.fallback) {
      await verify(catalog.fallback);
    }
    if (restore) {
      const saved=restore.channels[catalogs.length];
      const {plan}=saved;
      if (saved.catalog.id!==spec.id || !Number.isSafeInteger(plan.epoch) || plan.epoch<0 ||
          !Array.isArray(plan.bad) || !Array.isArray(plan.prior)) throw Error("Invalid station snapshot");
      for (const p of plan.prior) {
        if (!Number.isSafeInteger(p.start) || !Number.isSafeInteger(p.end) || p.start>=p.end)
          throw Error("Invalid history");
        await verify(p.track);
      }
    }
    catalogs.push(catalog);
  }
  // Use up to six simultaneous R2 operations. Drain all checks before
  // returning an error so a retry never competes with the previous batch.
  let failure:unknown;
  await Promise.all(Array.from({length:6},async()=>{
    while (!failure && pending.length) {
      const {key,size}=pending.pop()!;
      try {
        if (!matches(await bucket.head(key),key,size))
          throw Error(`Missing or invalid ${key.split("/")[0]} object`);
      } catch (e) {failure=e;}
    }
  }));
  if (failure) throw failure;
  for (const {fallback} of catalogs) if (fallback) {
    await db.mirror(bucket,fallback.key);
    await db.mirror(bucket,fallback.indexKey);
  }
  const tick=Date.now()*48;
  const channels=catalogs.map((catalog,i)=>{
    const spec=release.stations[i],old=previous.get(spec.id);
    if (restore) return new Station(spec,catalog,restore.channels[i].plan);
    if (!old || !old.period) return new Station(spec,catalog);
    if (old.spec.key===spec.key || timeline(old.catalog)===timeline(catalog))
      return new Station(spec,catalog,old.plan);
    const a=old.tracks[0],b=catalog.tracks[0]??catalog.fallback!;
    if (a.rate!==b.rate || a.channels!==b.channels) throw Error("Incompatible station format change");
    // Finish the last track whose audio has already entered a listener's buffer.
    return old.change(spec,catalog,old.at(Math.max(tick,horizon(spec.id)-1)).end);
  });
  return {release,channels};
}
