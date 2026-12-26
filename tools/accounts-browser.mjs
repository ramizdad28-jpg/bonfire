// Two independent Chromium profiles on a disposable HTTPS/WSS origin. No deployed services.
import {chromium} from "playwright";
import {mkdir} from "node:fs/promises";
import assert from "node:assert/strict";
import {serverFixture} from "./loopback-server.mjs";
import {one,two,three} from "./hub-fixture.mjs";
import {makeTestSFU,testShell} from "./rtc-fixture.mjs";
const fixture=await serverFixture(), {hub,sql,a,b,ch,origin}=fixture;
const browser=await chromium.launch({channel:"chrome",args:["--autoplay-policy=no-user-gesture-required","--disable-background-timer-throttling","--disable-renderer-backgrounding"]});
const errors=await makeTestSFU(browser),outside=[],pages=[];
const wait=(p,s)=>p.locator(s).first().waitFor();
const hide=(p,s)=>p.locator(s).first().waitFor({state:"hidden"});
const choose=(p,label)=>p.getByRole("button",{name:label,exact:true}).first().click();
const say=async(p,t)=>{await p.fill("#msgInput",t);await p.press("#msgInput","Enter");};
const read=(p,t)=>p.locator(".msg .text").filter({hasText:t}).first().waitFor();
const state=(p,label)=>p.waitForFunction(t=>document.querySelector("#serverName")?.innerText==="На связи · "+t,label);
const audible=(p,hz)=>p.waitForFunction(h=>{const s=window.spectrum();return s.live&&s.db>-55&&Math.abs(h-s.hz)<80;},hz);
const silent=p=>p.waitForFunction(()=>{const s=window.spectrum();return s.live&&s.db<-65;});
const streamsStopped=p=>p.evaluate(()=>window.deviceStreams.every(s=>s.getTracks().every(t=>t.readyState==="ended")));
const settings=async(p,id)=>{await p.click("#settingsBtn");if(id!=="profile")await p.click('[data-tab="'+id+'"]');};
const close=p=>p.keyboard.press("Escape");
const mode=async(p,label)=>{await p.click("#connection");await choose(p,label);};
async function client(account,hz){
  const ctx=await browser.newContext({viewport:{width:1280,height:800},locale:"ru-RU",timezoneId:"UTC",ignoreHTTPSErrors:true,reducedMotion:"reduce"});
  await ctx.route("**/*",route=>{
    const url=new URL(route.request().url());
    if(url.origin===origin)return route.continue();
    outside.push(url.hostname);return route.abort();
  });
  const page=await ctx.newPage();
  pages.push(page);
  page.setDefaultTimeout(11000);
  page.on("pageerror",e=>{errors.push(e.message);console.error("Page",account,e.stack?.slice(0,320));});
  page.on("dialog",dialog=>dialog.accept());
  page.on("websocket",socket=>{if(socket.url()!==origin.replace("https:","wss:")+"/api/ws")outside.push("socket");});
  await page.addInitScript(testShell,{hz,account});
  await page.goto(origin+"/");
  return page;
}
async function signIn(p,key,name,handle){
  await p.fill("#loginKey",key);await p.click("#loginForm [type=submit]");
  await wait(p,"#setupName");await p.fill("#setupName",name);await p.fill("#setupHandle",handle);
  await p.click("#setupForm [type=submit]");await hide(p,"#setup");await state(p,"WebSocket");
}
try{
  await mkdir("evidence",{recursive:true});
  const A=await client(1,440),B=await client(2,880);
  await A.fill("#loginKey","bf-"+"9".repeat(48));await A.click("#loginForm [type=submit]");
  await A.waitForFunction(()=>document.querySelector("#loginError").textContent.includes("не работает"));
  await signIn(A,one,"Аня","anya_test");
  console.log("PASS bad credentials did not trigger a transport switch");
  await signIn(B,two,"Олег","oleg_test");
  await wait(A,"#dmList .chan");await wait(B,"#dmList .chan");
  assert.equal(await A.innerText("#meName"),"Аня");assert.equal(await B.innerText("#meName"),"Олег");
  await settings(B,"sounds");
  await B.getByText("Уведомления Windows",{exact:true}).click();
  await close(B);
  await A.click("#dmList .chan");
  await say(A,"Ты тут?");await read(A,"Ты тут?");
  await B.waitForFunction(()=>window.alerts.length===1);
  assert.match(await B.evaluate(()=>window.alerts[0]),/Аня/);
  const event=sql.exec("SELECT * FROM messages WHERE channel=?",ch).one();
  const socket=hub.sockets().find(s=>s.deserializeAttachment().user.id===b.id);
  hub.send(socket,{t:"msg",message:event});
  await B.click("#dmList .chan");await read(B,"Ты тут?");
  assert.equal(await B.locator(".msg").count(),1);
  assert.equal(await B.evaluate(()=>window.alerts.length),1);
  await say(B,"Да, давай созвонимся");await read(A,"Да, давай созвонимся");
  await settings(A,"profile");
  await A.fill("#editName","Анна");await A.fill("#editBio","Тестовый профиль");await A.fill("#editStatus","До вечера");
  await A.click("#editHidden");await A.click("#saveProfile");await hide(A,"#modal");
  await B.waitForFunction(()=>document.querySelector("#chanName").textContent==="Анна"&&document.querySelector("#chanSubtitle").textContent.includes("не в сети"));
  assert.equal(sql.exec("SELECT hidden FROM cards WHERE uid=?",a.id).one().hidden,1);
  await A.reload();await state(A,"WebSocket");await read(A,"Ты тут?");
  await settings(A,"profile");assert.equal(await A.isChecked("#editHidden"),true);
  assert.equal(await A.inputValue("#editStatus"),"До вечера");
  await A.click("#editHidden");await A.click("#saveProfile");await hide(A,"#modal");
  console.log("PASS rejected key, two setups, chat both ways, single notification for duplicate, profile/hidden and restore");
  await mode(A,"Только HTTPS");await state(A,"HTTPS");
  await say(A,"Проверка HTTPS");await read(B,"Проверка HTTPS");
  await mode(A,"Авто");await state(A,"WebSocket");
  await say(B,"Проверка WebSocket");await read(A,"Проверка WebSocket");
  await A.evaluate(()=>window.denyTestInput=true);await A.click("#call");
  await wait(A,'#recovery[data-type="mic"]');
  await A.click("#helpError");assert.match(await A.innerText(".faq[open]"),/запретил доступ/);await close(A);
  assert.equal(await streamsStopped(A),true);
  await A.evaluate(()=>window.denyTestInput=false);await A.click("#retry");
  await wait(A,"#callBoard");await wait(B,"#ringAnswer");await B.click("#ringAnswer");await wait(B,"#callBoard");
  await Promise.all([audible(A,880),audible(B,440)]);
  assert.equal(await B.locator(".livePeer").count(),2);
  console.log("PASS WebSocket -> HTTPS -> WebSocket, permission denied, retry, ring, answer and real two-way RTP in two clients");
  await A.screenshot({path:"evidence/test-account-call.png"});
  await A.click("#floating");
  const mini=await A.context().newPage();
  mini.setDefaultTimeout(5000);
  mini.on("pageerror",e=>errors.push(e.message));
  await mini.setViewportSize({width:350,height:138});
  await mini.goto(origin+"/mini.html");
  await mini.waitForFunction(()=>!document.querySelector("#micBtn").disabled);
  assert.match(await mini.innerText("#people"),/Олег/);
  assert.equal(await mini.innerText("#room"),"Олег");
  await mini.click("#micBtn");await silent(B);
  await mini.getByText("Микрофон выключен",{exact:true}).waitFor();
  assert.match(await A.innerText("#callMic"),/Включить/);
  assert.ok(await mini.evaluate(()=>document.documentElement.scrollWidth<=innerWidth&&document.documentElement.scrollHeight<=innerHeight));
  await mini.screenshot({path:"evidence/compact-call-panel.png"});
  await mini.close();
  console.log("PASS 350x138 floating UI controls the active client, muted stream confirmed by the second peer");
  await settings(A,"voice");await A.selectOption("#audioInput","virtual-2");
  await A.waitForFunction(()=>document.querySelector("#micHelp").textContent.includes("Второй вход"));
  await close(A);await silent(B);await audible(A,880);
  await A.click("#callMic");await audible(B,1320);
  await A.click("#shareBtn");await B.click(".watchScreen");
  await B.waitForFunction(()=>document.querySelector("#stageVideo").videoWidth===480);
  await B.waitForFunction(()=>{
    const v=document.querySelector("#stageVideo"),ctx=document.createElement("canvas").getContext("2d");
    ctx.drawImage(v,0,0);const pix=ctx.getImageData(20,20,1,1).data;
    if(pix[0]>170)window.sawRed=true;if(pix[2]>170)window.sawBlue=true;
    return window.sawRed&&window.sawBlue;
  });
  await B.screenshot({path:"evidence/test-account-screen.png"});
  await audible(B,1320);await audible(A,880);
  await A.click("#shareBtn");await hide(B,"#stage");
  assert.ok(await A.evaluate(()=>window.screenTest.getTracks().every(t=>t.readyState==="ended")));
  await audible(B,1320);
  console.log("PASS muted input change, remote changing display frames, voice alongside screen and clean stop");
  await A.click("#callMic");await silent(B);
  await A.fill("#msgInput","Сохрани этот черновик");
  await A.context().setOffline(true);await wait(A,"#abandon");await hide(A,"#callBoard");
  assert.equal(await streamsStopped(A),true);
  await A.click("#helpError");await wait(A,".faq");await close(A);
  await A.context().setOffline(false);await state(A,"HTTPS");await wait(A,"#callBoard");
  assert.equal(await A.inputValue("#msgInput"),"Сохрани этот черновик");
  assert.match(await A.innerText("#callMic"),/Включить/);
  await audible(A,880);await silent(B);await A.click("#callMic");await audible(B,1320);
  await A.context().setOffline(true);await wait(A,"#abandon");await A.click("#abandon");
  await A.context().setOffline(false);await state(A,"HTTPS");
  assert.equal(await A.isVisible("#callBoard"),false);assert.equal(await streamsStopped(A),true);
  await B.click("#leaveBtn");
  await say(A,"Вернулись");await read(B,"Вернулись");
  assert.ok(await streamsStopped(B));
  await A.fill("#msgInput","Отдельный черновик");
  await A.locator(".msg.own").filter({hasText:"Вернулись"}).last().click({button:"right"});
  await A.locator("#actionPop").getByText("Изменить",{exact:true}).click();
  await A.fill("#msgInput","Правка после разрыва");
  await A.context().setOffline(true);await wait(A,"#recovery");
  await A.context().setOffline(false);await state(A,"HTTPS");
  assert.equal(await A.inputValue("#msgInput"),"Правка после разрыва");
  await wait(A,"#composeHint");await A.press("#msgInput","Enter");
  await read(B,"Правка после разрыва");await read(A,"Правка после разрыва");
  assert.equal(await A.inputValue("#msgInput"),"Отдельный черновик");
  await A.fill("#msgInput","");
  console.log("PASS unsent edit survived reconnect, peers saw the change, earlier draft survived");
  for(let i=1;i<=55;i++)sql.exec("INSERT INTO messages(id,channel,user_id,text,ts) VALUES(?,?,?,?,?)",-i,ch,b.id,"Предыдущая страница "+i,Date.now()-i*60000);
  // Use a manual HTTPS route to prevent an automatic WS attempt during this check.
  await mode(A,"Только HTTPS");await state(A,"HTTPS");
  const hit=Promise.withResolvers(),gate=Promise.withResolvers();
  let requests=0;
  const failFirst=async route=>{
    const body=route.request().postDataJSON();
    if(body.op==="send"&&JSON.parse(body.raw).t==="send"){
      requests++;hit.resolve();await gate.promise;
      return route.fulfill({status:503,body:"{}"});
    }
    return route.fallback();
  };
  await A.route("**/api/relay",failFirst);
  await say(A,"Первая без ответа");
  await Promise.race([hit.promise,A.waitForTimeout(6000).then(()=>{throw Error("write never reached the relay");})]);
  await say(A,"Вторая в очереди");gate.resolve();
  await wait(A,"#deliveryNotice");await A.unroute("**/api/relay",failFirst);
  assert.equal(requests,1);
  await state(A,"HTTPS");await A.click("#reviewDelivery");
  assert.equal(await A.locator("#deliveryReview .tile").count(),2);
  assert.equal(sql.exec("SELECT COUNT(*) c FROM messages WHERE text IN (?,?)","Первая без ответа","Вторая в очереди").one().c,0);
  await A.screenshot({path:"evidence/test-check-delivery.png"});
  sql.exec("UPDATE messages SET text='Обновлено во второй сессии' WHERE channel=? AND text='Правка после разрыва'",ch);
  await close(A);
  const paging=Promise.withResolvers(),resume=Promise.withResolvers();
  const delayPage=async route=>{
    const body=route.request().postDataJSON();
    if(body.op==="send"){
      const m=JSON.parse(body.raw);
      if(m.t==="history"&&m.before){paging.resolve();await resume.promise;}
    }
    return route.fallback();
  };
  await A.route("**/api/relay",delayPage);
  await A.click("#messages .more");
  await Promise.race([paging.promise,A.waitForTimeout(6000).then(()=>{throw Error("history page never requested");})]);
  await A.click("#reviewDelivery");await choose(A,"Сверить с чатом");
  assert.doesNotMatch(await A.innerText("#toast"),/История обновлена/);
  resume.resolve();
  await read(A,"Предыдущая страница 55");await read(A,"Обновлено во второй сессии");
  await A.unroute("**/api/relay",delayPage);
  console.log("PASS queued reconciliation after older history page returned the edited row");
  await A.click("#reviewDelivery");
  await A.locator("#deliveryReview .tile").first().getByText("Вернуть в поле").click();
  assert.equal(await A.inputValue("#msgInput"),"Первая без ответа");
  await A.click("#reviewDelivery");await choose(A,"Вернуть в поле");
  assert.equal(await A.inputValue("#msgInput"),"Первая без ответа");
  await close(A);await A.press("#msgInput","Enter");await read(B,"Первая без ответа");
  await A.click("#reviewDelivery");await choose(A,"Вернуть в поле");await hide(A,"#deliveryNotice");
  assert.equal(await A.inputValue("#msgInput"),"Вторая в очереди");
  await A.press("#msgInput","Enter");await read(B,"Вторая в очереди");
  assert.equal(sql.exec("SELECT COUNT(*) c FROM messages WHERE text IN (?,?)","Первая без ответа","Вторая в очереди").one().c,2);
  console.log("PASS failed HTTPS queue retained two writes, no automatic replay, refreshed history and no draft overwrite");
  const started=Promise.withResolvers(),release=Promise.withResolvers();
  let uploads=0;
  hub.env.MEDIA.head=async()=>({customMetadata:{by:a.id}});
  await A.route("**/api/upload",async route=>{
    uploads++;
    if(uploads===1){started.resolve();await release.promise;}
    return route.fulfill({status:200,json:{url:"/media/"+String(uploads).repeat(24)+".bin"}});
  });
  const replyTo=async t=>{
    await A.locator(".msg.own").filter({hasText:t}).last().click({button:"right"});
    await A.locator("#actionPop").getByText("Ответить",{exact:true}).click();
  };
  await replyTo("Первая без ответа");
  await A.fill("#msgInput","Подпись к файлу");
  await A.setInputFiles("#fileInput",["one.bin","two.bin"].map(name=>({name,mimeType:"application/octet-stream",buffer:Buffer.from(name)})));
  await Promise.race([started.promise,A.waitForTimeout(6000).then(()=>{throw Error("upload never started");})]);
  await replyTo("Вторая в очереди");
  await A.fill("#msgInput","Отдельное личное сообщение");
  release.resolve();
  await B.getByText("two.bin",{exact:false}).first().waitFor();
  const batch=sql.exec("SELECT * FROM messages WHERE image IS NOT NULL ORDER BY id").toArray();
  assert.equal(batch.length,2);
  assert.equal(batch[0].text,"Подпись к файлу");assert.equal(batch[1].text,"");
  const original=sql.exec("SELECT id FROM messages WHERE text='Первая без ответа'").one();
  assert.equal(JSON.parse(batch[0].extra).reply,original.id);
  assert.equal(JSON.parse(batch[1].extra).reply,null);
  assert.equal(await A.inputValue("#msgInput"),"Отдельное личное сообщение");
  assert.match(await A.innerText("#composeHint"),/Вторая в очереди/);
  await A.click("#composeHint button");await A.fill("#msgInput","");
  await A.unroute("**/api/upload");
  console.log("PASS selected files keep original caption and reply, new private draft never sent");
  await mode(A,"Авто");await state(A,"WebSocket");
  await A.click("#call");await wait(B,"#ringAnswer");await B.click("#ringAnswer");
  await wait(A,"#callBoard");await wait(B,"#callBoard");
  await wait(A,"#live .livePeer:nth-child(2)");await wait(B,"#live .livePeer:nth-child(2)");
  await Promise.all([audible(A,880),audible(B,1320)]);
  const old=hub.presenceFor(b.id)[a.id].session;
  assert.ok(old);
  await A.click("#shareBtn");await B.click(".watchScreen");await wait(B,"#stage");
  const c=await hub.userByKey(three);
  sql.exec("INSERT INTO friends VALUES(?,?,1,0)",a.id,c.id);
  hub.createGroup(a,{name:"Клуб",members:[b.id,c.id]});
  const group=hub.groupsFor(a.id)[0].id;
  await wait(A,"#goToCall");
  assert.equal(hub.presenceFor(b.id)[a.id].room,ch);
  assert.ok(await B.isVisible("#stage"));
  await A.click("#goToCall");assert.equal(await A.innerText("#chanName"),"Олег");
  await A.click("#groupList .chan");await A.click("#call");
  await A.waitForFunction(()=>document.querySelector("#callLocation").textContent.includes("Клуб")&&document.querySelector("#callBoard").offsetHeight>0);
  await hide(B,"#stage");await hide(B,".watchScreen");
  await B.waitForFunction(()=>document.querySelectorAll(".livePeer").length===1);
  assert.ok(await A.evaluate(()=>window.screenTest.getTracks().every(t=>t.readyState==="ended")));
  assert.equal(hub.presenceFor(b.id)[a.id].session,null);
  assert.deepEqual(hub.presenceFor(b.id)[a.id].tracks,[]);
  await B.click("#groupList .chan");await B.click("#call");
  await Promise.all([audible(A,880),audible(B,1320)]);
  await wait(A,"#live .livePeer:nth-child(2)");await wait(B,"#live .livePeer:nth-child(2)");
  let current=hub.presenceFor(b.id)[a.id];
  assert.equal(current.room,group);assert.ok(current.session&&current.session!==old);
  await A.click("#callMic");await silent(B);
  for(const [choice,transport] of [["Только HTTPS","HTTPS"],["Авто","WebSocket"]]){
    const session=current.session;
    await A.evaluate(()=>window.previousInput=window.deviceStreams.at(-1));
    await mode(A,choice);await state(A,transport);await wait(A,"#callBoard");
    await audible(A,880);await silent(B);
    await wait(B,"#live .livePeer:nth-child(2)");
    current=hub.presenceFor(b.id)[a.id];
    assert.equal(current.room,group);assert.ok(current.session&&current.session!==session);
    assert.ok(current.muted);assert.match(await A.innerText("#callMic"),/Включить/);
    assert.ok(await A.evaluate(()=>window.previousInput.getTracks().every(t=>t.readyState==="ended")));
    await A.click("#callMic");await audible(B,1320);await A.click("#callMic");await silent(B);
  }
  await A.click("#leaveBtn");await B.click("#leaveBtn");
  assert.ok(await streamsStopped(A)&&await streamsStopped(B));
  console.log("PASS chat switch kept the DM call, room change stopped sharing and old subscriptions, group WS -> HTTPS -> WS kept mute and two-way audio");
  await A.click("#dmList .chan");await read(A,"Вторая в очереди");
  await A.fill("#msgInput","Личный черновик");
  await A.locator(".msg.own .text").filter({hasText:"Вторая в очереди"}).last().click({button:"right"});
  await A.locator("#actionPop").getByText("Изменить",{exact:true}).click();
  await A.fill("#msgInput","Незаконченная правка");
  await A.click("#groupList .chan");await A.fill("#msgInput","Черновик группы");
  await A.click("#dmList .chan");await wait(A,"#composeHint");
  assert.equal(await A.inputValue("#msgInput"),"Незаконченная правка");
  await A.click("#composeHint button");
  assert.equal(await A.inputValue("#msgInput"),"Личный черновик");
  await A.click("#groupList .chan");assert.equal(await A.inputValue("#msgInput"),"Черновик группы");
  console.log("PASS edits survive switching chats without replacing either draft");
  // Close exactly when writing the status. The profile must remain editable
  // with the unsaved value, and must not show a successful save.
  await settings(A,"profile");
  await A.fill("#editStatus","Снова на связи");
  await A.evaluate(()=>{
    const send=WebSocket.prototype.send;
    WebSocket.prototype.send=function(data){
      const m=JSON.parse(data);
      if(m.t==="status"&&m.setProfileText){
        WebSocket.prototype.send=send;
        this.close();
        throw new DOMException("Test close","InvalidStateError");
      }
      return send.call(this,data);
    };
  });
  await A.click("#saveProfile");await wait(A,"#sectionBody .error");
  assert.match(await A.innerText("#sectionBody .error"),/связ|подключ/i);
  await state(A,"HTTPS");
  assert.equal(await A.inputValue("#editStatus"),"Снова на связи");
  await A.click("#saveProfile");await hide(A,"#modal");
  assert.equal(hub.presenceFor(b.id)[a.id].status,"Снова на связи");
  await A.reload();await state(A,"WebSocket");await settings(A,"profile");
  assert.equal(await A.inputValue("#editStatus"),"Снова на связи");await close(A);
  console.log("PASS dropped status submit kept editor open, explicit retry acknowledged, status restored on reload");
  const guest=await client(2,880);
  await guest.evaluate(()=>{
    const write=Storage.prototype.setItem;
    Storage.prototype.setItem=function(key,value){
      if(key.startsWith("bonfire."))throw new DOMException("Test quota","QuotaExceededError");
      return write.call(this,key,value);
    };
  });
  const notice=guest.waitForEvent("dialog");
  await guest.fill("#loginKey",two);await guest.click("#loginForm [type=submit]");
  assert.match((await notice).message(),/без сохранения ключа/);
  await state(guest,"WebSocket");await wait(guest,"#dmList .chan");await guest.click("#dmList .chan");
  await say(guest,"Без сохранения ключа");await read(guest,"Без сохранения ключа");
  assert.equal(await guest.evaluate(()=>localStorage.getItem("bonfire.auth")),null);
  await guest.reload();await wait(guest,"#loginKey");
  await guest.context().close();
  console.log("PASS a full storage device can still sign in for one session with consent; no saved login after restart");
  assert.deepEqual(errors,[]);assert.deepEqual(outside,[]);
  console.log("PASS real browser offline, input release, FAQ, auto-return muted, cancel return and chat after reconnection; no outside requests");
} catch(e){
  for(const [i,p] of pages.entries()){
    if(p.isClosed())continue;
    console.log("Client",i,await p.evaluate(()=>({status:document.querySelector("#serverName")?.textContent,
      recovery:document.querySelector("#recovery")?.innerText,dialog:document.querySelector("#currentTab")?.textContent,
      message:document.querySelector("#toast")?.innerText,spectrum:window.spectrum?.(),rtc:window.peer?.connectionState,peers:document.querySelector("#live")?.innerText,
      receivers:window.peer?.getReceivers().map(r=>[r.track.kind,r.track.readyState,r.track.muted]),
      senders:window.peer?.getSenders().map(r=>[r.track?.kind,r.track?.readyState,r.track?.enabled]),monitor:window.monitor?.ctx.state})).catch(()=>null));
    await p.screenshot({path:"evidence/client-"+i+"-failure.png"}).catch(()=>{});
  }
  console.error(e.message.slice(0,600),e.stack?.split("\n").find(x=>x.includes("accounts-browser.mjs")));
  process.exitCode=1;
} finally {
  await browser.close();await fixture.stop();
}
