import { Voice } from "../app/ui/voice.js";
import { test } from "node:test";
import assert from "node:assert/strict";

const wait = () => new Promise(resolve => setImmediate(resolve));
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return {promise,resolve};
}
function fixture(t) {
  const tracks = [], requests = [], sent = [], ops = [], delays = {};
  let fail = false, deny = false, block, session = 0;
  function make(kind, id) {
    const track = {kind, id, enabled:true, readyState:"live",
      clone:()=>make(kind,id), stop(){this.readyState="ended";}};
    tracks.push(track);
    return track;
  }
  class Stream {
    constructor(items){this.items=items;}
    getAudioTracks(){return this.items.filter(x=>x.kind==="audio");}
    getVideoTracks(){return this.items.filter(x=>x.kind==="video");}
    getTracks(){return this.items;}
  }
  const mediaDevices = {
    async getUserMedia({audio}) {
      const id = audio?.deviceId?.exact || "default";
      requests.push(id);
      if(deny)throw Object.assign(Error("Denied"),{name:"NotAllowedError"});
      if(delays[id])await delays[id];
      return new Stream([make("audio",id)]);
    },
    async getDisplayMedia(){return new Stream([make("video","screen"),make("audio","screen-audio")]);}
  };
  const ctxNode=()=>({gain:{},connect(){},disconnect(){},getFloatTimeDomainData(){}});
  class AudioContext {
    state="running";
    createGain=ctxNode; createMediaStreamSource=ctxNode; createAnalyser=ctxNode;
    async close(){this.state="closed";}
  }
  class RTCPeerConnection {
    list=[];
    addTransceiver(track) {
      const tr = {mid:String(this.list.length),stop(){},sender:{track,async replaceTrack(next){
        sent.push({enabled:next.enabled,id:next.id});
        if(fail)throw Error("replace failed");
        if(block)await block;
        this.track=next;
      }}};
      this.list.push(tr);return tr;
    }
    getTransceivers(){return this.list;}
    async createOffer(){return {sdp:"",type:"offer"};}
    async setLocalDescription(x){this.localDescription=x;}
    async setRemoteDescription(){}
    close(){this.connectionState="closed";}
  }
  const mocks={AudioContext,MediaStream:Stream,RTCPeerConnection,navigator:{mediaDevices}};
  for(const [k,v] of Object.entries(mocks)) {
    const d=Object.getOwnPropertyDescriptor(globalThis,k);
    Object.defineProperty(globalThis,k,{value:v,configurable:true});
    t.after(()=>d?Object.defineProperty(globalThis,k,d):delete globalThis[k]);
  }
  const rtc=async(op,body)=>{
    ops.push([op,body]);
    if(op==="session")return {sessionId:"s"+(++session)};
    if(op==="push" && body.tracks.some(x=>x.trackName.endsWith("-screen")) && block)await block;
    return {sessionDescription:{type:"answer",sdp:""}};
  };
  const v=new Voice({rtc,me:"me"});
  t.after(()=>{v.stopTest();v.leave();});
  return {v,requests,ops,delays,sent,live:()=>tracks.filter(x=>x.readyState==="live").map(x=>x.id),
    deny(){deny=true;},fail(){fail=true;},block(p){block=p;}};
}

