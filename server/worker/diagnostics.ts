// A trace labels one connection attempt, never a user, grant or session.
// Do not accept arbitrary request fields, error strings or response objects.
const retention=7*86400_000, capacity=16384;
export function traceId(headers:Headers) {
  const value=headers.get("X-Bloodlet-Trace");
  return value?.length===16 && /^[0-9a-f]{16}$/.test(value)?value:undefined;
}

export class Diagnostics {
  private storage:DurableObjectStorage;
  private armed=false;
  private windowEnd=0;
  private writes=0;
  constructor(storage:DurableObjectStorage) {
    this.storage=storage;
    storage.sql.exec(`CREATE TABLE IF NOT EXISTS brp_events (
      id INTEGER PRIMARY KEY, at INTEGER, trace TEXT, event TEXT, code INTEGER, elapsed INTEGER, bytes INTEGER, idle INTEGER)`);
    storage.sql.exec("CREATE INDEX IF NOT EXISTS brp_time ON brp_events(at)");
  }
  record(trace:string,event:"control"|"music"|"close",code:number,elapsed=0,bytes=0,idle=0) {
    const at=Date.now();
    // Even a public station can receive arbitrary trace headers. Limit writes
    // independently of the listener limit (which excludes rejected attempts).
    if (at>=this.windowEnd) {this.windowEnd=at+60_000;this.writes=0;}
    if (++this.writes>240) return;
    try {
      this.storage.transactionSync(()=>{
        const sql=this.storage.sql;
        sql.exec("INSERT INTO brp_events(at,trace,event,code,elapsed,bytes,idle) VALUES(?,?,?,?,?,?,?)",
          at,trace,event,code,Math.max(0,elapsed),bytes,idle);
        sql.exec("DELETE FROM brp_events WHERE id <= (SELECT max(id) FROM brp_events)-?",capacity);
      });
      if (!this.armed) void this.expire().catch(()=>{this.armed=false;});
    } catch { /* Diagnostics must not reject playback. */ }
  }
  async expire() {
    this.armed=false;
    const sql=this.storage.sql;
    sql.exec("DELETE FROM brp_events WHERE at<=?",Date.now()-retention);
    const oldest=sql.exec("SELECT min(at) AS at FROM brp_events").one().at;
    if (typeof oldest==="number") {
      this.armed=true;
      await this.storage.setAlarm(oldest+retention);
    }
  }
  read() {
    return this.storage.sql.exec(`SELECT at,trace,event,code,elapsed,bytes,idle FROM brp_events
      WHERE at>? ORDER BY id`,Date.now()-retention).toArray();
  }
  clear() {this.storage.sql.exec("DELETE FROM brp_events");}
}
