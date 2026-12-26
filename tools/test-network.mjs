import {test} from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import vm from "node:vm";
import {PendingWrites} from "../app/ui/delivery.js";
import {Relay} from "../app/ui/relay.js";

const src=readFileSync(new URL("../app/ui/app.js",import.meta.url),"utf8");
const network=src.slice(src.indexOf("const writes=new PendingWrites"),src.indexOf("function rtc("));
function setup(){
  let next=0;
  const timers=new Map();
  class WebSocket {
    readyState=1;
    sent=[];
    send(raw){this.sent.push(JSON.parse(raw));}
    close(){this.readyState=3;this.onclose({code:1000});}
  }
  const ctx=vm.createContext({
    crypto,WebSocket,Relay,PendingWrites,renderDelivery(){},auth:{server:"https://example.invalid",key:"test"},
    prefs:{},ws:null,wsTimer:null,wsBackoff:1000,voice:null,rpcWait:new Map(),S:{speaking:new Set()},demo:false,settingsOpen:false,sfx(){},profilePending:null,titleOf:id=>id,
    $:()=>({classList:{toggle(){}},dataset:{},replaceChildren(){}}),closePop(){},closeModal(){},toggleFriends(){},clearLogin(){},wipeArchive(){},clearMedia(){},seenBy:new Map(),showLogin(){},finishFirst(){},circleStop:null,musicLevel(){},callUI(){},discardRec(){},endRing(){},stopWatching(){},renderAll(){},onMessage(){},
    setInterval(){},invoke(){return new Promise(()=>{});},
    setTimeout(fn,ms){timers.set(++next,{fn,ms});return next;},
    clearTimeout(id){timers.delete(id);}
  });
  vm.runInContext(network+";connect()",ctx);
  const fire=ms=>{
    const timer=[...timers].find(([,v])=>v.ms===ms);
    assert.ok(timer,"timer "+ms);timers.delete(timer[0]);timer[1].fn();
  };
  return {ctx,fire};
}

test("stalled handshake switches to HTTPS; ignore stale WebSocket events",()=>{
  const {ctx,fire}=setup();
  const first=ctx.ws;
  fire(8500);fire(1000);
  assert.ok(ctx.ws instanceof Relay);
  first.onclose({code:4003});
  assert.ok(ctx.auth);
  ctx.ws.close();
});
test("no pong after ready switches to HTTPS and remembers active room",()=>{
  const {ctx,fire}=setup();
  const first=ctx.ws;
  first.onopen();
  assert.equal(first.sent[0].t,"hello");
  first.onmessage({data:'{"t":"ready"}'});
  ctx.S.room="friends";
  fire(35000);fire(1000);
  assert.equal(ctx.S.rejoin,"friends");
  assert.ok(ctx.ws instanceof Relay);
  ctx.ws.close();
});
test("failed HTTPS writes do not replay messages",async()=>{
  let sends=0;
  const socket=new Relay(async(_,args)=>{
    const req=JSON.parse(args.payload);
    if(req.op==="open")return '{"sid":"sid"}';
    if(req.op==="poll")return new Promise(()=>{});
    if(req.op==="send"){sends++;throw "network";}
    return "{}";
  },"test");
  const closed=new Promise(resolve=>socket.onclose=resolve);
  socket.onopen=()=>socket.send('{"t":"hello","key":"test"}');
  await new Promise(resolve=>setImmediate(resolve));
  socket.send('{"t":"msg"}');
  assert.equal((await closed).code,1006);
  assert.equal(sends,1);
});
test("rejected credentials do not silently change the next login to HTTPS",()=>{
  const {ctx}=setup();
  Object.assign(ctx.S,{users:new Map(),msgs:new Map()});
  ctx.ws.onclose({code:4003});
  ctx.auth={server:"https://example.invalid",key:"test"};
  ctx.connect();
  assert.ok(ctx.ws instanceof ctx.WebSocket);
});

for(const state of [1,2,3])test("manual reconnect retires active media once, previous socket state="+state,()=>{
  const {ctx}=setup();
  let tracks=0,recordings=0,circles=0;
  const old=ctx.ws;
  old.onmessage({data:'{"t":"ready"}'});
  ctx.S.room="friends";old.readyState=state;
  ctx.voice={leave(){tracks++;}};
  ctx.circleStop=()=>circles++;ctx.discardRec=()=>recordings++;
  ctx.reconnectNow();
  old.onclose({code:1006});
  assert.equal(ctx.S.rejoin,"friends");
  assert.notEqual(ctx.ws,old);
  assert.deepEqual([tracks,recordings,circles],[1,1,1]);
});
