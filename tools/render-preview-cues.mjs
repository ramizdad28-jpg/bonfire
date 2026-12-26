// Renders the short temporary cues from the existing Zareg 1.0 oscillator bank.
// No external service, key or live connection. 24 kHz mono PCM, quiet peaks.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { runInNewContext } from "node:vm";
const root=new URL("../app/ui/",import.meta.url);
const app=readFileSync(new URL("app.js",root),"utf8");
const bank=runInNewContext("("+app.slice(app.indexOf("const SFX = ")+12,app.indexOf("};",app.indexOf("const SFX = "))+1)+")");
const rate=24000;
const voices={msg:"msg",dm:"dm",join:"join",leave:"leave",error:"deaf",mute:"mute",unmute:"unmute"};
mkdirSync(new URL("cues/",root),{recursive:true});
for (const [file,kind] of Object.entries(voices)) {
  const tones=bank[kind];
  const seconds=Math.max(...tones.map(([,at,len=.11])=>at+len+.14));
  const floats=new Float64Array(Math.ceil(seconds*rate));
  for (const [hz,at,len=.11,amp=1] of tones) {
    for(let i=0;i<floats.length;i++){
      const t=i/rate-at-.005;
      if(t<0||t>=len+.12)continue;
      const phase=t*hz*2*Math.PI;
      const shape=Math.min(1,t/.008)*Math.exp(-5*Math.max(0,t-.008)/(len+.12))*Math.min(1,(len+.12-t)/.012);
      floats[i]+=amp*shape*(Math.sin(phase)+.18*2/Math.PI*Math.asin(Math.sin(phase*2)));
    }
  }
  const rms=Math.sqrt(floats.reduce((s,x)=>s+x*x,0)/floats.length);
  const gain=Math.min(.18/Math.max(...floats.map(Math.abs)),.032/rms);
  const wav=Buffer.alloc(44+floats.length*2);
  wav.write("RIFF");wav.writeUInt32LE(wav.length-8,4);wav.write("WAVEfmt ",8);
  wav.writeUInt32LE(16,16);wav.writeUInt16LE(1,20);wav.writeUInt16LE(1,22);
  wav.writeUInt32LE(rate,24);wav.writeUInt32LE(rate*2,28);wav.writeUInt16LE(2,32);wav.writeUInt16LE(16,34);
  wav.write("data",36);wav.writeUInt32LE(wav.length-44,40);
  floats.forEach((v,i)=>wav.writeInt16LE(Math.round(v*gain*32767),44+2*i));
  writeFileSync(new URL("cues/"+file+".wav",root),wav);
}
