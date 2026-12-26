// Two actual Chromium WebRTC endpoints. The forwarding peers, sources and
// signaling stay inside this page. No Cloudflare, STUN, credentials or hardware.
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { readFile } from "node:fs/promises";
const browser=await chromium.launch({channel:"chrome",args:["--autoplay-policy=no-user-gesture-required","--disable-background-timer-throttling"]});
try {
  const page=await browser.newPage();
  const voice=await readFile(new URL("../app/ui/voice.js",import.meta.url),"utf8");
  page.on("console",m=>console.log(m.text().slice(0,350)));
  page.on("pageerror",err=>console.log(err.message));
  await page.route("**/*",route=>{
    const url=new URL(route.request().url());
    if(url.origin!=="http://127.0.0.1:3100")return route.abort();
    return url.pathname==="/voice.js"?route.fulfill({contentType:"text/javascript",body:voice}):route.fulfill({contentType:"text/html",body:"<title>Isolated media</title>"});
  });
  await page.goto("http://127.0.0.1:3100/");
  const result=await page.evaluate(async()=>{
    const {Voice}=await import("/voice.js");
    const Native=window.RTCPeerConnection;
    window.RTCPeerConnection=class extends Native{
      constructor(options){super({...options,iceServers:[]});}
    };
    const pause=ms=>new Promise(done=>setTimeout(done,ms));
    async function until(fn,message,seconds=8){
      for(let i=0;i<seconds*20;i++){
        if(fn())return;
        await pause(50);
      }
      throw Error(message);
    }
    const audio=new AudioContext(),generated=[];
    await audio.resume();
    function microphone(hz) {
      const o=audio.createOscillator(),bus=audio.createGain(),sink=audio.createMediaStreamDestination();
      o.frequency.value=hz;bus.gain.value=.18;o.connect(bus);bus.connect(sink);o.start();generated.push(o);
      return sink.stream;
    }
    const canvas=document.createElement("canvas"),pen=canvas.getContext("2d");
    canvas.width=320;canvas.height=180;
    let frame=0;
    const clock=setInterval(()=>{
      pen.fillStyle=++frame%8<4?"#f52713":"#1055f0";pen.fillRect(0,0,320,180);
      pen.fillStyle="#ffffff";pen.font="40px sans-serif";pen.fillText(String(frame),40,80);
    },75);
    let screen;
    navigator.mediaDevices.getUserMedia=async({audio})=>microphone(Number(audio.deviceId.exact));
    navigator.mediaDevices.getDisplayMedia=async()=>screen=canvas.captureStream(12);
    const agents={};
    const sessions=new Map();
    function endpoint(id,hz){
      const bridge=new Native({iceServers:[],bundlePolicy:"max-bundle"});
      const published=new Map();
      const sessionId="session-"+id;
      sessions.set(sessionId,published);
      let video=null;
      const v=new Voice({me:id,onRemote:ev=>{
        if(ev.role==="screen"&&ev.stream){
          video=document.createElement("video");video.muted=true;video.srcObject=ev.stream;video.play();
        }
      },rtc:async(op,body)=>{
        if(op==="session")return {sessionId};
        if(op==="push"||op==="close"){
          const pc=v.pc;
          await bridge.setRemoteDescription(body.sessionDescription);
          const trs=bridge.getTransceivers();
          if(op==="push")for(const {mid,trackName} of body.tracks){
            const tr=trs.find(t=>t.mid===mid);
            published.set(trackName,tr.receiver.track);
          }
          await bridge.setLocalDescription(await bridge.createAnswer());
          await until(()=>bridge.iceGatheringState==="complete","ICE answer");
          await until(()=>pc.iceGatheringState==="complete","ICE offer");
          for(const c of pc.localDescription.sdp.match(/^a=candidate:.*$/gm)||[]){
            await bridge.addIceCandidate({candidate:c.slice(2),sdpMLineIndex:0}).catch(()=>{});
          }
          return {sessionDescription:bridge.localDescription};
        }
        if(op==="pull"){
          const {sessionId,trackName}=body.tracks[0];
          const remote=sessions.get(sessionId).get(trackName);
          const tr=bridge.addTransceiver(remote,{direction:"sendonly"});
          await bridge.setLocalDescription(await bridge.createOffer());
          return {tracks:[{mid:tr.mid}],requiresImmediateRenegotiation:true,sessionDescription:bridge.localDescription};
        }
        if(op==="renegotiate"){await bridge.setRemoteDescription(body.sessionDescription);return {};}
        throw Error(op);
      }});
      v.settings.inputId=String(hz);v.settings.mode="ptt";v.setPtt(true);
      agents[id]={v,bridge,published,get video(){return video;}};
      return agents[id];
    }
    const a=endpoint("A",440),b=endpoint("B",880);
    function spectrum(v) {
      const rec=[...v.pulled.values()].find(x=>x.role==="mic");
      const an=rec?.nodes?.an;
      if(!an)return null;
      const samples=new Float32Array(an.frequencyBinCount);an.smoothingTimeConstant=0;
      an.getFloatFrequencyData(samples);
      const db=Math.max(...samples);
      const hz=samples.indexOf(db)*v.ctx.sampleRate/an.fftSize;
      return {hz:Math.round(hz),db:Math.round(db)};
    }
    const audible=(v,hz)=>{const s=spectrum(v);return s&&s.db>-55&&Math.abs(s.hz-hz)<85;};
    const silent=v=>spectrum(v)?.db < -63;
    try{
      await Promise.all([a.v.join(),b.v.join()]);
      await until(()=>[a,b].every(x=>x.v.pc.connectionState==="connected"),"local ICE connectivity");
      console.log("Both endpoints connected");
      await Promise.all([a.v.pull("B","session-B",b.v.myTracks()[0]),b.v.pull("A","session-A",a.v.myTracks()[0])]);
      await until(()=>audible(a.v,880)&&audible(b.v,440),"two-way decoded tones");
      const initial=[spectrum(a.v),spectrum(b.v)];
      console.log("Decoded in A / B",JSON.stringify(initial));
      a.v.setMuted(true);await until(()=>silent(b.v),"mute must silence B");
      await a.v.setInput("1320");
      await pause(350);
      if(!silent(b.v)||!audible(a.v,880))throw Error("mute across live device switch");
      a.v.setMuted(false);
      await until(()=>audible(b.v,1320),"replacement input");
      const changed=spectrum(b.v);
      console.log("After switch",JSON.stringify(changed));
      await a.v.startScreen("eco");
      await b.v.pull("A","session-A",a.v.myTracks().find(x=>x.role==="screen"));
      await until(()=>b.video?.videoWidth>0,"screen starts");
      const read=document.createElement("canvas").getContext("2d");
      const colors=new Set();
      await until(()=>{
        read.drawImage(b.video,0,0);const c=read.getImageData(10,10,1,1).data;
        if(c[0]>160)colors.add("red");if(c[2]>160)colors.add("blue");
        return colors.size===2;
      },"remote frames must change");
      if(!audible(a.v,880)||!audible(b.v,1320))throw Error("voice alongside screen");
      console.log("Decoded two changing video frames with two-way audio");
      await a.v.stopScreen();
      await b.v.unpull("session-A:A-screen");
      const stopped=screen.getTracks().every(t=>t.readyState==="ended");
      await until(()=>audible(a.v,880)&&audible(b.v,1320),"voice after screen ends");
      return {initial,changed,colors:[...colors],stopped};
    } catch(e) {
      console.log(JSON.stringify({reason:e.message,a:spectrum(a.v),b:spectrum(b.v),pc:[a,b].map(x=>[x.bridge.connectionState,x.v.pc?.connectionState])}));
      throw e;
    } finally {
      clearInterval(clock);
      for(const {v,bridge} of Object.values(agents)){v.leave();bridge.close();}
      for(const o of generated)o.stop();await audio.close();
    }
  });
  assert.equal(result.stopped,true);assert.equal(result.colors.length,2);
  console.log("PASS Chromium WebRTC loopback",JSON.stringify(result));
} finally {await browser.close();}
