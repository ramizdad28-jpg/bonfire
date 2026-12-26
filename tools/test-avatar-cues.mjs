import test from "node:test";
import assert from "node:assert/strict";
import { cropRect } from "../app/ui/avatar.js";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { playCallCue, winterSeason, callCueName } from "../app/ui/call-cues.js";

test("the avatar starts centered and clamps at each edge", () => {
  assert.deepEqual(cropRect(840,480,1), {x:180,y:0,size:480});
  assert.deepEqual(cropRect(480,840,1), {x:0,y:180,size:480});
  assert.deepEqual(cropRect(480,480,2,-300,990), {x:0,y:240,size:240});
  assert.deepEqual(cropRect(480,480,5,990,-100), {x:384,y:0,size:96});
});

test("zoom keeps the selected point when the source has room", () => {
  for (const zoom of [1.5,2,3,4,5]) {
    const {x,y,size}=cropRect(1800,1200,zoom,820,650);
    assert.equal(x+size/2,820);
    assert.equal(y+size/2,650);
  }
});

function cueData(name) {
  const b=readFileSync(new URL("../app/ui/"+name+".wav",import.meta.url));
  assert.equal(b.toString("ascii",0,4),"RIFF");
  assert.equal(b.toString("ascii",8,16),"WAVEfmt ");
  assert.equal(b.readUInt16LE(20),1);
  assert.equal(b.readUInt16LE(22),2);
  assert.equal(b.readUInt32LE(24),24000);
  assert.equal(b.readUInt16LE(34),16);
  assert.equal(b.toString("ascii",36,40),"data");
  assert.equal(b.readUInt32LE(40),b.length-44);
  return b.subarray(44);
}

test("annual New Year ringtone uses local dates, not the UTC year",()=>{
  for(const zone of ["Europe/Moscow","America/Los_Angeles","Pacific/Kiritimati"]){
    const previous=process.env.TZ;
    try{
      process.env.TZ=zone;
      for(const [month,day,hour,min,yes] of [[11,19,23,59,false],[11,20,0,0,true],[11,31,23,59,true],
        [0,1,0,0,true],[0,20,23,59,true],[0,21,0,0,false],[5,20,12,30,false]]){
        const date=new Date(month===11?2026:2027,month,day,hour,min);
        assert.equal(winterSeason(date),yes);
        assert.equal(callCueName(true,undefined,date),yes?"incoming-winter":"incoming");
        assert.equal(callCueName(true,false,date),"incoming");
        assert.equal(callCueName(false,true,date),"outgoing");
      }
    }finally{if(previous===undefined)delete process.env.TZ;else process.env.TZ=previous;}
  }
});
test("all call cues have quiet peaks, clean loop boundaries and a pause", () => {
  const levels = [];
  for (const name of ["incoming","outgoing","incoming-winter"]) {
    const data=cueData(name);
    let sum=0,peak=0,cross=0;
    for (let i=0;i<data.length;i+=4) {
      const l=data.readInt16LE(i)/32768, r=data.readInt16LE(i+2)/32768;
      sum+=l*l+r*r;
      cross+=l*r;
      peak=Math.max(peak,Math.abs(l),Math.abs(r));
    }
    const duration=data.length/4/24000;
    assert.ok(name==="incoming-winter" ? [4.5,15].includes(duration) : duration>=3&&duration<6);
    assert.ok(peak>.1 && peak<.32);
    assert.ok(2*cross/sum>.65,"should remain clear in mono");
    assert.ok(data.subarray(0,24000*4*.01).every(v=>v===0));
    assert.ok(data.subarray(-24000*4*.45).every(v=>v===0));
    const level=Math.sqrt(sum/(data.length/2));
    const repeated=Buffer.concat(Array(6).fill(data));
    for(let i=1;i<=5;i++)for(let ch=0;ch<4;ch+=2)
      assert.equal(repeated.readInt16LE(data.length*i+ch)-repeated.readInt16LE(data.length*i-4+ch),0);
    console.log("Cue",name,duration+"s",Math.round(200*Math.log10(level))/10,"dBFS RMS, peak",Math.round(200*Math.log10(peak))/10,"dBFS, 5 clean joins");
    levels.push(level);
  }
  assert.ok(levels[0]>levels[1] && levels[1]>.01);
  assert.ok(Math.abs(20*Math.log10(levels[0]/levels[2]))<=1.5);
});

