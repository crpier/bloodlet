import {test} from "node:test";
import assert from "node:assert/strict";
import {chromium} from "playwright-core";
import {fixture} from "../tools/local.mjs";
import {randomBytes} from "node:crypto";

test("Blood/Wasm player automatically decodes a BRP transition and stops", async t => {
  const server = await fixture();
  const browser = await chromium.launch({executablePath:process.env.CHROMIUM || "/usr/bin/chromium",
    args:["--mute-audio"]});
  t.after(async () => {await browser.close(); await server.close();});
  const page = await browser.newPage({viewport:{width:1366,height:900}});
  const errors = [];
  page.on("pageerror",error=>errors.push(error.message));
  await page.addInitScript(() => {
    window.blocks = [];
    const start = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function(at,from,length) {
      const channel = this.buffer.getChannelData(0);
      const power = channel.reduce((n,x)=>n+x*x,0)/channel.length;
      blocks.push({at,length,power});
      return start.call(this,at,from,length);
    };
  });
  await page.goto(`${server.origin}/play/after-hours`,{waitUntil:"domcontentloaded"});
  await page.waitForSelector("#tracks li");
  assert.equal(await page.locator(".controls select").count(),0);
  await page.screenshot({path:".local/desktop.png",fullPage:true});
  const initial = await page.textContent("#title");
  await page.click("#play");
  await page.waitForFunction(title=>document.querySelector("#title").textContent!==title &&
    blocks.length>=5,initial,{timeout:10000});
  const blocks = await page.evaluate(()=>window.blocks);
  assert.ok(blocks.some(b=>b.power>.0001));
  for(let i=1;i<blocks.length;i++) {
    const gap = blocks[i].at-blocks[i-1].at-blocks[i-1].length;
    assert.ok(gap>=-.00001 && gap<.050,`Unexpected gap: ${gap} seconds`);
  }
  assert.equal(await page.getAttribute("audio","src"),null);
  await page.click("#play");
  assert.ok(await page.evaluate(()=>document.querySelector("audio").paused));
  await page.setViewportSize({width:320,height:760});
  assert.equal(await page.locator("#tracks li").count(),3);
  assert.equal(await page.locator("#upcoming li").count(),3);
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  assert.deepEqual(errors,[]);
});

test("protected directory, keyboard switching and live admin disconnect",async t=>{
  const password=randomBytes(16).toString("hex");
  const server=await fixture("",{secrets:{PASS:password}});
  t.after(()=>server.close());
  await server.reload({
    stations:["one","two"].map((id,i)=>({id,name:`Radio ${i+1}`,epoch_ms:1767225600000,
      files:[server.files[i]],access:"restricted"})),
    users:[{name:"operator",secret:"PASS"}],
    roles:[{name:"host",permissions:["listen","monitor","disconnect","manage"]}],
    grants:[{user:"operator",role:"host",server:true}]
  });
  const browser=await chromium.launch({executablePath:process.env.CHROMIUM||"/usr/bin/chromium",args:["--mute-audio"]});
  t.after(()=>browser.close());
  const context=await browser.newContext({httpCredentials:{username:"operator",password}});
  const page=await context.newPage();
  page.setDefaultTimeout(7500);
  const errors=[];
  page.on("pageerror",error=>errors.push(error.message));
  await page.goto(server.origin,{waitUntil:"domcontentloaded"});
  await page.waitForSelector("#stations a img[src]");
  assert.equal(await page.locator("#stations a").count(),2);
  await page.click("a[href='/play/one']");
  await page.waitForSelector("#tracks li");
  await page.waitForFunction(()=>document.querySelector("audio").currentTime>.25);
  await page.evaluate(()=>window.media=document.querySelector("audio"));
  await page.focus("#station");
  await page.keyboard.press("ArrowDown");
  await page.waitForURL("**/play/two",{waitUntil:"domcontentloaded"});
  assert.ok(await page.evaluate(()=>!media.paused && media.src.endsWith("/one.mp3")));
  await page.getByRole("button",{name:"Tune in"}).press("Enter");
  await page.waitForFunction(()=>media.currentTime>.25 && media.src.endsWith("/two.mp3"));
  assert.ok(await page.evaluate(()=>window.media===document.querySelector("audio")));
  const consolePage=await context.newPage();
  consolePage.setDefaultTimeout(7500);
  await consolePage.goto(server.origin+"/admin",{waitUntil:"domcontentloaded"});
  await consolePage.fill("[name=username]","operator");
  await consolePage.fill("[name=password]",password);
  const dashboard=consolePage.waitForResponse(r=>r.url().endsWith("/admin/api/admin/dashboard"));
  await consolePage.click("button[type=submit]");
  await consolePage.waitForSelector("#sessions button");
  const view=await (await dashboard).json();
  assert.equal(view.totals.active,view.sessions.length);
  assert.equal(view.stations.find(s=>s.id==="two").active,1);
  assert.equal(view.sessions.some(s=>"through" in s || "state" in s),false);
  assert.match(await consolePage.textContent("#sessions"),/operator · two/);
  const stopped=consolePage.waitForResponse(r=>r.request().method()==="DELETE");
  await consolePage.locator("#sessions li",{hasText:"operator · two"}).getByRole("button").click();
  assert.equal((await stopped).status(),200);
  await consolePage.waitForSelector("#sessions :text('No active listeners')").catch(async e=>{
    throw Error(`${e}: ${await consolePage.textContent("#sessions")} ${await consolePage.textContent("#notice")}`);
  });
  assert.deepEqual(errors,[]);
});

