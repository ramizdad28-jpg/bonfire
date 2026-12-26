import { chromium } from "playwright";
import fs from "node:fs/promises";
import assert from "node:assert/strict";
const browser=await chromium.launch({channel:"chrome",args:["--use-fake-device-for-media-stream","--autoplay-policy=no-user-gesture-required"]});
const ctx=await browser.newContext({viewport:{width:1280,height:800},locale:"ru-RU",timezoneId:"UTC",reducedMotion:"reduce"});
const page=await ctx.newPage(),errors=[],external=[];
const root=new URL("../app/ui/",import.meta.url);
const origin="http://127.0.0.1:3100";
page.setDefaultTimeout(5000);
page.on("pageerror",e=>{errors.push(e.message);console.error(e.stack);});
page.on("console",m=>{if(m.type()==="error") console.log("Chrome",m.text().slice(0,200));});
await fs.mkdir("evidence",{recursive:true});
await page.route("**/*",async route=>{
  const url=new URL(route.request().url()),path=url.pathname.slice(1)||"index.html";
  if(url.origin!==origin || !/^(?:cues\/)?[a-z0-9._-]+$/i.test(path)){external.push(url.origin);return route.abort();}
  try{await route.fulfill({path:new URL(path,root).pathname});}catch{await route.abort();}
});
const snap=async(name,log=true)=>{
  await page.screenshot({path:"evidence/"+name+".png",animations:"disabled"});
  if(log){
    const jpg=await page.screenshot({type:"jpeg",quality:72,animations:"disabled"});
    for(const part of jpg.toString("base64").match(/.{1,8000}/g))console.log("SHOT "+name+" "+part);
  }
};
const click=s=>page.locator(s).first().click();
const fill=(s,value)=>page.locator(s).fill(value);
const tab=id=>click('[data-tab="'+id+'"]');
const close=()=>page.keyboard.press("Escape");
const visible=s=>page.locator(s).first().isVisible();
const text=s=>page.locator(s).first().innerText();
async function settings(id) {
  await click("#settingsBtn"); if(id!=="profile")await tab(id);
}
try {
  await page.goto(origin);
  await page.locator("#demo").waitFor();
  await snap("after-login",false);
  await ctx.setOffline(true);
  await click("#helpLogin");
  assert.equal(await page.locator(".faq").count(),4);
  for(const faq of await page.locator(".faq").all())await faq.evaluate(d=>d.open=true);
  assert.match(await text("#sectionBody"),/ms-settings:privacy-microphone/);
  assert.match(await text("#sectionBody"),/WebSocket/);
  await snap("offline-help",false);
  await close();await ctx.setOffline(false);
  await click("#demo");
  await page.locator(".msg").first().waitFor();
  await snap("after-chat",false);
  await click("#call");await page.locator("#callBoard").waitFor();
  assert.equal(await page.locator(".livePeer").count(),3);
  await snap("after-call",false);
  await click("#callMic");
  assert.match(await text("#callMic"),/Включить/);
  await click("#dmList .chan");assert.match(await text("#callLocation"),/После девяти/);
  await click("#callLocation");assert.match(await text("#chanName"),/После девяти/);
  await click("#leaveBtn");
  await click("#micBtn");
  await settings("profile");await snap("after-profile",false);
  await fill("#editName","Временное имя");await close();assert.equal(await text("#meName"),"Ты");
  await settings("profile");
  await fill("#editName","Ника");await fill("#editStatus","До вечера");await fill("#editBio","Люблю рисовать.");
  await click("#editHidden");await click("#saveProfile");
  assert.equal(await text("#meName"),"Ника");
  await settings("voice");await snap("after-settings");
  assert.equal(await text("#testMic"),"Проверить микрофон");
  await tab("sounds");await snap("sound",false);
  await tab("look");assert.equal(await page.locator(".swatch").count(),12);
  await snap("themes",false);
  const themes=["graphite","ocean","forest","sunset","rose","lavender"];
  for(const id of themes){
    await click('.swatch[data-id="'+id+'"]');
    await page.locator("#sectionBody").getByText("Применить",{exact:true}).click();
    await close();
    await page.evaluate(()=>document.querySelector("#toast").classList.add("hidden"));
    assert.equal(await page.getAttribute("html","data-theme"),id);
    await snap("theme-"+id,["rose","ocean"].includes(id));
    await settings("look");
  }
  await close();
  await settings("voice");
  await page.getByText("Показать обрыв связи",{exact:true}).click();
  await ctx.setOffline(true);
  await snap("error",false);
  await click("#helpError");assert.ok(await visible(".faq"));await close();await click("#retry");
  await ctx.setOffline(false);
  await page.reload();await click("#demo");
  assert.equal(await text("#meName"),"Ника");
  assert.equal(await page.getAttribute("html","data-theme"),"lavender");
  await settings("profile");assert.ok(await page.isChecked("#editHidden"));
  assert.equal(await page.inputValue("#editStatus"),"До вечера");
  await close();
  const prior=await page.locator(".msg").count();
  await fill("#msgInput","Тестовая строка");await page.press("#msgInput","Enter");
  assert.equal(await page.locator(".msg").count(),prior+1);
  await fill("#msgInput","Черновик");await click("#dmList .chan");await click("#groupList .chan");
  assert.equal(await page.inputValue("#msgInput"),"Черновик");
  await fill("#filter","несуществующий");assert.ok(await visible("#emptyList"));await fill("#filter","");
  for(const width of [960,840,720]){
    await page.setViewportSize({width,height:560});
    await click("#call");
    const problems=await page.evaluate(()=>["#callBoard",".chat-head","#app",".composer"].filter(s=>{
      const n=document.querySelector(s);return n.scrollWidth>n.clientWidth+2;
    }));
    assert.deepEqual(problems,[]);
    if(width===720)await snap("compact");
    await click("#leaveBtn");
  }
  assert.deepEqual(errors,[]);assert.deepEqual(external,[]);
  console.log("PASS demo, help offline, local profile, 12 themes, call controls, recovery, chat drafts, narrow window");
} catch(e) {
  console.error(e);
  await snap("failure");throw e;
} finally {await browser.close();}
