// GitHub-hosted CI. Verify the unpacked single HTML and, separately, WebView2.
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { spawn,execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
const windows=process.argv[2]==="windows";
const html=pathToFileURL(resolve("target/preview11/Zareg-Preview.html")).href;
const errors=[],requests=[];
let browser,ctx,page,child;
try{
  if(windows) {
    if(process.env.RUNNER_ENVIRONMENT!=="github-hosted"||process.platform!=="win32")throw Error("Windows smoke test requires a hosted Windows runner");
    child=spawn(resolve("target/preview11/portable/Zareg Preview.exe"),[],{windowsHide:true,env:{...process.env,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:"--remote-debugging-port=9387 --disable-gpu --force-renderer-accessibility",
      WEBVIEW2_USER_DATA_FOLDER:resolve("target/preview11/test-profile")}});
    child.stderr.on("data",b=>console.log(b.toString().slice(0,200)));
    let last;
    for(let i=0;i<55;i++){
      if(child.exitCode!==null)throw Error("Preview exited during startup "+child.exitCode);
      try{browser=await chromium.connectOverCDP("http://127.0.0.1:9387",{timeout:2500});break;}catch(e){last=e.message;await delay(400);}
    }
    if(!browser)console.log(execFileSync("pwsh",["-NoProfile","-File","tools/inspect-preview.ps1",String(child.pid)],{encoding:"utf8",timeout:12000,windowsHide:true}));
    assert.ok(browser,"WebView2 debugger not available "+last?.slice(0,200));
    ctx=browser.contexts()[0];
    for(let i=0;i<30 && !page;i++){
      page=ctx.pages().find(p=>p.url().includes("tauri.localhost"));
      if(!page)await delay(400);
    }
    assert.ok(page,"No app document "+ctx.pages().map(p=>p.url().slice(0,70)));
  } else {
    browser=await chromium.launch({channel:"chrome",args:["--autoplay-policy=no-user-gesture-required","--use-fake-device-for-media-stream"]});
    ctx=await browser.newContext({offline:true,viewport:{width:1280,height:800}});
    page=await ctx.newPage();
  }
  page.setDefaultTimeout(7500);
  page.on("pageerror",err=>{errors.push(err.message);console.error(err.message);});
  page.on("request",r=>{
    const url=new URL(r.url());
    if(["http:","https:","wss:","ws:"].includes(url.protocol)&&!["tauri.localhost","ipc.localhost"].includes(url.hostname))requests.push(url.origin);
  });
  if(!windows)await page.goto(html);
  await page.waitForSelector("#demo");
  assert.ok(await page.locator("html[data-preview]").count());
  assert.equal(await page.locator("#loginKey").count(),0);
  if(windows)await ctx.setOffline(true);
  await mkdir("evidence",{recursive:true});
  await page.screenshot({path:"evidence/"+(windows?"windows-start":"html-start")+".png",animations:"disabled"});
  await page.click("#helpLogin");
  await page.waitForSelector(".faq");
  assert.equal(await page.locator(".faq").count(),4);
  for(const node of await page.locator(".faq").all())await node.evaluate(d=>d.open=true);
  const faq=await page.innerText("#sectionBody");
  for(const word of ["HTTPS","WebSocket","микрофон","WebView2","ms-settings:privacy-microphone"])assert.ok(faq.includes(word),word);
  await page.keyboard.press("Escape");
  await page.click("#demo");
  await page.waitForSelector(".msg");
  await page.click("#call");await page.click("#callMic");
  assert.match(await page.innerText("#callMic"),/Включить/);
  await page.click("#leaveBtn");
  await page.fill("#msgInput","Текст офлайн");await page.press("#msgInput","Enter");
  await page.getByText("Текст офлайн",{exact:false}).last().waitFor();
  await page.click("#settingsBtn");
  await page.click('[data-tab="voice"]');
  if(windows){
    assert.match(await page.innerText("#resetMic"),/Сбросить/);
    const command=await page.evaluate(()=>window.__TAURI__.core.invoke("version"));
    assert.match(command,/Preview/);
  }
  await page.getByText("Показать обрыв связи",{exact:true}).click();
  await page.click("#helpError");await page.waitForSelector(".faq");
  await page.keyboard.press("Escape");await page.click("#retry");
  await page.click("#settingsBtn");await page.click('[data-tab="look"]');
  await page.click('[data-id="ocean"]');
  await page.locator("#sectionBody").getByText("Применить",{exact:true}).click();
  await page.keyboard.press("Escape");
  await page.evaluate(()=>document.querySelector("#toast").classList.add("hidden"));
  await mkdir("evidence",{recursive:true});
  await page.screenshot({path:"evidence/"+(windows?"windows-webview2":"packed-offline")+".png",animations:"disabled"});
  if(!windows){
    const events=await page.evaluate(async()=>{
      const starts=[];
      const original=AudioBufferSourceNode.prototype.start;
      AudioBufferSourceNode.prototype.start=function(...args){starts.push(this.buffer?.duration);return original.apply(this,args);};
      const tap=selector=>document.querySelector(selector).click();
      tap("#settingsBtn");tap('[data-tab="sounds"]');
      const buttons=[...document.querySelectorAll("#sectionBody button")].filter(b=>b.textContent.includes("Входящий")||b.textContent.includes("Исходящий")||b.title?.includes("Прослушать")||b.getAttribute("aria-label")?.startsWith("Прослушать"));
      for(const b of buttons){b.click();await new Promise(r=>setTimeout(r,200));}
      return starts;
    });
    assert.ok(events.length>=9,JSON.stringify(events));
    console.log("Offline Web Audio starts",events);
    await page.reload();await page.click("#demo");
    assert.equal(await page.getAttribute("html","data-theme"),"ocean");
  }
  assert.deepEqual(errors,[]);assert.deepEqual(requests,[]);
  console.log("PASS",windows?"Windows WebView2":"offline HTML","FAQ, call UI, mute, send, recovery and theme",await page.evaluate(()=>navigator.userAgent));
} catch(e) {
  console.error(e);
  if(page){
    console.log((await page.locator("body").innerText().catch(()=>"")).slice(0,600));
    await mkdir("evidence",{recursive:true});
    await page.screenshot({path:"evidence/packaging-error.png"}).catch(()=>{});
  }
  throw e;
} finally {
  if(browser)await browser.close().catch(()=>{});
  if(child)child.kill();
}
