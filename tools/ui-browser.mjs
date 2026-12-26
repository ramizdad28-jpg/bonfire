import { inspectContrast,checkContrast } from "./contrast.mjs";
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
  if(log&&name==="failure"){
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
  await snap("after-login");
  await ctx.setOffline(true);
  await click("#helpLogin");
  assert.equal(await page.locator(".faq").count(),4);
  for(const faq of await page.locator(".faq").all())await faq.evaluate(d=>d.open=true);
  assert.match(await text("#sectionBody"),/ms-settings:privacy-microphone/);
  assert.match(await text("#sectionBody"),/WebSocket/);
  await snap("offline-help");
  await close();await ctx.setOffline(false);
  await click("#demo");
  await page.locator(".msg").first().waitFor();
  await snap("after-chat");
  await click("#call");await page.locator("#callBoard").waitFor();
  assert.equal(await page.locator(".livePeer").count(),3);
  await snap("after-call");
  await click("#callMic");
  assert.match(await text("#callMic"),/Включить/);
  await click("#dmList .chan");assert.match(await text("#callLocation"),/После девяти/);
  assert.equal(await visible("#goToCall"),true);await click("#goToCall");assert.match(await text("#chanName"),/После девяти/);
  await click("#leaveBtn");
  await click("#micBtn");
  await settings("profile");await snap("after-profile");
  await fill("#editName","Временное имя");await close();assert.equal(await text("#meName"),"Ты");
  await settings("profile");
  await fill("#editName","Ника");await fill("#editStatus","До вечера");await fill("#editBio","Люблю рисовать.");
  await click("#editHidden");await click("#saveProfile");
  assert.equal(await text("#meName"),"Ника");
  await settings("voice");await page.waitForFunction(()=>!document.querySelector("#audioInput").selectedOptions[0].textContent.startsWith("Ищем"));
  await page.evaluate(()=>document.querySelector("#toast").classList.add("hidden"));await snap("after-settings");
  assert.equal(await text("#testMic"),"Проверить микрофон");
  await tab("sounds");await snap("sound");
  await tab("look");assert.equal(await page.locator(".swatch").count(),12);
  await snap("themes",false);
  const ratios=[];
  for(const id of ["midnight","glass","aurora","light","oled","custom"]){
    await click('.swatch[data-id="'+id+'"]');
    assert.equal(await page.getAttribute("html","data-theme"),id);
  }
  await close();assert.equal(await page.getAttribute("html","data-theme"),"graphite");
  await settings("look");
  const themes=["graphite","ocean","forest","sunset","rose","lavender"];
  for(const id of themes){
    await click('.swatch[data-id="'+id+'"]');
    await page.locator("#sectionBody").getByText("Применить",{exact:true}).click();
    await close();
    await page.evaluate(()=>document.querySelector("#toast").classList.add("hidden"));
    assert.equal(await page.getAttribute("html","data-theme"),id);
    await page.mouse.move(1,1);
    await snap("theme-"+id);
    const inspect=(screen,list)=>inspectContrast(page,id,screen,list,ratios);
    await inspect("chat",["#chanName","#chanSubtitle","#call",".chan.active strong",".chan.active small",".chan.active time",".msg.own .text",".msg:not(.own) .text",".msg:not(.own) .who",".msg.own .stamp",".msg:not(.own) .stamp",".msg .quote","#msgInput::placeholder"]);
    await click("#call");
    await page.locator("#callBoard").waitFor();
    await snap("call-"+id,false);
    await inspect("call",["#callHint","#callLocation",".livePeer strong",".livePeer small",".livePeer.silent small","#callMic","#shareBtn","#leaveBtn"]);
    await settings("profile");
    await inspect("profile",["#currentTab",".tab[aria-current=true]",".profileStage strong",".bioPreview p","#editName","#editStatus","#editBio","#saveProfile"]);
    await tab("voice");
    await snap("settings-"+id,false);
    await inspect("settings",["#currentTab",".tab[aria-current=true]","#audioInput","#audioOutput","#micHelp","#networkStatus",".seg .pill.on"]);
    await page.getByText("Показать обрыв связи",{exact:true}).click();
    await snap("error-"+id,false);
    await inspect("error",["#recoveryTitle","#recoveryDetail","#retry","#abandon","#helpError"]);
    await click("#retry");await page.locator("#callBoard").waitFor();
    assert.equal(await page.locator(".livePeer").count(),3);
    await click("#leaveBtn");
    await settings("look");
  }
  await fs.writeFile("evidence/contrast.json",JSON.stringify(ratios,null,2));
  checkContrast(ratios);
  await close();
  await settings("voice");
  await page.getByText("Показать обрыв связи",{exact:true}).click();
  await ctx.setOffline(true);
  await snap("error");
  await click("#dmList .chan");assert.ok(await page.isDisabled("#call"));
  await click("#helpError");assert.ok(await visible(".faq"));await close();await click("#retry");
  await ctx.setOffline(false);
  assert.ok(await page.isEnabled("#call"));assert.doesNotMatch(await text("#chanSubtitle"),/неизвестен/);
  assert.doesNotMatch(await text("#messages"),/Не удалось получить историю/);
  await page.reload();await click("#demo");
  assert.equal(await text("#meName"),"Ника");
  assert.equal(await page.getAttribute("html","data-theme"),"lavender");
  await settings("profile");assert.ok(await page.isChecked("#editHidden"));
  assert.equal(await page.inputValue("#editStatus"),"До вечера");
  await close();
  await settings("voice");
  await page.getByText("Копия переписки",{exact:true}).click();
  assert.equal(await page.getByText("Очистить снимки",{exact:true}).count(),0);
  await close();
  await settings("profile");
  const photo=async()=>{
    const [chooser]=await Promise.all([page.waitForEvent("filechooser"),page.getByText("Изменить аватар",{exact:true}).click()]);
    await chooser.setFiles(new URL("zareg.png",root).pathname);
    await page.locator("#avatarCrop[open]").waitFor();
  };
  await photo();await close();
  assert.ok(await visible("#editName"));
  await photo();await click("#cropMore");await click("#cropMore");
  assert.equal(await page.inputValue("#cropZoom"),"120");
  await page.press("#cropStage","Shift+ArrowLeft");
  await snap("avatar-crop");
  await click("#cropApply");await page.locator(".identity img").waitFor();
  await fill("#editName","Александра-Виктория Мир");
  await click("#saveProfile");
  await page.locator("#modal").waitFor({state:"hidden"});
  await page.locator("#meAvatar img").waitFor();
  await page.reload();await click("#demo");
  await page.waitForFunction(()=>document.querySelector("#meAvatar img")?.naturalWidth===320);
  assert.equal(await text("#meName"),"Александра-Виктория Мир");
  await settings("voice");
  await ctx.grantPermissions([],{origin});
  await click("#testMic");
  await page.waitForFunction(()=>document.querySelector("#micHelp")?.textContent.includes("Доступ закрыт"));
  await click("#resetMic");
  assert.match(await text(".faq[open]"),/запретил доступ/);
  await tab("voice");
  await ctx.grantPermissions(["microphone"],{origin});
  await click("#testMic");
  await page.waitForFunction(()=>document.querySelector("#testMic")?.textContent==="Остановить проверку");
  await click("#testMic");assert.match(await text("#micHelp"),/завершена/);
  await tab("sounds");
  const stopped=await page.evaluate(async()=>{
    let started=0,stops=0;
    const start=OscillatorNode.prototype.start,stop=OscillatorNode.prototype.stop;
    OscillatorNode.prototype.start=function(...args){started++;return start.apply(this,args);};
    OscillatorNode.prototype.stop=function(...args){if(args.length===0)stops++;return stop.apply(this,args);};
    try{
      const slider=document.querySelector('[aria-label="Громкость звуков"]');
      const set=value=>{slider.value=value;slider.dispatchEvent(new Event("input",{bubbles:true}));};
      const button=document.querySelector('[aria-label="Прослушать · Подключение"]');
      const prior=slider.value;
      button.click();
      for(let i=0;i<80&&started===0;i++)await new Promise(r=>setTimeout(r,10));
      set("0");
      const atZero=started;
      button.click();await new Promise(r=>setTimeout(r,90));
      set(prior);
      return {atZero,started,stops};
    }finally{OscillatorNode.prototype.start=start;OscillatorNode.prototype.stop=stop;}
  });
  assert.equal(stopped.atZero,6);assert.equal(stopped.started,6);assert.equal(stopped.stops,6);
  console.log("PASS master volume zero stops all active cue oscillators and blocks another preview");
  await page.getByText("Включить звуки приложения и звонков",{exact:true}).click();
  await close();
  await page.reload();await click("#demo");
  await settings("sounds");assert.equal(await page.locator("#sectionBody .check input").first().isChecked(),false);
  await close();
  console.log("PASS archive isolation, avatar cancel, crop and reload, microphone denied -> FAQ -> granted, sounds persisted");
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
    if(width===720){
      await snap("compact");
      await click("#connection");
      await page.getByText("Показать обрыв связи",{exact:true}).click();
      await snap("compact-error");await click("#abandon");
      assert.equal(await visible("#recovery"),false);
      assert.equal(await visible("#callBoard"),false);
      continue;
    }
    await click("#leaveBtn");
  }
  assert.deepEqual(errors,[]);assert.deepEqual(external,[]);
  console.log("PASS demo, help offline, local profile, 12 themes, call controls, recovery, chat drafts, narrow window");
} catch(e) {
  console.error(e);
  await snap("failure");throw e;
} finally {await browser.close();}
