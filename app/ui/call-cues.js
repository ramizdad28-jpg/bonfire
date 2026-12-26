// All call cues are local stereo recordings. Keep the decoded samples across calls,
// but give each playback its own output device, gain and lifetime.
const decoded = new Map();

// Local calendar days, including both boundaries. Compute at each call so
// crossing midnight or changing time zones does not require restarting.
export function winterSeason(date=new Date()) {
  const month=date.getMonth(),day=date.getDate();
  return (month===11 && day>=20)||(month===0 && day<=20);
}
export function callCueName(incoming,winter,date=new Date()){
  if(!incoming)return "outgoing";
  return (winter??winterSeason(date))?"incoming-winter":"incoming";
}
async function loadCue(ctx, name) {
  const key = name + ":" + ctx.sampleRate;
  if (!decoded.has(key)) {
    const packed = globalThis.zaregWav?.[name+".wav"];
    const audio = packed ? ctx.decodeAudioData(Uint8Array.from(atob(packed.split(",")[1]),c=>c.charCodeAt(0)).buffer) :
      fetch(new URL("./"+name+".wav",import.meta.url), {redirect:"error"}).then(async response => {
      if (!response.ok) throw Error("Нет файла рингтона");
      return ctx.decodeAudioData(await response.arrayBuffer());
    });
    decoded.set(key, audio);
    audio.catch(() => decoded.delete(key));
  }
  return decoded.get(key);
}

export function playCallCue(incoming, {volume, output, seconds, onError, winter=false, onFallback}) {
  const ctx = new AudioContext();
  const source = ctx.createBufferSource();
  const gain = ctx.createGain();
  let stopped = false, started = false, closed = false;
  function release() {
    if (closed) return;
    stopped = closed = true;
    source.disconnect();
    gain.disconnect();
    ctx.close().catch(() => {});
  }
  function stop() {
    if (stopped) return;
    stopped = true;
    if (!started || ctx.state !== "running") return release();
    // A very short fade lets an answer or a preview switch land between notes.
    gain.gain.cancelScheduledValues(ctx.currentTime);
    gain.gain.setTargetAtTime(0, ctx.currentTime, .007);
    source.stop(ctx.currentTime + .04);
    setTimeout(release, 100);
  }
  stop.setVolume = value => {
    if (!stopped) gain.gain.setTargetAtTime(value, ctx.currentTime, .018);
  };
  source.onended = release;
  gain.gain.value = volume;
  source.connect(gain);
  gain.connect(ctx.destination);
  (async () => {
    if (output && output !== "default" && ctx.setSinkId) {
      try { await ctx.setSinkId(output); } catch { /* Use the system default. */ }
    }
    if (stopped) return;
    if (ctx.state === "suspended") await ctx.resume();
    if (stopped) return;
    const name=callCueName(incoming,winter);
    let cue;
    try{cue=await loadCue(ctx,name);}
    catch(error){
      if(stopped)return;
      if(name!=="incoming-winter")throw error;
      cue=await loadCue(ctx,"incoming");
      if(!stopped)onFallback?.();
    }
    if (stopped) return;
    source.buffer = cue;
    if (seconds) {
      // The audio clock keeps the pauses and the deadline even when minimized.
      source.loop = true;
      source.start(ctx.currentTime, 0, seconds);
    } else {
      source.start();
    }
    started = true;
  })().catch(() => {
    if (!stopped) onError();
    release();
  });
  return stop;
}