test("denied USB permission does not silently select another microphone",async t=>{
  const f=fixture(t);
  f.v.settings.inputId="usb";f.deny();
  await assert.rejects(f.v.startTest(),{name:"NotAllowedError"});
  assert.deepEqual(f.requests,["usb"]);
  assert.equal(f.v.settings.inputId,"usb");
});
test("local meter follows selected microphone and stops both tracks",async t=>{
  const f=fixture(t);await f.v.startTest();await f.v.setInput("usb");
  assert.deepEqual(f.live(),["usb","usb"]);
  f.v.stopTest();assert.deepEqual(f.live(),[]);
});
test("mute is applied BEFORE passing a replacement to WebRTC",async t=>{
  const f=fixture(t);f.v.setMuted(true);await f.v.join();await f.v.setInput("usb");
  assert.equal(f.sent[0].enabled,false);
  assert.equal(f.v.micSender.track.enabled,false);
  f.v.setMuted(false);f.v.settings.mode="ptt";f.v.setPtt(true);
  assert.equal(f.v.micSender.track.enabled,true);
  f.v.setDeaf(true);assert.equal(f.v.micSender.track.enabled,false);
});
test("failed replacement rolls back the selected id and closes abandoned input",async t=>{
  const f=fixture(t);await f.v.join();f.fail();
  await assert.rejects(f.v.setInput("usb"),/replace failed/);
  assert.equal(f.v.settings.inputId,"default");assert.deepEqual(f.live(),["default","default"]);
});
test("closing a call while the permission prompt is open cannot revive it",async t=>{
  const f=fixture(t),d=deferred();f.delays.default=d.promise;
  const joining=f.v.join().catch(()=>{});await wait();
  f.v.leave();d.resolve();await joining;
  assert.equal(f.ops.length,0);assert.deepEqual(f.live(),[]);assert.equal(f.v.pc,null);
});
test("late microphone selection cannot revive a call after exit",async t=>{
  const f=fixture(t),d=deferred();await f.v.join();f.delays.usb=d.promise;
  const change=f.v.setInput("usb").catch(()=>{});await wait();
  f.v.leave();d.resolve();await change;
  assert.deepEqual(f.live(),[]);assert.equal(f.v.mic,null);
});
test("two rapid switches leave exactly one input, matching preferences",async t=>{
  const f=fixture(t),d=deferred();await f.v.join();f.delays.slow=d.promise;
  const slow=f.v.setInput("slow");await wait();
  const fast=f.v.setInput("fast");await wait();d.resolve();await Promise.all([slow,fast]);
  assert.equal(f.v.settings.inputId,"fast");
  assert.deepEqual(f.live(),["fast","fast"]);
});
test("leaving during screen negotiation releases display and system audio immediately",async t=>{
  const f=fixture(t),d=deferred();await f.v.join();f.block(d.promise);
  const showing=f.v.startScreen("hd").catch(()=>{});await wait();
  f.v.leave();const live=f.live();d.resolve();await showing;
  assert.deepEqual(live,[]);assert.equal(f.v.screen,null);
});
test("normal screen stop closes both media lines but keeps microphone",async t=>{
  const f=fixture(t);await f.v.join();await f.v.startScreen("detail");
  assert.deepEqual(f.v.myTracks().map(x=>x.role),["mic","screen","screenaudio"]);
  await f.v.stopScreen();
  assert.equal(f.ops.at(-1)[0],"close");assert.equal(f.ops.at(-1)[1].tracks.length,2);
  assert.deepEqual(f.live(),["default","default"]);
});

test("replacement on a recycled mid detaches the old audio graph",async t=>{
  const {v}=fixture(t), initial=Object.getOwnPropertyDescriptor(globalThis,"Audio");
  Object.defineProperty(globalThis,"Audio",{value:class {play(){return Promise.resolve();}},configurable:true});
  t.after(()=>initial?Object.defineProperty(globalThis,"Audio",initial):delete globalThis.Audio);
  await v.join();
  const key="friend:mic",events=[];
  v.onRemote=event=>events.push(event.type);
  v.byMid.set("3",key);
  v.wanted={[key]:{userId:"friend"}};
  const rec={kind:"audio",role:"mic",userId:"friend"};
  v.pulled.set(key,rec);
  const old={kind:"audio"},next={kind:"audio"};
  const add=track=>v.gotTrack({transceiver:{mid:"3"},track});
  add(old);const previous=rec.nodes.el;
  old.onended?.();add(next);add(next);
  assert.equal(previous.srcObject,null);
  assert.equal(old.onended,null);
  assert.equal(rec.nodes.el.srcObject.getAudioTracks()[0],next);
  assert.deepEqual(events,["added","unavailable","removed","added"]);
});