test("cached listener and separate admin login, credential edits, revocation and logout",async t=>{
  const pw=randomBytes(16).toString("hex"),admin=randomBytes(16).toString("hex");
  const server=await fixture("",{secrets:{PASS:pw,ADMIN:admin},privateOnly:true,resume:true});
  t.after(()=>server.close());
  const config={
    stations:[{id:"one",name:"One",epoch_ms:1767225600000,files:[server.files[0]]}],
    users:[{name:"listener",secret:"PASS"},{name:"admin",secret:"ADMIN"}],
    roles:[{name:"listener",permissions:["listen"]},{name:"operator",permissions:["monitor","manage"]}],
    grants:[{user:"listener",role:"listener",stations:["one"]},{user:"admin",role:"operator",server:true}]
  };
  await server.reload(config);
  const browser=await chromium.launch({executablePath:process.env.CHROMIUM||"/usr/bin/chromium",args:["--mute-audio"]});
  t.after(()=>browser.close());
  const context=await browser.newContext({httpCredentials:{origin:server.origin,username:"listener",password:pw}});
  const page=await context.newPage();
  page.setDefaultTimeout(7500);
  const errors=[];
  page.on("pageerror",error=>errors.push(error.message));
  await page.goto(server.origin);
  await page.waitForSelector("#stations a");
  assert.equal(await page.locator("a[href='/admin']").count(),0);
  await page.click("#stations a");
  await page.waitForSelector("#station-name");
  assert.equal(await page.locator("a[href='/admin']").count(),0);
  await page.goto(server.origin+"/admin");
  const signIn=async(name,password)=>{
    await page.fill("[name=username]",name);
    await page.fill("[name=password]",password);
    await page.click("button[type=submit]");
  };
  await signIn("listener",pw);
  await page.waitForSelector("form [role=alert]");
  await signIn("admin",admin);
  await page.waitForSelector("#users li");
  const browserName=()=>page.evaluate(async()=>(await (await fetch("/api/me")).json()).name);
  assert.equal(await browserName(),"listener");
  const probe=async(name,password,path="/api/stations")=>(await fetch(server.origin+path,{
    headers:{Authorization:"Basic "+Buffer.from(`${name}:${password}`).toString("base64")}
  })).status;
  const edit=async(id,name,password)=>{
    await page.locator("#users li",{hasText:id}).getByText("Edit login").click();
    await page.fill("#edit-name",name);
    await page.fill("#edit-password",password);
    await page.fill("#confirm-password",password);
    await page.click("#save-login");
  };
  const next="Voilà: "+randomBytes(12).toString("hex");
  await page.locator("#users li",{hasText:"listener"}).getByText("Edit login").click();
  await page.fill("#edit-password",next);
  await page.click("#save-login");
  assert.match(await page.textContent("#edit-error"),/match/);
  await page.keyboard.press("Escape");
  await page.waitForSelector("#login-dialog",{state:"hidden"});
  await edit("listener","admin",next);
  await page.waitForSelector("#edit-error:not(:empty)");
  await page.click("#cancel-login");
  await edit("listener","New.Listener",next);
  await page.waitForSelector("#notice:not(:empty)");
  assert.equal(await probe("listener",pw),401);
  assert.equal(await probe("New.Listener",next),200);
  assert.equal(await probe("New.Listener",next,"/api/admin/users"),403);
  const updated=randomBytes(12).toString("hex");
  await edit("admin","operator",updated);
  await page.waitForSelector("[name=username]");
  assert.equal(await probe("admin",admin,"/api/admin/users"),401);
  await signIn("operator",updated);
  await page.waitForSelector("#users li");
  await page.click("#logout button");
  await page.waitForSelector("[name=username]");
  assert.equal(await page.evaluate(async()=>(await fetch("/admin/api/admin/users")).status),401);
  await server.reload(config);
  assert.equal(await probe("New.Listener",next),200);
  assert.equal(await probe("operator",updated,"/api/admin/users"),200);
  assert.deepEqual(errors,[]);
});

