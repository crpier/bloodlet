import {Station,Ledger,clock,model,type Track,type Plan,type Catalog} from "./station";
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
  activate(next:Snapshot,previous:Snapshot|undefined,mirrors:string[],totals?:Map<string,Totals>) {
    this.storage.transactionSync(()=>{
      if (previous) this.put("previous",previous);
      this.put("active",next);
      this.sql.exec("DELETE FROM console_sessions");
      if (totals) this.put("totals",[...totals]);
      this.prune(mirrors);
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
      const span=clock.bl_mirror_span(BigInt(offset+written),length-written,BigInt(Number(row.n)),bytes.length);
      if (!span) throw Error("Short fallback");
      const start=Number(span>>32n);
      const part=bytes.subarray(start,start+Number(span&0xffffffffn));
      result.set(part,written);
      written+=part.length;
    }
    return result;
  }
  private prune(mirrors:string[]) {
    const keep=new Set(mirrors);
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

export async function prepare(bucket:R2Bucket,db:Database,revision:string,previous:Map<string,Station>,
    ledger:Ledger,privateOnly:boolean,restore?:Snapshot) {
  if (!/^release\/[a-f0-9]{64}$/.test(revision)) throw Error("Invalid revision");
  const release=await material<Release>(bucket,revision);
  if (restore && (restore.version!==1 || !Array.isArray(restore.channels))) throw Error("Invalid backup");
  const {version,stations,settings,roles,grants}=release;
  const error=model<string>(clock.bl_release,{version,stations,settings,roles,grants,privateOnly,
    users:release.users.map(({name,groups,limit})=>({name,groups,limit})),
    channels:restore?.channels.map(c=>c.plan?c.catalog.id:"")});
  if (error) throw Error(error);
  type Check={key:string;size:number};
  type Group={objects:Check[];mirrors:string[];same:boolean};
  const groups:Group[]=[];
  const catalogs:Catalog[]=[];
  for (const spec of release.stations) {
    const catalog=await material<Catalog>(bucket,spec.key);
    const saved=restore?.channels[catalogs.length];
    const old=restore?undefined:previous.get(spec.id);
    const unchanged=old?.spec.key===spec.key;
    const group=model<string|Group>(clock.bl_catalog,{
      id:spec.id,catalog,plan:saved?.plan,now:Date.now()*48,unchanged,
      previous:unchanged?undefined:old?.catalog
    },512*(1+catalog.tracks.length));
    if (typeof group==="string") throw Error(group);
    groups.push(group);
    catalogs.push(catalog);
  }
  const plan=model<string|{pending:Check[];mirrors:string[];workers:number}>(clock.bl_inventory,groups,
    groups.reduce((bytes,g)=>bytes+112*g.objects.length,256));
  if (typeof plan==="string") throw Error(plan);
  const {pending,mirrors,workers}=plan;
  // Use up to six simultaneous R2 operations. Drain all checks before
  // returning an error so a retry never competes with the previous batch.
  let failure:unknown;
  await Promise.all(Array.from({length:workers},async()=>{
    while (!failure && pending.length) {
      const {key,size}=pending.pop()!;
      try {
        if (!matches(await bucket.head(key),key,size||undefined))
          throw Error(`Missing or invalid ${key.split("/")[0]} object`);
      } catch (e) {failure=e;}
    }
  }));
  if (failure) throw failure;
  for (const key of mirrors) await db.mirror(bucket,key);
  // Stage synchronously after the last R2 await. The coordinator samples
  // the latest committed play while building each candidate.
  const channels=()=>catalogs.map((catalog,i)=>new Station(ledger,release.stations[i],catalog,
    restore?.channels[i].plan,previous.get(catalog.id),groups[i].same));
  return {release,channels,mirrors};
}
