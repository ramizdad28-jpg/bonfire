// Mixed clients on the unmodified v1.0 Hub. The second profile is then upgraded in place.
import assert from "node:assert/strict";
import {chromium} from "playwright";
import {fileURLToPath} from "node:url";
import {serverFixture} from "./loopback-server.mjs";
import {one,two} from "./hub-fixture.mjs";
import {makeTestSFU,testShell} from "./rtc-fixture.mjs";
const fixture=await serverFixture({legacy:true}),{hub,sql,a,b,origin}=fixture;
const browser=await chromium.launch({channel:"chrome",args:["--autoplay-policy=no-user-gesture-required","--disable-background-timer-throttling","--disable-renderer-backgrounding"]});
const errors=await makeTestSFU(browser),pages=[];
let original=true,uploads=0;
const originalFiles=new URL("../.original/app/ui/",import.meta.url);
const avatar="/media/"+"a".repeat(24)+".webp";
async function profile(id,key,name,handle){
  const ctx=await browser.newContext({viewport:{width:1280,height:800},ignoreHTTPSErrors:true,reducedMotion:"reduce",locale:"ru-RU"});
  await ctx.route("**/*",route=>{
    const url=new URL(route.request().url()),path=url.pathname.slice(1)||"index.html";
    if(url.origin!==origin){errors.push("unexpected request");return route.abort();}
    if(original && id===2 && /^[a-z0-9._-]+\.(js|css|html|wav|png)$/i.test(path)){
      return route.fulfill({path:fileURLToPath(new URL(path,originalFiles))});
    }
    return route.continue();
  });
  const p=await ctx.newPage();pages.push(p);
  p.setDefaultTimeout(13000);
  p.on("pageerror",e=>errors.push(e.message));
  p.on("websocket",s=>{if(s.url()!==origin.replace("https:","wss:")+"/api/ws")errors.push("unexpected WS");});
  await p.addInitScript(testShell,{hz:440*id,account:id});
  await p.goto(origin+"/");
  assert.ok(await p.getByRole("button",{name:id===2?"Зайти":"Войти",exact:true}).isVisible());
  await p.fill("#loginKey",key);await p.click("#loginForm [type=submit]");
  await p.fill("#setupName",name);await p.fill("#setupHandle",handle);
  if(id===2)await p.uncheck("#firstGame");
  if(id===1){
    const [chooser]=await Promise.all([p.waitForEvent("filechooser"),p.click("#firstPic")]);
    await chooser.setFiles(fileURLToPath(new URL("../app/ui/zareg.png",import.meta.url)));
    await p.click("#cropMore");await p.click("#cropApply");await p.locator("#firstPic img").waitFor();
    await p.route("**/api/upload",async route=>{
      const data=route.request().postDataBuffer();uploads++;
      assert.ok(data.length>100 && data.length<=524288);
      assert.equal(data.subarray(8,12).toString(),"WEBP");
      sql.exec("INSERT INTO files VALUES (?,?,?,?)",avatar,a.id,data.length,"test");
      await p.evaluate(({path,image})=>{
        const invoke=window.__TAURI__.core.invoke;
        window.__TAURI__.core.invoke=(cmd,args)=>cmd==="media_bytes"&&args.path===path?Promise.resolve(image):invoke(cmd,args);
      },{path:avatar,image:data.toString("base64")});
      return route.fulfill({status:200,json:{url:avatar}});
    });
  }
  await p.click("#setupForm [type=submit]");await p.locator("#setup").waitFor({state:"hidden"});
  return p;
}
const say=async(p,t)=>{await p.fill("#msgInput",t);await p.press("#msgInput","Enter");};
const read=(p,t)=>p.locator(".msg .text").filter({hasText:t}).first().waitFor();
const sound=(p,hz)=>p.waitForFunction(h=>{const s=window.spectrum();return s.live&&s.db>-55&&Math.abs(h-s.hz)<80;},hz);
try{
  const A=await profile(1,one,"Аня","anya_test");
  await A.waitForFunction(()=>document.querySelector(".identity img")?.naturalWidth===320);
  assert.equal(await A.inputValue("#editName"),"Аня");assert.equal(await A.inputValue("#editHandle"),"anya_test");
  await A.fill("#editBio","Проверка старого сервера");await A.check("#editHidden");
  let asked;
  A.once("dialog",d=>{asked=d.message();d.dismiss();});
  await A.click("#saveProfile");assert.match(asked,/скрыт вне звонка/);
  assert.equal(uploads,0);assert.ok(await A.isVisible("#editBio"));
  assert.equal(sql.exec("SELECT COUNT(*) n FROM cards WHERE uid=?",a.id).one().n,0);
  A.once("dialog",d=>d.accept());await A.click("#saveProfile");
  await A.locator("#modal").waitFor({state:"hidden"});
  assert.equal(uploads,1);
  assert.equal(sql.exec("SELECT hidden FROM cards WHERE uid=?",a.id).one().hidden,1);
  await A.waitForFunction(()=>document.querySelector("#meAvatar img")?.naturalWidth===320);
  const B=await profile(2,two,"Олег","oleg_test");
  const shared=hub.usersList(b.id).find(u=>u.id===a.id);
  assert.equal(shared.bio,"Проверка старого сервера");assert.equal(shared.pic,avatar);
  assert.equal(hub.presenceFor(b.id)[a.id],undefined);
  console.log("PASS legacy server first photo survives crop and dismissal, confirmed upload only, hidden presence and bio");
  await A.click("#settingsBtn");await A.uncheck("#editHidden");
  A.once("dialog",d=>{asked=d.message();d.accept();});
  await A.click("#saveProfile");await A.locator("#modal").waitFor({state:"hidden"});
  assert.match(asked,/виден друзьям/);
  await A.click("#dmList .chan");await B.click("#dmList .chan");
  await say(A,"Новый клиент");await read(B,"Новый клиент");await say(B,"Старый клиент");await read(A,"Старый клиент");
  await A.click("#call");await B.click("#ringAnswer");await Promise.all([sound(A,880),sound(B,440)]);
  await A.click("#shareBtn");await B.click(".watchScreen");await B.waitForFunction(()=>document.querySelector("#stageVideo").videoWidth===480);
  await sound(B,440);await A.click("#shareBtn");await B.locator("#stage").waitFor({state:"hidden"});
  await B.click("#leaveBtn");await A.click("#leaveBtn");
  console.log("PASS 1.0.0 and 1.1.0 clients on unmodified Hub: chat, two-way RTP and shared frames");
  await B.fill("#msgInput","Черновик версии 1.0");
  await B.click("#settingsBtn");await B.getByRole("button",{name:"Темы",exact:true}).click();
  await B.getByRole("button",{name:"Light",exact:true}).click();await B.keyboard.press("Escape");
  const old=await B.evaluate(()=>JSON.parse(localStorage.getItem("bonfire.prefs")));
  assert.equal(old.palette,"light");assert.equal(old.showGame,false);
  original=false;await B.reload();
  await B.waitForFunction(()=>document.querySelector("#serverName")?.textContent==="На связи · WebSocket");
  await read(B,"Новый клиент");
  assert.equal(await B.getAttribute("html","data-theme"),"light");
  assert.equal(await B.innerText("#meName"),"Олег");
  await B.click("#micBtn");
  const migrated=await B.evaluate(uid=>[JSON.parse(localStorage.getItem("bonfire.activity."+uid)),JSON.parse(localStorage.getItem("bonfire.prefs"))],b.id);
  assert.equal(migrated[0].showGame,false);assert.equal(migrated[1].showGame,false);
  assert.equal(migrated[1].status,undefined);
  assert.equal(await B.inputValue("#msgInput"),"Черновик версии 1.0");
  await B.press("#msgInput","Enter");await read(A,"Черновик версии 1.0");
  assert.deepEqual(errors,[]);
  console.log("PASS upgrade in same Chromium profile: mock saved login, active chat, history, theme and draft retained");
} catch(e) {
  console.error("Mixed-client test",e.message?.slice(0,500),errors.slice(0,4));
  for(const [i,p] of pages.entries())if(!p.isClosed()){
    console.log("step",i,(await p.locator("body").innerText().catch(()=>"")).slice(-350));
    await p.screenshot({path:"evidence/mixed-failure-"+i+".png"}).catch(()=>{});
  }
  throw e;
} finally {await browser.close();await fixture.stop();}
