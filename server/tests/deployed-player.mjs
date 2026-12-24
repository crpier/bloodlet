// Verify the player served by the coordinator, which can remain on the
// previous version for a few minutes after the Worker rollout completes.
import {test} from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {stagingOrigin} from "./staging-origin.mjs";

test("authenticated listener page and assets match the local build",async()=>{
  const origin=stagingOrigin();
  const login="listener";
  const password=process.env.STAGING_LISTENER;
  assert.ok(login && password,"Supply the current listener credentials");
  const headers={Authorization:"Basic "+Buffer.from(`${login}:${password}`).toString("base64")};
  async function get(path) {
    const r=await fetch(origin+path,{headers,redirect:"error",cache:"no-store",signal:AbortSignal.timeout(15000)});
    assert.equal(r.status,200,path);
    assert.match(r.headers.get("cache-control"),/no-store/);
    return Buffer.from(await r.arrayBuffer());
  }
  const page=(await get("/")).toString();
  assert.ok(page.includes('id="drop-icon"') && page.includes('id="listening"'),"Old player markup");
  assert.ok(!page.includes('id="live"'),"The deployed player still includes the LIVE badge");
  // The Blood layout is compiled into both the served HTML and player.wasm.
  for (const [path,file] of [
    ["/player.wasm",".local/player.bin"],["/directory.wasm",".local/directory.bin"],
    ["/player.js","web/player.js"],["/player.css","web/player.css"],
    ["/brp.js","web/brp.js"],["/media-session.flac","web/media-session.flac"]
  ]) {
    const expected=await readFile(file);
    assert.ok((await get(path)).equals(expected),`Different build served at ${path}`);
  }
});