test("preview plays once, ringing uses the audio clock, cancellation is safe during loading", async t => {
  const realContext=globalThis.AudioContext, realFetch=globalThis.fetch;
  t.after(()=>{globalThis.AudioContext=realContext;globalThis.fetch=realFetch;});
  let starts=[],stops=0,closed=0,errors=0;
  let resolveFirst;
  const initial=new Promise(r=>{resolveFirst=r;});
  const requests=[];
  globalThis.fetch=async url=>{
    requests.push(url.pathname.split("/").pop());
    if(requests.length===1)await initial;
    return {ok:true,arrayBuffer:async()=>new ArrayBuffer(8)};
  };
  globalThis.AudioContext=class {
    state="running";sampleRate=48000;currentTime=1;
    async decodeAudioData(){return {duration:4};}
    createGain(){return {connect(){},disconnect(){},gain:{setTargetAtTime(){},cancelScheduledValues(){}}};}
    createBufferSource(){return {
      connect(){},disconnect(){},
      start(...args){starts.push([!!this.loop,...args]);},
      stop(){stops++;this.onended?.();}
    };}
    async close(){closed++;}
  };
  const drain=()=>new Promise(resolve=>setImmediate(resolve));
  const options={volume:.64,onError:()=>errors++};
  const cancel=playCallCue(true,options);
  cancel();resolveFirst();await drain();
  assert.equal(starts.length,0);
  const preview=playCallCue(false,options);
  await drain();preview.setVolume(.4);preview();preview();
  const ring=playCallCue(true,{...options,seconds:30});
  await drain();ring();
  assert.deepEqual(requests,["incoming.wav","outgoing.wav"]);
  assert.deepEqual(starts,[[false],[true,1,0,30]]);
  assert.equal(stops,2);
  assert.equal(closed,3);
  assert.equal(errors,0);
});
test("calling a friend has one outgoing signal, stopping when they answer", async () => {
  const app = readFileSync(new URL("../app/ui/app.js",import.meta.url),"utf8");
  const parts = (from,to) => app.slice(app.indexOf(from),app.indexOf(to,app.indexOf(from)));
  const played=[], noop=()=>{};
  const ctx=vm.createContext({
    S:{privateChats:true,realtime:true,me:{id:"me",handle:"demo"},fresh:new Map()},
    demo:false,settingsOpen:false,online:true,captureGeneration:0,recovery:noop,setVoiceState:noop,recording:false,circleStop:null,finishFirst:noop,permitted:()=>true,
    roomMembers:()=>[],renderChannels:noop,renderAll:noop,rtc:noop,onRemote:noop,
    Voice:class {settings={};async join(){}},
    prefs:{voice:{},volumes:{},ringtone:true},announce:noop,musicLevel:noop,logCall:noop,syncPulls:noop,
    ringing:null,sample:null,voice:null,callSince:0,clearTimeout:noop,setTimeout:noop,
    $:()=>({classList:{add:noop,remove:noop,toggle:noop}}),titleOf:()=>"chat",
    desk:noop,user:()=>({name:"friend"}),isDm:()=>true,
    playChime:incoming=>{played.push(incoming?"incoming":"outgoing");return ()=>played.push("stopped");},
    sfx:s=>played.push(s),toast:m=>assert.fail(m)
  });
  vm.runInContext(parts("function endRing()", '$("ringAnswer").onclick')+
    parts("async function joinRoom(", "function leaveRoom("),ctx);
  await ctx.joinRoom("chat");
  assert.deepEqual(played,["outgoing"]);
  ctx.roomMembers=()=>[{id:"friend"}];
  ctx.updateRing({}, {friend:{room:"chat"}});
  assert.deepEqual(played,["outgoing","stopped"]);
  ctx.S.room=null;
  ctx.updateRing({}, {friend:{room:"chat"}});
  ctx.endRing();
  assert.deepEqual(played,["outgoing","stopped","incoming","stopped"]);
  await ctx.joinRoom("chat");
  assert.equal(played.at(-1),"join");
});