test("a slow first tune stays in view and can be cancelled before the player loads",async t=>{
  const server=await fixture("",{secrets:{}});
  t.after(()=>server.close());
  await server.reload({stations:Array.from({length:7},(_,i)=>({
    id:"fm"+i,name:"Radio "+i,epoch_ms:1767225600000,files:[server.files[i%3]],access:"public"
  }))});
  const browser=await chromium.launch({executablePath:process.env.CHROMIUM||"/usr/bin/chromium",
    chromiumSandbox:true,ignoreDefaultArgs:["--enable-unsafe-swiftshader"],args:["--use-angle=vulkan","--mute-audio"]});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:320,height:560}});
  page.setDefaultTimeout(7500);
  const errors=[];
  page.on("pageerror",error=>errors.push(error.message));
  const gate=Promise.withResolvers();
  await page.route("**/directory.wasm",async route=>{await gate.promise;await route.continue();});
  try {
    await page.goto(server.origin,{waitUntil:"domcontentloaded"});
    const cards=page.locator("#stations a"),last=cards.last();
    await last.click();
    await page.waitForFunction(()=>document.querySelector("audio").currentTime>.1);
    const box=await last.boundingBox();
    assert.ok(box.y>=0 && box.y+box.height<=560,"keep the pending station visible");
    assert.match(await last.innerText(),/Cancel/);
    await cards.nth(5).click();
    assert.doesNotMatch(await last.innerText(),/Cancel/);
    await page.getByRole("link",{name:/Radio 5.*Cancel/}).press("Enter");
    await page.waitForURL(server.origin+"/");
    assert.equal(await page.getAttribute("audio","src"),null);
    assert.doesNotMatch(await page.innerText("#stations"),/Cancel/);
    await last.click();
  } finally {gate.resolve();}
  await page.waitForSelector("#play.active");
  assert.equal(await page.textContent("#station-name"),"Radio 6");
  assert.equal(await page.evaluate(()=>scrollY),0);
  await page.goBack();
  await page.waitForSelector(".compact #play.active");
  assert.doesNotMatch(await page.innerText("#stations"),/Cancel/);
  assert.deepEqual(errors,[]);
});
