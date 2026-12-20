// Голос и экран через Cloudflare Realtime (SFU).
// Одно RTCPeerConnection на клиента: свои дорожки «push», чужие «pull».
// Все переговоры (offer/answer) идут строго по очереди, чтобы не мешать друг другу.

const ICE = [{ urls: "stun:stun.cloudflare.com:3478" }];

// WebView2 can recycle an audio extension ID for video after a remote offer.
// Keep negotiated mappings first, then allocate unused IDs for new extensions.
// Voice uses one max-bundle transport. Do not edit remote descriptions or answers.
export function bundledOffer(offer, previous) {
  const pattern = /^a=extmap:(\d+)(\/\w+)?[ \t]+((?:urn:ietf:params:rtp-hdrext:encrypt[ \t]+)?\S+)/gm;
  const byId = new Map(), byUri = new Map();
  function reserve(id, uri) {
    if (!byId.has(id) && !byUri.has(uri)) {
      byId.set(id, uri);
      byUri.set(uri, id);
    }
  }
  const lines = [...offer.sdp.matchAll(pattern)];
  const active = new Set(lines.map(m => m[3]));
  for (const [, id, , uri] of (previous?.sdp || "").matchAll(pattern)) {
    if (active.has(uri)) reserve(Number(id), uri);
  }
  for (const [, id, , uri] of lines) reserve(Number(id), uri);
  const max = /^a=extmap-allow-mixed$/m.test(offer.sdp) ? 255 : 14;
  const sdp = offer.sdp.replace(pattern, (line, id, direction, uri) => {
    if (!byUri.has(uri)) {
      let next = 1;
      while (next <= max && (next === 15 || byId.has(next))) next++;
      if (next > max) throw new Error("Не хватает номеров расширений WebRTC");
      reserve(next, uri);
    }
    return line.replace(/^a=extmap:\d+/, "a=extmap:" + byUri.get(uri));
  });
  return sdp === offer.sdp ? offer : { type: offer.type, sdp };
}

async function localOffer(pc) {
  const offer = await pc.createOffer();
  await pc.setLocalDescription(bundledOffer(offer, pc.currentLocalDescription));
}

export class Voice {
  constructor({ rtc, me, onRemote, onSpeaking, onLevel, onConn }) {
    this.rtc = rtc; // (op, body) => Promise<body>, бросает Error с текстом
    this.me = me;
    this.onRemote = onRemote || (() => {});
    this.onSpeaking = onSpeaking || (() => {});
    this.onLevel = onLevel || (() => {});
    this.onConn = onConn || (() => {});
    this.q = Promise.resolve();
    this.pc = null;
    this.session = null;
    this.pulled = new Map(); // key -> { mid, userId, role, kind, track, nodes }
    this.byMid = new Map(); // mid -> key
    this.volumes = new Map(); // userId -> 0..200
    this.settings = {
      inputId: "default", outputId: "default", mode: "vad", vadThreshold: 18,
      noiseSuppression: true, echoCancellation: true, autoGainControl: true,
    };
    this.muted = false;
    this.deaf = false;
    this.pttDown = false;
    this.vadOpen = false;
    this.vadUntil = 0;
    this.screen = null; // { stream, transceivers }
    this.ctx = null;
    this.master = null;
  }

  queue(fn) {
    const p = this.q.then(fn, fn);
    this.q = p.catch(() => {});
    return p;
  }

  // ---------- микрофон ----------

  micConstraints() {
    const s = this.settings;
    return {
      audio: {
        deviceId: s.inputId && s.inputId !== "default" ? { exact: s.inputId } : undefined,
        noiseSuppression: s.noiseSuppression, echoCancellation: s.echoCancellation, autoGainControl: s.autoGainControl,
        channelCount: 1,
      },
    };
  }

