import {execFileSync} from "node:child_process";
import {existsSync, mkdirSync,readFileSync,copyFileSync} from "node:fs";
import {homedir} from "node:os";
import {build} from "esbuild";

mkdirSync(".local", {recursive: true});
const blood = process.env.BLOOD || (existsSync(`${homedir()}/.blood/bin/blood`)
  ? `${homedir()}/.blood/bin/blood` : "blood");
const env = {...process.env};
if (!env.BLOOD_WASM_LD && !env.PATH.split(":").some(dir => existsSync(`${dir}/wasm-ld`))) {
  const rust = (...args) => execFileSync("rustc", args, {encoding: "utf8"}).trim();
  const host = rust("-vV").match(/^host: (.*)$/m)[1];
  env.BLOOD_WASM_LD = `${rust("--print", "sysroot")}/lib/rustlib/${host}/bin/gcc-ld/wasm-ld`;
}
// Blood builds share a compiler store; run them one at a time.
execFileSync(blood, ["build", "--release", "-o", ".local/publisher"], {stdio: "inherit", env});
execFileSync(blood, ["build", "bloodlet", "--release", "--target", "wasm32-unknown-unknown",
  "--emit", "cdylib", "-o", ".local/station.wasm"], {stdio: "inherit", env});
execFileSync(blood, ["build", "directory", "--release", "--target", "wasm32-unknown-unknown",
  "--emit", "cdylib", "-o", "../.local/directory.bin"], {stdio:"inherit",env,cwd:"interface"});
copyFileSync(".local/station.wasm",".local/player.bin");
copyFileSync("node_modules/@fontsource-variable/manrope/files/manrope-latin-wght-normal.woff2",".local/font.bin");
// The Blood layout is static. Include it in the first HTML response so
// navigation doesn't wait for the browser to download and start Wasm.
const {instance}=await WebAssembly.instantiate(readFileSync(".local/station.wasm"));
const core=instance.exports;
core.__wasm_call_ctors();
const capacity=16384,ptr=core.blood_alloc(capacity,16);
const size=Number(core.bl_layout(ptr,capacity));
if (!size) throw Error("Player layout failed");
const layout=new TextDecoder().decode(new Uint8Array(core.memory.buffer,ptr,size));
core.blood_free(ptr,capacity);
await build({entryPoints: ["worker/index.ts"], outfile: ".local/worker.mjs",
  bundle: true, format: "esm", external: ["*.wasm", "*.bin"],
  plugins:[{name:"web-host",setup(b) {
    b.onLoad({filter:/\/web\/index\.html$/},args=>({loader:"text",
      contents:readFileSync(args.path,"utf8").replace("<!--layout-->",()=>layout)}));
    b.onLoad({filter:/\/web\/[^/]+\.js$/},args=>({loader:"text",contents:readFileSync(args.path,"utf8")}));
  }}],
  loader: {".css": "text", ".html": "text", ".flac":"binary"}});
