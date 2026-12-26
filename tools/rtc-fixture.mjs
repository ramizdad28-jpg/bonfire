// The only SFU in this test is a set of forwarding peers in a third Chromium page.
// The clients still use the real Hub.room/session checks and RTC intent messages.
export async function makeTestSFU(browser) {
  const page=await browser.newPage();
  await page.route("**/*",route=>route.fulfill({contentType:"text/html",body:"<title>Isolated media forwarder</title>"}));
  await page.goto("http://127.0.0.1:3100/");
  await page.evaluate(()=>{
    const sessions=new Map();
    const gather=pc=>new Promise((resolve,reject)=>{
      if(pc.iceGatheringState==="complete")return resolve();
      const t=setTimeout(()=>reject(Error("No local ICE candidates")),4500);
      pc.onicegatheringstatechange=()=>{
        if(pc.iceGatheringState==="complete"){clearTimeout(t);pc.onicegatheringstatechange=null;resolve();}
      };
    });
    let count=0;
    window.handleSignal=async(path,body)=>{
      if(path==="new"){
        const sessionId="cloud-test-"+(++count);
        const pc=new RTCPeerConnection({iceServers:[],bundlePolicy:"max-bundle"});
        sessions.set(sessionId,{pc,tracks:new Map()});
        return {sessionId};
      }
      const [id,op,kind]=path.split("/");
      const {pc,tracks}=sessions.get(id);
      if(op==="renegotiate"){
        await pc.setRemoteDescription(body.sessionDescription);return {};
      }
      if(op!=="tracks")throw Error("unexpected signaling method");
      if(kind==="close" || body.tracks[0].location==="local"){
        await pc.setRemoteDescription(body.sessionDescription);
        if(kind!=="close")for(const {mid,trackName} of body.tracks){
          const tr=pc.getTransceivers().find(t=>t.mid===mid);
          if(!tr)throw Error("missing transceiver");
          const live=tr.receiver.track;
          tracks.set(trackName,live);
          if(live.kind==="audio"){
            const player=new Audio();player.muted=true;player.srcObject=new MediaStream([live]);player.play().catch(()=>{});
            document.body.append(player);
          }
        }
        await pc.setLocalDescription(await pc.createAnswer());
        await gather(pc);
        return {sessionDescription:pc.localDescription.toJSON()};
      }
      const {sessionId,trackName}=body.tracks[0];
      const input=sessions.get(sessionId)?.tracks.get(trackName);
      if(!input)throw Error("missing source");
      const tr=pc.addTransceiver(input,{direction:"sendonly"});
      await pc.setLocalDescription(await pc.createOffer());
      return {tracks:[{mid:tr.mid}],requiresImmediateRenegotiation:true,sessionDescription:pc.localDescription.toJSON()};
    };
  });
  const errors=[];
  globalThis.zaregTestSFU=async(url,{body})=>{
    const route=new URL(url).pathname.split("/sessions/")[1];
    if(!route)throw Error("No outbound HTTP allowed");
    try{
      const data=await page.evaluate(([route,body])=>window.handleSignal(route,body),[route,body?JSON.parse(body):{}]);
      return Response.json(data);
    }catch(e){errors.push(e.message);console.error("Local SFU",e.message);return Response.json({errorCode:"fixture",errorDescription:e.message},{status:500});}
  };
  return errors;
}

// Playwright init script. Only the native shell, capture sources and audio probes
// are simulated. No production transport, rendering, state or Voice methods are replaced.
export function testShell({hz,account}) {
  window.alerts=[];
  window.__TAURI__={
    window:{getCurrentWindow:()=>({})},
    event:{listen:async()=>()=>{}},
    core:{invoke:async(cmd,args)=>{
      if(cmd==="server")return location.origin;
      if(cmd==="version")return "test";
      if(cmd==="protect_login")return args.key==="bf-"+String(account).repeat(48)?"fixture-account":"invalid";
      if(cmd==="restore_login")return "bf-"+(args.cipher==="fixture-account"?String(account):"9").repeat(48);
      if(cmd==="notify_desktop"){window.alerts.push(args.body);return;}
      if(cmd==="relay"){
        const res=await fetch("/api/relay",{method:"POST",body:args.payload,headers:{authorization:"Bearer "+args.token}});
        if(!res.ok)throw String(res.status);
        return res.text();
      }
      return null;
    }}
  };
  const Base=window.RTCPeerConnection;
  window.RTCPeerConnection=class extends Base{
    constructor(opts){
      super({...opts,iceServers:[]});
      window.peer=this;
      this.addEventListener("track",ev=>{
        if(ev.track.kind!=="audio")return;
        const ctx=new AudioContext(),an=ctx.createAnalyser();
        const src=ctx.createMediaStreamSource(new MediaStream([ev.track]));
        an.smoothingTimeConstant=0;an.fftSize=1024;
        src.connect(an);const monitor=ctx.createGain();monitor.gain.value=0;an.connect(monitor);monitor.connect(ctx.destination);ctx.resume();
        window.monitor={ctx,an,src,monitor,track:ev.track,pc:this};
        window.spectrum=()=>{
          // Chrome can retain the final FFT frame even after a context closed.
          if(ctx.state!=="running"||window.peer!==this||this.connectionState!=="connected"||
              ev.track.readyState!=="live"||ev.track.muted)return {hz:0,db:-150,live:false};
          const data=new Float32Array(an.frequencyBinCount);an.getFloatFrequencyData(data);
          const db=Math.max(...data);
          return {hz:Math.round(data.indexOf(db)*ctx.sampleRate/an.fftSize),db:Number.isFinite(db)?Math.round(db):-150,live:true};
        };
        ev.track.addEventListener("ended",()=>ctx.close().catch(()=>{}));
      });
    }
  };
  window.spectrum=()=>({hz:0,db:-150});
  window.deviceStreams=[];
  navigator.mediaDevices.getUserMedia=async({audio})=>{
    if(window.denyTestInput)throw new DOMException("Test permission","NotAllowedError");
    const ctx=new AudioContext(),osc=ctx.createOscillator(),gain=ctx.createGain(),sink=ctx.createMediaStreamDestination();
    osc.frequency.value=audio.deviceId?.exact==="virtual-2"?1320:hz;
    gain.gain.value=.18;osc.connect(gain);gain.connect(sink);osc.start();await ctx.resume();
    window.deviceStreams.push(sink.stream);
    return sink.stream;
  };
  navigator.mediaDevices.enumerateDevices=async()=>[
    {kind:"audioinput",label:"Тестовый вход",deviceId:"default"},
    {kind:"audioinput",label:"Второй вход",deviceId:"virtual-2"}
  ];
  navigator.mediaDevices.getDisplayMedia=async()=>{
    const canvas=document.createElement("canvas"),ctx=canvas.getContext("2d");
    canvas.width=480;canvas.height=270;
    let num=0;
    const stream=window.screenTest=canvas.captureStream(12);
    const interval=setInterval(()=>{
      if(stream.getVideoTracks()[0].readyState==="ended"){clearInterval(interval);return;}
      ctx.fillStyle=++num%10<5?"#ea412a":"#104ce7";ctx.fillRect(0,0,480,270);
      ctx.fillStyle="white";ctx.font="26px sans-serif";ctx.fillText("Zareg · "+num,40,74);
    },75);
    return stream;
  };
}
