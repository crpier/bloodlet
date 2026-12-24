// Original instrumental loops. Only the local demo needs FFmpeg.
import {execFileSync} from "node:child_process";
import {mkdirSync, writeFileSync} from "node:fs";

const songs = [
  ["Glass Tide", 84, [50, 46, 53, 48], [0, 7, 10, 14, 17, 14, 10, 7]],
  ["Red Shift", 96, [45, 48, 41, 43], [7, 12, 14, 15, 19, 15, 14, 12]],
  ["Slow Orbit", 76, [48, 44, 51, 46], [12, 19, 22, 19, 15, 14, 10, 7]],
  ["Sunbreak", 114, [53, 55, 48, 57], [7, 11, 14, 19, 23, 19, 14, 11]],
  ["First Light", 108, [52, 48, 55, 50], [12, 7, 15, 10, 19, 15, 22, 10]],
];

function synth([, bpm, roots, notes], bars) {
  const hz = 48000, beat = 60/bpm;
  const audio = new Float32Array(2*Math.round(hz*4*bars*beat));
  const wave = x => Math.sin(2*Math.PI*x);
  const freq = note => 440*2**((note-69)/12);
  let seed = bpm;
  for (let i = 0; i < audio.length/2; i++) {
    const t = i/hz, b = t/beat, bar = Math.floor(b/4), step = Math.floor(b*2);
    const root = roots[bar%4], f = freq(root);
    const local = (b%4)*beat, pulse = (b%1)*beat, p = (b%.5)*beat;
    const pad = (wave(f*local)+.63*wave(1.5*f*local)+.45*wave(2.003*f*local)
      +.41*wave(2.37*f*local)) * Math.min(1, local*4, (4*beat-local)*4);
    const bass = wave(f*.5*local)*Math.sin(Math.PI*local/(4*beat));
    const top = freq(root+notes[(step+Math.floor(bar/4))%8]+12);
    const keys = (wave(top*p)+.21*wave(top*p*2.002))*Math.exp(-10*p)*Math.min(1,p*200);
    seed = (Math.imul(seed, 1664525)+1013904223) >>> 0;
    const noise = seed/2147483648-1;
    const hat = noise*Math.exp(-80*p)*(step%2 ? .045 : .015);
    const snare = Math.floor(b)%2 ? .085*noise*Math.exp(-23*pulse) : 0;
    const kick = .29*wave(48*pulse+1.6*(1-Math.exp(-45*pulse)))*Math.exp(-14*pulse);
    const fade = Math.min(1,t*3,(audio.length/2-i)/hz*1.6);
    for (let channel = 0; channel < 2; channel++) {
      const side = channel ? 1 : -1;
      audio[2*i+channel] = fade*(.116*pad+.19*bass+kick+hat+snare+
        .126*keys*(1+side*.4*wave(.17*t))+.033*wave(f*1.001*t+side*.5));
    }
  }
  return audio;
}

export function generate(bars = 16, dir = ".local/demo", count = 5) {
  mkdirSync(dir, {recursive: true});
  const peaks = [];
  for (const [i, song] of songs.slice(0,count).entries()) {
    const base = `${dir}/side-${"abcde"[i]}`;
    const audio = synth(song, bars);
    peaks.push(Array.from({length:112}, (_, n) => {
      const step = Math.floor(audio.length/112);
      let sum = 0;
      for (let j = n*step; j < (n+1)*step; j++) sum += audio[j]**2;
      return Math.round(1000*Math.sqrt(sum/step));
    }));
    const encode = (input, ...args) => execFileSync("ffmpeg", [
      "-nostdin", "-loglevel", "error", "-f", "f32le", "-ar", "48000", "-ac", "2",
      "-i", "pipe:0", "-map", "0:a", ...args, "pipe:1"
    ], {input, maxBuffer: 8*1024*1024});
    const mp3 = encode(audio, "-c:a", "libmp3lame", ...(i === 1 ? ["-q:a", "2"] : ["-b:a", "320k"]),
      "-write_xing", "0", "-metadata", `title=${song[0]}`, "-metadata", "artist=Bloodlet Sessions",
      "-metadata", "album=Night Signals", "-f", "mp3");
    writeFileSync(`${base}.mp3`, mp3);
    // Match the tagless MPEG stream's frame clock, including LAME + decoder
    // delay. Both renditions are encoded independently from the same source.
    const {duration} = JSON.parse(execFileSync(".local/publisher", [`${base}.mp3`]));
    const master = new Float32Array(2*duration);
    master.set(audio, 2*1105);
    const opus = encode(master, "-c:a", "libopus", "-b:a", "160k", "-vbr", "off",
      "-frame_duration", "20", "-f", "data");
    if (opus.length !== 400*Math.ceil((duration+312)/960)) throw Error("Opus length mismatch");
    writeFileSync(`${base}.brp`, opus);
  }
  return peaks;
}
