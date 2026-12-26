// The unmodified v1.0.0 Hub, two browser profiles and a deliberately late read.
import assert from "node:assert/strict";
import {mkdir} from "node:fs/promises";
import {chromium} from "playwright";
import {serverFixture} from "./loopback-server.mjs";
import {one,two} from "./hub-fixture.mjs";
import {makeTestSFU,testShell} from "./rtc-fixture.mjs";

const fixture=await serverFixture({legacy:true}),{hub,sql,a,ch,origin}=fixture;
const browser=await chromium.launch({channel:"chrome",args:["--autoplay-policy=no-user-gesture-required","--disable-background-timer-throttling","--disable-renderer-backgrounding"]});
const errors=await makeTestSFU(browser);
const pages=[];
const read=(p,t)=>p.locator(".msg .text").filter({hasText:t}).first().waitFor();
const check=async p=>{
  await p.click("#reviewDelivery");
  await p.getByRole("button",{name:"Сверить с чатом",exact:true}).click();
};
async function account(id,key,name,handle){
  const ctx=await browser.newContext({viewport:{width:1200,height:800},ignoreHTTPSErrors:true,reducedMotion:"reduce",locale:"ru-RU"});
  await ctx.route("**/*",route=>{
    if(new URL(route.request().url()).origin===origin)return route.continue();
    errors.push("external request");return route.abort();
  });
  const p=await ctx.newPage();pages.push(p);
  p.setDefaultTimeout(20000);
  p.on("pageerror",e=>errors.push(e.message));
  p.on("websocket",s=>{if(s.url()!==origin.replace("https:","wss:")+"/api/ws")errors.push("unexpected WS");});
  await p.addInitScript(testShell,{hz:440*id,account:id});
  await p.goto(origin+"/");
  await p.fill("#loginKey",key);await p.click("#loginForm [type=submit]");
  await p.fill("#setupName",name);await p.fill("#setupHandle",handle);
  await p.click("#setupForm [type=submit]");await p.locator("#setup").waitFor({state:"hidden"});
  return p;
}
const send=async(p,t)=>{await p.fill("#msgInput",t);await p.press("#msgInput","Enter");};
const heard=(p,hz)=>p.waitForFunction(h=>{const s=window.spectrum();return s.live&&s.db>-55&&Math.abs(h-s.hz)<80;},hz);
try{
  await mkdir("evidence",{recursive:true});
  const A=await account(1,one,"Аня","anya_test");
  const B=await account(2,two,"Олег","oleg_test");
  await Promise.all([A.click("#dmList .chan"),B.click("#dmList .chan")]);
  await send(B,"Первая версия");await read(A,"Первая версия");
  await A.click("#call");await B.click("#ringAnswer");await Promise.all([heard(A,880),heard(B,440)]);
  console.log("PASS v1.0.0 Hub, two logins, chat and actual RTP both ways");
  const deliver=hub.send.bind(hub);
  let hold=false,late,count=0;
  hub.send=(socket,msg)=>{
    if(socket.deserializeAttachment()?.user?.id===a.id){
      // Drop the sender's echo and a later edit. Leave the DB and the other
      // account untouched, as with a lost acknowledgement.
      if((msg.t==="msg"&&msg.message.text==="Один экземпляр")||msg.t==="changed")return;
      if(msg.t==="history"){
        assert.equal(msg.ref,undefined);
        count++;
        if(hold){hold=false;late=()=>deliver(socket,msg);return;}
      }
    }
    return deliver(socket,msg);
  };
  await send(A,"Один экземпляр");await read(B,"Один экземпляр");
  await A.locator("#deliveryNotice").waitFor();
  await A.fill("#msgInput","Черновик сохранён");
  hold=true;
  await check(A);
  await A.locator("#historyDelay").waitFor();
  assert.equal(count,1);
  await B.locator(".msg.own").filter({hasText:"Первая версия"}).last().click({button:"right"});
  await B.locator("#actionPop").getByText("Изменить",{exact:true}).click();
  await send(B,"Актуальная правка");await read(B,"Актуальная правка");
  await check(A);await check(A);
  assert.match(await A.innerText("#historyDelay"),/запросим историю заново/);
  assert.equal(count,1);
  await read(A,"Первая версия");
  await A.setViewportSize({width:720,height:560});
  await A.screenshot({path:"evidence/legacy-history-delay.png"});
  assert.ok(await A.evaluate(()=>document.documentElement.scrollWidth<=innerWidth &&
    ["retryHistory","reviewDelivery","msgInput"].every(id=>{
      const r=document.getElementById(id).getBoundingClientRect();
      return r.width>0&&r.x>=0&&r.right<=innerWidth&&r.y>=0&&r.bottom<=innerHeight+1;
    })));
  let question;
  A.once("dialog",d=>{question=d.message();d.dismiss();});
  await A.click("#retryHistory");
  assert.match(question,/прервёт/);
  await Promise.all([heard(A,880),heard(B,440)]);
  late();await read(A,"Актуальная правка");await read(A,"Один экземпляр");
  assert.equal(count,2);assert.equal(await A.isVisible("#historyDelay"),false);
  assert.equal(await A.inputValue("#msgInput"),"Черновик сохранён");
  assert.equal(sql.exec("SELECT COUNT(*) n FROM messages WHERE channel=? AND text=?",ch,"Один экземпляр").one().n,1);
  console.log("PASS legacy 12 s timeout, repeated review, queued fresh edit only, no duplicate, draft safe, reconnect declined during call");
  await A.setViewportSize({width:1200,height:800});
  await A.click("#leaveBtn");
  hold=true;await check(A);await A.locator("#historyDelay").waitFor();
  await A.click("#retryHistory");await A.locator("#historyDelay").waitFor({state:"hidden"});
  await A.waitForFunction(()=>document.querySelector("#serverName").textContent==="На связи · WebSocket"&&document.querySelector("#messages").getAttribute("aria-busy")==="false");
  await read(A,"Актуальная правка");assert.equal(count,4);
  assert.equal(await A.inputValue("#msgInput"),"Черновик сохранён");
  await send(A,"На связи снова");await read(B,"На связи снова");
  assert.deepEqual(errors,[]);
  console.log("PASS legacy stalled read, explicit reconnect, fresh history, continued chat");
} catch(e) {
  console.error("Legacy test error",e.message?.slice(0,480),errors.slice(0,4));
  for(const [i,p] of pages.entries()){
    if(!p.isClosed())await p.screenshot({path:"evidence/legacy-failure-"+i+".png"}).catch(()=>{});
  }
  throw e;
} finally {await browser.close();await fixture.stop();}
