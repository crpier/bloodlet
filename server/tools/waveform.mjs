import {execFile} from "node:child_process";
import {promisify} from "node:util";

const run=promisify(execFile);
// Normalized RMS in 144 equal time windows, stored as 192 ASCII characters.
export async function envelope(path,{duration}) {
  const {stdout}=await run("ffmpeg",["-nostdin","-v","error","-xerror","-threads","1","-i",path,
    "-map","0:a:0","-ac","1","-ar","8000","-f","s16le","pipe:1"],
    {encoding:"buffer",maxBuffer:Math.ceil(duration/3)+64000});
  const samples=new Int16Array(stdout.buffer,stdout.byteOffset,stdout.length/2);
  if (Math.abs(samples.length*6-duration)>4800) throw Error("Duration mismatch");
  const levels=Array.from({length:144},(_,i)=>{
    const start=Math.floor(i*samples.length/144),end=Math.floor((i+1)*samples.length/144);
    let sum=0;
    for (let j=start;j<end;j++) sum+=samples[j]**2;
    return Math.sqrt(sum/Math.max(1,end-start));
  });
  const peak=Math.max(1,...levels);
  return Buffer.from(levels.map(v=>Math.round(255*v/peak))).toString("base64");
}
