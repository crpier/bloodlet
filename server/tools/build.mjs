import {execFileSync} from "node:child_process";
import {existsSync, mkdirSync,mkdtempSync,readFileSync,copyFileSync,rmSync} from "node:fs";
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
for (const cwd of [".","interface"])
  execFileSync(blood, ["pkg","fetch"], {stdio:"inherit",env,cwd});
execFileSync(blood, ["build", "--release", "-o", ".local/publisher"], {stdio: "inherit", env});
execFileSync(blood, ["build", "bloodlet", "--release", "--target", "wasm32-unknown-unknown",
  "--emit", "cdylib", "-o", ".local/station.wasm"], {stdio: "inherit", env});
execFileSync(blood, ["build", "directory", "--release", "--target", "wasm32-unknown-unknown",
  "--emit", "cdylib", "-o", "../.local/directory.bin"], {stdio:"inherit",env,cwd:"interface"});
// Only link browser modules into the downloadable Wasm. Keep operator
// configuration and Worker code out of the browser package by construction.
const web=mkdtempSync(".local/web-");
try {
  copyFileSync("../brp/package.blood.in",`${web}/package.blood`);
  for (const part of ["clock","listener","listener_abi","client","engine","receiver","wire","metadata","visuals","player","print","identity","console","editor","browser","document","dom","grid","radio"])
    copyFileSync(`${part}.blood`,`${web}/${part}.blood`);
  execFileSync(blood,["build","bloodlet","--release","--opt","s","--target","wasm32-unknown-unknown",
    "--emit","cdylib","-o","../player.bin"],{stdio:"inherit",env,cwd:web});
} finally {rmSync(web,{recursive:true,force:true});}
copyFileSync("node_modules/@fontsource-variable/manrope/files/manrope-latin-wght-normal.woff2",".local/font.bin");
await build({entryPoints: ["worker/index.ts"], outfile: ".local/worker.mjs",
  bundle: true, format: "esm", external: ["*.wasm", "*.bin"],
  plugins:[{name:"web-host",setup(b) {
    b.onLoad({filter:/\/web\/[^/]+\.js$/},args=>({loader:"text",contents:readFileSync(args.path,"utf8")}));
  }}],
  loader: {".css": "text", ".flac":"binary"}});