  async openMic() {
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia(this.micConstraints());
    } catch (e) {
      // Выбранного микрофона больше нет: берём стандартный.
      if (this.settings.inputId !== "default") {
        this.settings.inputId = "default";
        stream = await navigator.mediaDevices.getUserMedia(this.micConstraints());
      } else throw e;
    }
    const track = stream.getAudioTracks()[0];
    // Копия дорожки всегда включена: по ней меряем громкость для «по голосу» и индикатора.
    const probe = track.clone();
    track.onended = () => this.setInput(this.settings.inputId).catch(() => {});
    return { track, probe };
  }

  audioCtx() {
    if (!this.ctx) {
      this.ctx = new AudioContext({ latencyHint: "interactive" });
      this.master = this.ctx.createGain();
      this.master.gain.value = this.deaf ? 0 : 1;
      this.master.connect(this.ctx.destination);
      this.applyOutput();
    }
    if (this.ctx.state === "suspended") this.ctx.resume().catch(() => {});
    return this.ctx;
  }

  async applyOutput() {
    if (!this.ctx?.setSinkId) return;
    try { await this.ctx.setSinkId(this.settings.outputId === "default" ? "" : this.settings.outputId); }
    catch { this.settings.outputId = "default"; try { await this.ctx.setSinkId(""); } catch {} }
  }

  watchMic(probe) {
    const ctx = this.audioCtx();
    if (this.micNodes) { try { this.micNodes.src.disconnect(); } catch {} }
    const src = ctx.createMediaStreamSource(new MediaStream([probe]));
    const an = ctx.createAnalyser();
    an.fftSize = 512;
    src.connect(an);
    this.micNodes = { src, an, buf: new Float32Array(an.fftSize) };
  }

  micLevel() {
    const n = this.micNodes;
    if (!n) return 0;
    n.an.getFloatTimeDomainData(n.buf);
    let sum = 0;
    for (const v of n.buf) sum += v * v;
    const rms = Math.sqrt(sum / n.buf.length);
    // 0..100, примерно как шкала в Discord.
    return Math.max(0, Math.min(100, Math.round((20 * Math.log10(rms + 1e-8) + 60) * 1.67)));
  }

  // Открыт ли микрофон прямо сейчас (с учётом режима, кнопки и тишины).
  transmitting() {
    if (this.muted || this.deaf) return false;
    return this.settings.mode === "ptt" ? this.pttDown : this.vadOpen;
  }

  applyGate() {
    if (this.mic) this.mic.track.enabled = this.transmitting();
  }

  setPtt(down) { this.pttDown = !!down; this.applyGate(); }
  setMuted(v) { this.muted = !!v; this.applyGate(); }
  setDeaf(v) {
    this.deaf = !!v;
    if (this.master) this.master.gain.value = this.deaf ? 0 : 1;
    this.applyGate();
  }

  // Смена микрофона на лету: новая дорожка подменяется без переподключения.
  async setInput(deviceId) {
    this.settings.inputId = deviceId || "default";
    if (!this.mic) return;
    const old = this.mic;
    const next = await this.openMic();
    if (this.micSender) await this.micSender.replaceTrack(next.track);
    this.mic = next;
    this.watchMic(next.probe);
    this.applyGate();
    old.track.onended = null;
    old.track.stop(); old.probe.stop();
  }

  async setOutput(deviceId) {
    this.settings.outputId = deviceId || "default";
    await this.applyOutput();
  }

  async reapplyProcessing() {
    if (this.mic) await this.setInput(this.settings.inputId);
  }

  // Микрофон без звонка: для шкалы в настройках.
  async startTest() {
    if (this.mic) return;
    this.test = await this.openMic();
    this.watchMic(this.test.probe);
  }

  stopTest() {
    if (!this.test) return;
    this.test.track.stop(); this.test.probe.stop();
    this.test = null;
    if (!this.mic) this.micNodes = null;
  }

  // ---------- звонок ----------

  async join(relayOnly=false) {
    return this.queue(async () => {
      this.stopTest();
      this.audioCtx();
      this.mic = await this.openMic();
      this.watchMic(this.mic.probe);
      this.applyGate();
      const s = await this.rtc("session",{turn:true});
      if(!this.mic)throw new Error("Звонок завершён");
      const servers=Array.isArray(s.iceServers)?s.iceServers:[];
      this.turnReady=servers.length>0;
      const pc = new RTCPeerConnection({ iceServers: [...ICE,...servers],
        iceTransportPolicy:relayOnly&&this.turnReady?"relay":"all", bundlePolicy: "max-bundle" });
      this.pc = pc;
      pc.ontrack = (e) => this.gotTrack(e);
      pc.onconnectionstatechange = () => this.onConn(pc.connectionState);

      this.session = s.sessionId;
      const tr = pc.addTransceiver(this.mic.track, { direction: "sendonly" });
      this.micSender = tr.sender;
      await this.limitBitrate(tr.sender, 64000);
      await localOffer(pc);
      // The SFU has no separate trickle endpoint. Give relay-only retries
      // time to gather TLS candidates before submitting the first offer.
      if(relayOnly && this.turnReady && pc.iceGatheringState!=="complete"){
        await new Promise(resolve=>{
          const done=()=>{clearTimeout(timer);pc.removeEventListener("icegatheringstatechange",check);resolve();};
          const check=()=>{if(pc.iceGatheringState==="complete")done();};
          const timer=setTimeout(done,2800);
          pc.addEventListener("icegatheringstatechange",check);
          check();
        });
      }
      const res = await this.rtc("push", {
        sessionDescription: { type: "offer", sdp: pc.localDescription.sdp },
        tracks: [{ location: "local", mid: tr.mid, trackName: `${this.me}-mic` }],
      });
      await pc.setRemoteDescription(res.sessionDescription);
      this.startMeters();
      return { session: this.session, tracks: this.myTracks() };
    });
  }

  myTracks() {
    const t = [{ name: `${this.me}-mic`, kind: "audio", role: "mic" }];
    if(this.camera)t.push({name:this.me+"-camera",kind:"video",role:"camera"});
    if (this.screen) {
      t.push({ name: `${this.me}-screen`, kind: "video", role: "screen" });
      if (this.screen.audio) t.push({ name: `${this.me}-screenaudio`, kind: "audio", role: "screenaudio" });
    }
    return t;
  }

  async limitBitrate(sender, bps) {
    try {
      const p = sender.getParameters();
      if (!p.encodings || !p.encodings.length) p.encodings = [{}];
      p.encodings[0].maxBitrate = bps;
      await sender.setParameters(p);
    } catch {}
  }

  leave() {
    this.camera?.stream.getTracks().forEach(t=>t.stop());this.camera=null;
    clearInterval(this.meterTimer);
    this.meterTimer = null;
    for (const key of [...this.pulled.keys()]) this.dropNodes(key);
    this.pulled.clear();
    this.byMid.clear();
    if (this.screen) { this.screen.stream.getTracks().forEach((t) => t.stop()); this.screen = null; }
    if (this.mic) { this.mic.track.onended = null; this.mic.track.stop(); this.mic.probe.stop(); this.mic = null; }
    this.micNodes = null;
    this.micSender = null;
    if (this.pc) { this.pc.ontrack = null; this.pc.onconnectionstatechange = null; this.pc.close(); this.pc = null; }
    this.session = null;
    this.q = Promise.resolve();
  }

  // Подписка на чужую дорожку.
  pull(userId, sessionId, track) {
    const key = `${sessionId}:${track.name}`;
    if (this.pulled.has(key)) return Promise.resolve();
    const rec={userId,role:track.role,kind:track.kind,mid:null,pending:true};
    this.pulled.set(key,rec);
    return this.queue(async () => {
      if (!this.pc || this.pulled.get(key)!==rec) return;
      const res = await this.rtc("pull", { tracks: [{ location: "remote", sessionId, trackName: track.name }] });
      const t = res.tracks?.[0];
      if (!t || t.errorCode || t.mid==null) throw new Error(t?.errorDescription || "дорожка недоступна");
      if(!this.pc)return;
      rec.mid=String(t.mid);
      if(this.pulled.get(key)===rec)this.byMid.set(rec.mid,key);
      if (res.requiresImmediateRenegotiation) {
        await this.pc.setRemoteDescription(res.sessionDescription);
        const answer = await this.pc.createAnswer();
        await this.pc.setLocalDescription(answer);
        await this.rtc("renegotiate", { sessionDescription: { type: "answer", sdp: this.pc.localDescription.sdp } });
      }
      rec.pending = false;
      if (rec.track && this.pulled.get(key)===rec) this.attach(key);
    }).catch(err=>{
      if(this.pulled.get(key)!==rec)return;
      this.dropNodes(key);
      this.pulled.delete(key);
      if(rec.mid!=null)this.byMid.delete(rec.mid);
      this.onRemote({type:"error",key,userId,role:track.role,kind:track.kind});
      throw err;
    });
  }

  gotTrack(e) {
    const mid = e.transceiver?.mid;
    const key = this.byMid.get(mid);
    if (!key) return;
    const rec = this.pulled.get(key);
    if (!rec) return;
    rec.track = e.track;
    this.attach(key);
  }

  attach(key) {
    const rec = this.pulled.get(key);
    if (!rec || rec.nodes || !rec.track) return;
    if (rec.kind === "audio") {
      const ctx = this.audioCtx();
      const stream = new MediaStream([rec.track]);
      // Chromium не отдаёт звук в WebAudio, пока поток не привязан к элементу.
      const el = new Audio();
      el.srcObject = stream;
      el.muted = true;
      el.play().catch(() => {});
      const src = ctx.createMediaStreamSource(stream);
      const gain = ctx.createGain();
      gain.gain.value = (this.volumes.get(rec.userId) ?? 100) / 100;
      const an = ctx.createAnalyser();
      an.fftSize = 512;
      src.connect(gain); gain.connect(this.master); src.connect(an);
      rec.nodes = { el, src, gain, an, buf: new Float32Array(512), speaking: false };
    } else {
      rec.nodes = { stream: new MediaStream([rec.track]) };
    }
    this.onRemote({ type: "added", key, userId: rec.userId, role: rec.role, kind: rec.kind, stream: rec.nodes.stream });
  }

  dropNodes(key) {
    const rec = this.pulled.get(key);
    if (!rec?.nodes) return;
    const n = rec.nodes;
    if (n.src) { try { n.src.disconnect(); n.gain.disconnect(); } catch {} n.el.srcObject = null; }
    if (rec.kind === "audio" && n.speaking) this.onSpeaking(rec.userId, false);
    rec.nodes = null;
    this.onRemote({ type: "removed", key, userId: rec.userId, role: rec.role, kind: rec.kind });
  }

  // Отписка: закрываем свою принимающую сторону и договариваемся с SFU.
  unpull(key) {
    const rec = this.pulled.get(key);
    if (!rec) return Promise.resolve();
    this.dropNodes(key);
    this.pulled.delete(key);
    return this.queue(async () => {
      if (!this.pc || !rec.mid) return;
      this.byMid.delete(rec.mid);
      await this.closeMids([rec.mid]);
    });
  }

  async closeMids(mids) {
    const trs = this.pc.getTransceivers().filter((t) => mids.includes(t.mid));
    trs.forEach((t) => { try { t.stop(); } catch {} });
    await localOffer(this.pc);
    const res = await this.rtc("close", {
      tracks: mids.map((mid) => ({ mid })),
      sessionDescription: { type: "offer", sdp: this.pc.localDescription.sdp },
      force: false,
    });
    if (res.sessionDescription) await this.pc.setRemoteDescription(res.sessionDescription);
  }

  // Привести подписки к нужному набору: { key: { userId, sessionId, track } }.
  sync(wanted) {
    for (const key of [...this.pulled.keys()]) if (!wanted[key]) this.unpull(key).catch(() => {});
    for (const [key, w] of Object.entries(wanted)) {
      if (!this.pulled.has(key)) this.pull(w.userId, w.sessionId, w.track).catch((e) => console.warn("pull", e));
    }
  }

  setVolume(userId, v) {
    this.volumes.set(userId, v);
    for (const rec of this.pulled.values()) if (rec.userId === userId && rec.nodes?.gain) rec.nodes.gain.gain.value = v / 100;
  }

  // ---------- экран ----------

  async startCamera(quality) {
    const pc = this.pc;
    const height=quality==="hd"?720:quality==="full"?1080:480;
    const stream=await navigator.mediaDevices.getUserMedia({video:{height:{ideal:height,max:height},frameRate:{ideal:24,max:30}},audio:false});
    const added = [];
    return this.queue(async () => {
      try {
        if (!pc || this.pc !== pc) throw new Error("сначала зайди в звонок");
        if (this.camera) throw new Error("камера уже включена");
        const v = stream.getVideoTracks()[0];
        const a = stream.getAudioTracks()[0];
        v.contentHint = "motion";
        const tv = pc.addTransceiver(v, { direction: "sendonly" });
        added.push(tv);
        await this.limitBitrate(tv.sender, height===480?480000:height===720?1100000:1900000);
        const ta = a ? pc.addTransceiver(a, { direction: "sendonly" }) : null;
        if (ta) added.push(ta);
        await localOffer(pc);
        const tracks = [{ location: "local", mid: tv.mid, trackName: `${this.me}-camera` }];
        if (ta) tracks.push({ location: "local", mid: ta.mid, trackName: `${this.me}-cameraaudio` });
        const res = await this.rtc("push", { sessionDescription: { type: "offer", sdp: pc.localDescription.sdp }, tracks });
        await pc.setRemoteDescription(res.sessionDescription);
        this.camera = { stream, video: tv, audio: ta };
        v.onended = () => this.stopCamera().catch(()=>{}).finally(() => this.onCameraEnded?.());
        return stream;
      } catch (err) {
        stream.getTracks().forEach(t => t.stop());
        if (added.length && pc.signalingState === "have-local-offer") {
          await pc.setLocalDescription({type:"rollback"}).catch(() => {});
        }
        for (const tr of added) { try { tr.stop(); } catch {} }
        throw err;
      }
    });
  }

  stopCamera() {
    if (!this.camera) return Promise.resolve();
    const s = this.camera;
    this.camera = null;
    s.stream.getTracks().forEach((t) => { t.onended = null; t.stop(); });
    return this.queue(async () => {
      if (!this.pc) return;
      await this.closeMids([s.video.mid, s.audio?.mid].filter(Boolean));
    });
  }

  async startScreen(quality) {
    const pc = this.pc;
    const fps = quality === "smooth" ? 60 : quality==="eco"?15:30;const height=quality==="eco"?480:quality==="hd"?720:1080;
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: fps, max: fps }, height: { ideal: height, max: height } },
      audio: true,
    });
    const added = [];
    return this.queue(async () => {
      try {
        if (!pc || this.pc !== pc) throw new Error("сначала зайди в звонок");
        if (this.screen) throw new Error("экран уже показывается");
        const v = stream.getVideoTracks()[0];
        const a = stream.getAudioTracks()[0];
        v.contentHint = quality === "smooth" ? "motion" : "detail";
        const tv = pc.addTransceiver(v, { direction: "sendonly" });
        added.push(tv);
        await this.limitBitrate(tv.sender, quality === "smooth" ? 6000000 : quality==="eco"?550000:quality==="hd"?1600000:3500000);
        const ta = a ? pc.addTransceiver(a, { direction: "sendonly" }) : null;
        if (ta) added.push(ta);
        await localOffer(pc);
        const tracks = [{ location: "local", mid: tv.mid, trackName: `${this.me}-screen` }];
        if (ta) tracks.push({ location: "local", mid: ta.mid, trackName: `${this.me}-screenaudio` });
        const res = await this.rtc("push", { sessionDescription: { type: "offer", sdp: pc.localDescription.sdp }, tracks });
        await pc.setRemoteDescription(res.sessionDescription);
        this.screen = { stream, video: tv, audio: ta };
        v.onended = () => this.stopScreen().catch(()=>{}).finally(() => this.onScreenEnded?.());
        return stream;
      } catch (err) {
        stream.getTracks().forEach(t => t.stop());
        if (added.length && pc.signalingState === "have-local-offer") {
          await pc.setLocalDescription({type:"rollback"}).catch(() => {});
        }
        for (const tr of added) { try { tr.stop(); } catch {} }
        throw err;
      }
    });
  }

  stopScreen() {
    if (!this.screen) return Promise.resolve();
    const s = this.screen;
    this.screen = null;
    s.stream.getTracks().forEach((t) => { t.onended = null; t.stop(); });
    return this.queue(async () => {
      if (!this.pc) return;
      await this.closeMids([s.video.mid, s.audio?.mid].filter(Boolean));
    });
  }

  // ---------- индикаторы ----------

  startMeters() {
    clearInterval(this.meterTimer);
    let lastLocal = false;
    this.meterTimer = setInterval(() => {
      const lvl = this.micLevel();
      this.onLevel(lvl);
      const now = performance.now();
      if (lvl >= this.settings.vadThreshold) this.vadUntil = now + 350;
      const open = now < this.vadUntil;
      if (open !== this.vadOpen) { this.vadOpen = open; this.applyGate(); }
      const talking = this.transmitting() && lvl >= Math.min(this.settings.vadThreshold, 25);
      if (talking !== lastLocal) { lastLocal = talking; this.onSpeaking(this.me, talking); }
      for (const rec of this.pulled.values()) {
        const n = rec.nodes;
        if (!n?.an || rec.role !== "mic") continue;
        n.an.getFloatTimeDomainData(n.buf);
        let sum = 0;
        for (const v of n.buf) sum += v * v;
        const sp = Math.sqrt(sum / n.buf.length) > 0.012;
        if (sp !== n.speaking) { n.speaking = sp; this.onSpeaking(rec.userId, sp); }
      }
    }, 60);
  }

  async ping() {
    if (!this.pc) return null;
    try {
      const stats = await this.pc.getStats();
      for (const r of stats.values()) {
        if (r.type === "candidate-pair" && r.nominated && r.currentRoundTripTime != null) {
            const c=stats.get(r.localCandidateId);
            this.route=c?.candidateType==="relay"?"TURN · "+(c.relayProtocol||"").toUpperCase():"Прямой";
            return Math.round(r.currentRoundTripTime * 1000);
          }
      }
    } catch {}
    return null;
  }
}