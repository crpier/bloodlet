import { Miniflare } from "miniflare";
import { readFile } from "node:fs/promises";
import { once } from "node:events";

// Only generated lab tones enter this disposable, loopback-only bucket.
const dir = process.argv[2];
const catalog = await readFile(`${dir}/catalog.json`, "utf8");
const mf = new Miniflare({
  host: "127.0.0.1", port: 0, compatibilityDate: "2026-07-01",
  modules: [
    {type: "ESModule", path: "worker.mjs", contents: await readFile("worker.mjs", "utf8")},
    {type: "CompiledWasm", path: "clock.wasm", contents: await readFile(`${dir}/clock.wasm`)}
  ],
  bindings: {CATALOG: catalog, INITIAL_MS: Number(process.env.LAB_INITIAL), HORIZON_MS: Number(process.env.LAB_HORIZON),
             REPLAY: process.env.LAB_REPLAY !== "0",
             LISTENER: process.env.LAB_LISTENER,
             SOURCE: process.env.LAB_SOURCE},
  r2Buckets: ["AUDIO"], durableObjects: {STATION: "Station"},
  cache: false
});
try {
  const bucket = await mf.getR2Bucket("AUDIO");
  for (const track of JSON.parse(catalog))
    await bucket.put(track.id, await readFile(`${dir}/${track.id}`));
  console.log((await mf.ready).origin);
  process.stdin.resume();
  await once(process.stdin, "end");
} finally {
  await mf.dispose();
}
