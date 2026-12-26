// GitHub-hosted CI. Verify the self-contained HTML before any initial connection.
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
const html=pathToFileURL(resolve("target/preview11/Zareg-Preview.html")).href;
const errors=[],requests=[];
let browser,ctx,page;
try{
  browser=await chromium.launch({channel:"chrome",args:["--autoplay-policy=no-user-gesture-required","--use-fake-device-for-media-stream"]});
  ctx=await browser.newContext({offline:true,viewport:{width:1280,height:800}});
  page=await ctx.newPage();
  page.setDefaultTimeout(7500);
  page.on("pageerror",err=>{errors.push(err.message);console.error(err.message);});
  page.on("request",r=>{
    const url=new URL(r.url());
    if(["http:","https:","wss:","ws:"].includes(url.protocol)&&!["tauri.localhost","ipc.localhost"].includes(url.hostname))requests.push(url.origin);
  });
  await page.goto(html);
  await page.waitForSelector("#demo");
  assert.ok(await page.locator("html[data-preview]").count());
  assert.equal(await page.locator("#loginKey").count(),0);
  await mkdir("evidence",{recursive:true});
  await page.screenshot({path:"evidence/html-start.png",animations:"disabled"});
  await page.click("#helpLogin");
  await page.waitForSelector(".faq");
  assert.equal(await page.locator(".faq").count(),4);
  for(const node of await page.locator(".faq").all())await node.evaluate(d=>d.open=true);
  const faq=await page.innerText("#sectionBody");
  for(const word of ["HTTPS","WebSocket","микрофон","WebView2","ms-settings:privacy-microphone"])assert.ok(faq.includes(word),word);
  await page.keyboard.press("Escape");
  await page.getByText("Пройти первую настройку",{exact:true}).click();
  await page.click("#helpSetup");
  assert.match(await page.innerText(".faq[open]"),/запретил доступ/);
  await page.keyboard.press("Escape");
  await page.fill("#setupName","Даша");await page.fill("#setupHandle","d.");
  await page.click("#setupForm [type=submit]");
  assert.match(await page.innerText("#setupError"),/Ник/);
  await page.fill("#setupHandle","daria_offline");await page.click("#setupForm [type=submit]");
  await page.waitForSelector(".msg");
  assert.equal(await page.innerText("#meName"),"Даша");
  await page.reload();await page.click("#demo");
  assert.equal(await page.innerText("#meName"),"Даша");
  console.log("PASS completely offline setup, inline error and profile on reload");
  await page.waitForSelector(".msg");
  await page.click("#call");await page.click("#callMic");
  assert.match(await page.innerText("#callMic"),/Включить/);
  await page.click("#leaveBtn");
  await page.fill("#msgInput","Текст офлайн");await page.press("#msgInput","Enter");
  await page.getByText("Текст офлайн",{exact:false}).last().waitFor();
  await page.click("#settingsBtn");
  await page.click('[data-tab="voice"]');
  await page.getByText("Показать обрыв связи",{exact:true}).click();
  await page.click("#helpError");await page.waitForSelector(".faq");
  await page.keyboard.press("Escape");await page.click("#retry");
  await page.click("#settingsBtn");await page.click('[data-tab="look"]');
  await page.click('[data-id="ocean"]');
  await page.locator("#sectionBody").getByText("Применить",{exact:true}).click();
  await page.keyboard.press("Escape");
  await page.evaluate(()=>document.querySelector("#toast").classList.add("hidden"));
  await mkdir("evidence",{recursive:true});
  await page.screenshot({path:"evidence/packed-offline.png",animations:"disabled"});
  {
    const events=await page.evaluate(async()=>{
      const starts=[],effects=[];
      const original=AudioBufferSourceNode.prototype.start;
      AudioBufferSourceNode.prototype.start=function(...args){starts.push(this.buffer?.duration);return original.apply(this,args);};
      const signal=OscillatorNode.prototype.start;
      OscillatorNode.prototype.start=function(...args){effects.push(this.frequency.value);return signal.apply(this,args);};
      const tap=selector=>document.querySelector(selector).click();
      tap("#settingsBtn");tap('[data-tab="sounds"]');
      const buttons=[...document.querySelectorAll("#sectionBody button")].filter(b=>b.textContent.includes("Входящий")||b.textContent.includes("Исходящий")||b.title?.includes("Прослушать")||b.getAttribute("aria-label")?.startsWith("Прослушать"));
      const triggered=[];
      for(const b of buttons){
        const before=starts.length+effects.length;
        b.click();await new Promise(r=>setTimeout(r,220));
        if(starts.length+effects.length>before)triggered.push(b.getAttribute("aria-label")||b.innerText);
      }
      return {triggered,starts,oscillators:effects.length};
    });
    assert.equal(events.starts.length,2,JSON.stringify(events));
    assert.equal(events.triggered.length,10,JSON.stringify(events));
    assert.ok(events.oscillators>=16);
    console.log("Offline Web Audio starts",events);
    await page.reload();await page.click("#demo");
    assert.equal(await page.getAttribute("html","data-theme"),"ocean");
  }
  assert.deepEqual(errors,[]);assert.deepEqual(requests,[]);
  console.log("PASS","offline HTML","FAQ, call UI, mute, send, recovery and theme",await page.evaluate(()=>navigator.userAgent));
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
}
