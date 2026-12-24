import {argon2id} from "@noble/hashes/argon2.js";
import {hexToBytes} from "@noble/hashes/utils.js";
import {clock, type Spec} from "./station";

export type User={name:string;groups:string[];limit:number;salt:string;hash:string};
// Grants and disabled accounts use stable Blood IDs. Login names can change.
export type Credential={id:string;login:string;salt:string;hash:string};
export const login=(user:User,credentials:Credential[])=>credentials.find(c=>c.id===user.name)?.login??user.name;
const derive=(password:string,salt:string)=>argon2id(password,salt,{m:19456,t:2,p:1,dkLen:32});
export function credential(user:User,credentials:Credential[],name:string,password:string):Credential {
  const previous=credentials.find(c=>c.id===user.name)??user;
  const salt=password?crypto.randomUUID().replaceAll("-",""):previous.salt;
  const hash=password?Array.from(derive(password,salt),b=>b.toString(16).padStart(2,"0")).join(""):previous.hash;
  return {id:user.name,login:name,salt,hash};
}
export type Settings={limit:number;analytics:boolean;failures:number;burst:number;lag:number;stall:number};
export type Release={
  version:number;stations:Spec[];settings:Settings;users:User[];
  roles:{name:string;permissions:string[]}[];
  grants:{role:string;user?:string;group?:string;server?:boolean;stations?:string[]}[];
};
export const challenge=()=>new Response(null,{status:401,headers:{
  "WWW-Authenticate":'Basic realm="Bloodlet", charset="UTF-8"',"Cache-Control":"no-store"}});
export const forbidden=()=>new Response(null,{status:403,headers:{"Cache-Control":"no-store"}});

export function permits(policy:Release,user:User|undefined,permission:string,id?:string) {
  if (!user) return false;
  return policy.grants.some(g=>
    (g.user===user.name || !!g.group && user.groups.includes(g.group)) &&
    (g.server || !!id && g.stations?.includes(id)) &&
    policy.roles.some(r=>r.name===g.role && r.permissions.includes(permission)));
}

export function listen(policy:Release,user:User|undefined,spec:Spec) {
  const access=["restricted","authenticated","public"].indexOf(spec.access);
  return clock.bl_listen(BigInt(access),user?1n:0n,permits(policy,user,"listen",spec.id)?1n:0n)===1n;
}

// The coordinator owns the throttle and positive cache. Re-evaluate policy
// on every request. Never retain Basic headers, passwords or IP addresses.
export class Authentication {
  private cache=new Map<string,{until:number;tag:ArrayBuffer;hash:string}>();
  private failures=new Map<string,number[]>();
  private key=crypto.subtle.generateKey({name:"HMAC",hash:"SHA-256"},false,["sign"]) as Promise<CryptoKey>;
  clear() { this.cache.clear(); this.failures.clear(); }
  async identify(request:Request,policy:Release,disabled:string[],credentials:Credential[]=[]):Promise<User|Response|undefined> {
    const header=request.headers.get("Authorization");
    if (!header) return;
    if (header.length>2048 || !/^Basic [A-Za-z0-9+/]+=*$/i.test(header)) return challenge();
    let value:string;
    try {
      value=new TextDecoder("utf-8",{fatal:true}).decode(Uint8Array.from(atob(header.slice(6)),c=>c.charCodeAt(0)));
    } catch {return challenge();}
    const split=value.indexOf(":"),name=value.slice(0,split),password=value.slice(split+1);
    if (split<1 || !password) return challenge();
    return this.verify(name,password,policy,disabled,credentials);
  }
  async verify(name:string,password:string,policy:Release,disabled:string[],credentials:Credential[]) {
    if (!name || !password || name.includes(":") || new TextEncoder().encode(password).length>1024) return challenge();
    const user=policy.users.find(u=>login(u,credentials)===name);
    const secret=credentials.find(c=>c.id===user?.name)??user;
    const bucket=user?.name??"";
    const tag=await crypto.subtle.sign("HMAC",await this.key,new TextEncoder().encode(`${name}:${password}`));
    const cached=this.cache.get(name);
    if (user && !disabled.includes(user.name) && cached && cached.hash===secret?.hash &&
        cached.until>Date.now() && crypto.subtle.timingSafeEqual(cached.tag,tag)) return user;
    const attempts=(this.failures.get(bucket)??[]).filter(t=>t>Date.now()-60000);
    if (attempts.length>=policy.settings.failures) return new Response(null,
      {status:429,headers:{"Retry-After":String(Math.ceil((attempts[0]+60000-Date.now())/1000))}});
    const actual=derive(password,secret?.salt??"00000000000000000000000000000000");
    if (!user || !secret || !crypto.subtle.timingSafeEqual(actual,hexToBytes(secret.hash)) || disabled.includes(user.name)) {
      this.failures.set(bucket,[...attempts,Date.now()]);
      return challenge();
    }
    this.cache.set(name,{until:Date.now()+60000,tag,hash:secret.hash});
    this.failures.delete(bucket);
    return user;
  }
}
