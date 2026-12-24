import {execFile} from "node:child_process";
import {promisify} from "node:util";

const run=promisify(execFile);
export async function encodeOpus(input,duration,delay=0) {
  // Timeline includes the MP3 encoder/decoder delay and terminal padding.
  // A raw MP3 frame stream already includes both.
  const filters=["aresample=48000:resampler=soxr:precision=28",`adelay=${delay}S:all=1`,
    `apad=whole_len=${duration}`,`atrim=end_sample=${duration}`];
  const {stdout}=await run("ffmpeg",["-nostdin","-v","error","-xerror","-threads","1","-i",input,
    "-map","0:a:0","-af",filters.join(","),"-ac","2","-c:a","libopus","-b:a","160k",
    "-vbr","off","-frame_duration","20","-threads","1","-f","data","pipe:1"],
    {encoding:"buffer",maxBuffer:64*1024*1024});
  if (stdout.length!==400*Math.ceil((duration+312)/960)) throw Error("Opus length mismatch");
  return stdout;
}
