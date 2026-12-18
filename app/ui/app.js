import { Voice } from "./voice.js";

// ---------- окружение ----------

const T = window.__TAURI__;
const invoke = (cmd, args) => (T ? T.core.invoke(cmd, args) : Promise.reject(new Error("нет Tauri")));
const listen = (ev, fn) => (T ? T.event.listen(ev, fn) : Promise.resolve(() => {}));
const $ = (id) => document.getElementById(id);
const el = (tag, attrs = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === "class") e.className = v;
    else if (k === "style") e.style.cssText = v;
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v === true ? "" : v);
  }
  for (const k of kids.flat()) if (k != null && k !== false) e.append(k instanceof Node ? k : String(k));
  return e;
};
const svg = (paths) => {
  const s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  s.setAttribute("viewBox", "0 0 24 24");
  s.innerHTML = paths;
  return s;
};
const ICON_VOICE = '<path d="M11 5 6 9H3v6h3l5 4z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/>';

// ---------- сохранённое ----------

const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem("bonfire." + k)) ?? d; } catch { return d; } },
  set(k, v) { localStorage.setItem("bonfire." + k, JSON.stringify(v)); },
};
let auth = null;
const prefs = Object.assign({
  voice: {}, pttCode: "KeyV", pttVk: 0x56, pttLabel: "V", volumes: {}, channel: null, quality: "detail", status: "",
  sounds: true, soundVol: 0.8, pttClick: false, msgSound: true,
}, store.get("prefs", {}));
const savePrefs = () => store.set("prefs", prefs);

// ---------- состояние ----------

const S = {
  me: null, users: new Map(), channels: [], presence: {}, realtime: false,
  text: null, dms: new Map(), msgs: new Map(), more: new Map(), unread: new Map(),
  room: null, joining: false, speaking: new Set(), watching: null, typing: new Map(),
  fresh: new Map(), // кто только что зашёл в голос и какие сообщения только что пришли (для анимации)
};
let ws = null, wsTimer = null, wsBackoff = 1000, rpcId = 0;
const rpcWait = new Map();
let voice = null;

const fmtTime = (ts) => new Date(ts).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
const fmtDay = (ts) => {
  const d = new Date(ts), now = new Date();
  const y = new Date(now); y.setDate(now.getDate() - 1);
  if (d.toDateString() === now.toDateString()) return "Сегодня";
  if (d.toDateString() === y.toDateString()) return "Вчера";
  return d.toLocaleDateString("ru-RU", { day: "numeric", month: "long" });
};
const user = (id) => S.users.get(id) || { id, name: "?", color: "#5A524B" };
const isDm = (ch) => typeof ch === "string" && ch.startsWith("dm:");
const dmWith = (uid) => "dm:" + [S.me.id, uid].sort().join(":");
const dmOther = (ch) => ch.split(":").slice(1).find((id) => id !== S.me.id) || S.me.id;
const initial = (name) => (name || "?").trim().charAt(0).toUpperCase();
const avatar = (u, extra = "") => {
  const a = el("span", { class: `avatar ${extra}`, "data-uid": u.id, style: `background:${u.color}` }, initial(u.name));
  if (S.speaking.has(u.id)) a.classList.add("speaking");
  return a;
};

function toast(text, ms = 4000) {
  const t = $("toast");
  t.textContent = text;
  t.classList.remove("hidden");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.add("hidden"), ms);
}

function bump(id) {
  const b = $(id); if (!b) return;
  b.classList.remove("bump"); void b.offsetWidth; b.classList.add("bump");
}

// ---------- звуки интерфейса ----------
// Всё синтезируется на лету (без файлов): мягкие «деревянные» тоны, тише голоса друзей.
// Идут в тот же «Вывод звука», что и голос.
const SFX = {
  join:     [[523, 0], [659, .07], [784, .14]],
  leave:    [[784, 0], [659, .07], [523, .14]],
  peerIn:   [[587, 0], [880, .08]],
  peerOut:  [[880, 0], [587, .08]],
  mute:     [[440, 0, .07], [330, .05, .09]],
  unmute:   [[330, 0, .07], [440, .05, .09]],
  deaf:     [[392, 0, .08], [294, .06, .08], [220, .12, .12]],
  undeaf:   [[220, 0, .08], [294, .06, .08], [392, .12, .12]],
  msg:      [[988, 0, .12, .5]],
  dm:       [[784, 0, .1, .6], [1175, .09, .16, .6]],
  shareOn:  [[392, 0], [523, .06], [659, .12], [1047, .18, .2]],
  shareOff: [[1047, 0], [659, .06], [392, .12, .14]],
  watch:    [[659, 0, .08], [988, .06, .12]],
  ptt:      [[1400, 0, .025, .25]],
};
let sfxCtx = null, sfxLast = {};
async function sfxContext() {
  const ctx = voice?.ctx;
  if (ctx) return ctx;
  if (!sfxCtx) {
    sfxCtx = new AudioContext();
    const out = prefs.voice?.outputId;
    if (out && out !== "default" && sfxCtx.setSinkId) try { await sfxCtx.setSinkId(out); } catch {}
  }
  if (sfxCtx.state === "suspended") await sfxCtx.resume().catch(() => {});
  return sfxCtx;
}
async function sfx(kind) {
  if (!prefs.sounds) return;
  if (kind === "ptt" && !prefs.pttClick) return;
  if (prefs.deaf && kind !== "deaf" && kind !== "undeaf") return;
  const now = Date.now();
  if (now - (sfxLast[kind] || 0) < (kind === "msg" || kind === "dm" ? 900 : 120)) return;
  sfxLast[kind] = now;
  try {
    const ctx = await sfxContext();
    const vol = 0.09 * prefs.soundVol;
    const bus = ctx.createGain(); bus.gain.value = vol;
    const lp = ctx.createBiquadFilter(); lp.type = "lowpass"; lp.frequency.value = 3200;
    bus.connect(lp); lp.connect(ctx.destination);
    const t0 = ctx.currentTime + 0.01;
    for (const [f, at, len = 0.11, lvl = 1] of SFX[kind] || []) {
      for (const [mult, type, amp] of [[1, "sine", 1], [2, "triangle", 0.18]]) {
        const o = ctx.createOscillator(), g = ctx.createGain();
        o.type = type; o.frequency.value = f * mult;
        const s = t0 + at;
        g.gain.setValueAtTime(0.0001, s);
        g.gain.exponentialRampToValueAtTime(lvl * amp, s + 0.008);
        g.gain.exponentialRampToValueAtTime(0.0001, s + len + 0.12);
        o.connect(g); g.connect(bus);
        o.start(s); o.stop(s + len + 0.15);
      }
    }
  } catch {}
}

// ---------- окно ----------

if (T) {
  const w = T.window.getCurrentWindow();
  $("winMin").onclick = () => w.minimize();
  $("winMax").onclick = () => w.toggleMaximize();
  $("winClose").onclick = () => w.close();
} else {
  ["winMin", "winMax", "winClose"].forEach((id) => $(id).classList.add("hidden"));
}

// ---------- вход ----------

// Адрес сервера вшит в приложение при сборке (src-tauri/server.txt).
async function serverUrl() {
  const s = await invoke("server");
  const url = new URL(s);
  if (url.protocol !== "https:" || url.origin !== s.replace(/\/+$/, "")) throw new Error("Проверь адрес сервера");
  return url.origin;
}
async function remember(key) {
  const cipher = await invoke("protect_login", { key });
  if (await invoke("restore_login", { cipher }) !== key) throw new Error("Не удалось сохранить ключ");
  store.set("auth", { cipher });
}
async function resume() {
  const saved = store.get("auth", null);
  if (!saved) return showLogin();
  try {
    const server = await serverUrl();
    if (saved.server && saved.server.replace(/\/+$/, "") !== server) return showLogin("Сервер изменился. Введи ключ заново.");
    const key = saved.cipher ? await invoke("restore_login", { cipher: saved.cipher }) : saved.key;
    if (!/^bf-[0-9a-f]{48}$/.test(key)) return showLogin();
    if (!saved.cipher) await remember(key);
    auth = { server, key };
    start();
  } catch { showLogin("Не удалось прочитать сохранённый ключ Windows. Введи ключ заново."); }
}

$("loginForm").onsubmit = async (e) => {
  e.preventDefault();
  const text = $("loginKey").value.trim();
  const key = (text.match(/bf-[0-9a-f]{48}/) || [])[0];
  $("loginError").textContent = "";
  if (!key) { $("loginError").textContent = "Это не похоже на ключ Bonfire: он начинается с bf- и дальше 48 знаков"; return; }
  try {
    const server = await serverUrl();
    await remember(key);
    auth = { server, key };
    $("loginKey").value = "";
    start();
  } catch { $("loginError").textContent = "Не удалось сохранить ключ Windows."; }
};

$("setupForm").onsubmit = (e) => {
  e.preventDefault();
  $("setupError").textContent = "";
  send({ t: "profile", name: $("setupName").value, handle: $("setupHandle").value });
};

function showSetup() {
  $("main").classList.add("hidden");
  $("setup").classList.remove("hidden");
  $("setupName").value = S.me?.name || "";
  $("setupName").focus();
}

function showLogin(err) {
  $("setup").classList.add("hidden");
  $("login").classList.remove("hidden");
  $("main").classList.add("hidden");
  $("loginError").textContent = err || "";
}

// ---------- соединение ----------

function start() {
  $("login").classList.add("hidden");
  $("main").classList.remove("hidden");
  $("serverName").textContent = "· " + new URL(auth.server).hostname.split(".")[0];
  connect();
}

function connect() {
  clearTimeout(wsTimer);
  const url = auth.server.replace(/^http/, "ws") + "/api/ws";
  ws = new WebSocket(url);
  ws.onopen = () => { ws.send(JSON.stringify({ t: "hello", key: auth.key, privateMedia: true })); };
  ws.onmessage = (e) => onMessage(JSON.parse(e.data));
  ws.onclose = (e) => {
    for (const [, w] of rpcWait) w.reject(new Error("связь пропала"));
    rpcWait.clear();
    if (e.code === 4003) {
      if (voice) { voice.leave(); voice = null; }
      S.room = null;
      store.set("auth", null); auth = null;
      return showLogin("Ключ не подходит или его отозвали. Попроси новый.");
    }
    const wasRoom = S.room;
    if (voice) { voice.leave(); voice = null; }
    S.room = null;
    S.rejoin = wasRoom || S.rejoin;
    renderAll();
    wsTimer = setTimeout(connect, wsBackoff);
    wsBackoff = Math.min(wsBackoff * 2, 15000);
  };
}
setInterval(() => { if (ws?.readyState === 1) ws.send('{"t":"ping"}'); }, 25000);

const send = (m) => { if (ws?.readyState === 1) ws.send(JSON.stringify(m)); };

function rtc(op, body) {
  return new Promise((resolve, reject) => {
    const id = ++rpcId;
    rpcWait.set(id, { resolve, reject });
    send({ t: "rtc", id, op, body });
    setTimeout(() => { if (rpcWait.delete(id)) reject(new Error("сервер голоса не ответил")); }, 15000);
  });
}

function onMessage(m) {
  switch (m.t) {
    case "ready": {
      wsBackoff = 1000;
      S.me = m.me; S.realtime = m.realtime;
      S.users = new Map(m.users.map((u) => [u.id, u]));
      S.channels = m.channels; S.presence = m.presence;
      S.dms = new Map((m.dms || []).map((d) => [d.channel, d.ts]));
      const texts = S.channels.filter((c) => c.kind === "text");
      S.text = texts.find((c) => c.id === prefs.channel)?.id || (S.dms.has(prefs.channel) ? prefs.channel : texts[0]?.id);
      S.msgs.clear();
      send({ t: "history", channel: S.text });
      if (prefs.status) send({ t: "status", status: prefs.status });
      if (!S.me.handle) { showSetup(); break; }
      $("setup").classList.add("hidden"); $("main").classList.remove("hidden");
      renderAll();
      if (S.rejoin) { const r = S.rejoin; S.rejoin = null; joinRoom(r); }
      break;
    }
    case "profile":
      if (!m.ok) { $("setupError").textContent = m.error; toast(m.error); break; }
      if (!S.me.handle) { S.me = m.me; $("setup").classList.add("hidden"); $("main").classList.remove("hidden"); sfx("join"); renderAll(); }
      else { S.me = m.me; toast("Сохранено"); renderMe(); }
      break;
    case "found": showFound(m); break;
    case "friend_request":
      sfx("dm"); toast(`${user(m.from).name} (@${user(m.from).handle}) хочет добавить тебя в друзья`, 7000);
      break;
    case "users": {
      const was = S.users;
      S.users = new Map(m.users.map((u) => [u.id, u]));
      for (const u of S.users.values()) if (u.rel === "friend" && was.get(u.id)?.rel === "out") { sfx("peerIn"); toast(`${u.name} теперь в друзьях`); }
      if (S.me?.handle) renderAll();
      break;
    }
    case "channels": S.channels = m.channels; renderChannels(); break;
    case "presence": onPresence(m.presence); break;
    case "history": {
      const cur = S.msgs.get(m.channel) || [];
      const ids = new Set(cur.map((x) => x.id));
      S.msgs.set(m.channel, [...m.messages.filter((x) => !ids.has(x.id)), ...cur].sort((a, b) => a.id - b.id));
      S.more.set(m.channel, m.more);
      if (m.channel === S.text) renderMessages(cur.length === 0 ? "bottom" : "keep");
      break;
    }
    case "msg": {
      const msg = m.message;
      if (S.msgs.has(msg.channel)) S.msgs.get(msg.channel).push(msg);
      S.fresh.set("m" + msg.id, Date.now());
      if (msg.user_id !== S.me.id && prefs.msgSound && (document.hidden || msg.channel !== S.text || isDm(msg.channel))) sfx(isDm(msg.channel) ? "dm" : "msg");
      if (isDm(msg.channel)) S.dms.set(msg.channel, msg.ts);
      S.typing.delete(msg.user_id);
      if (msg.channel === S.text) renderMessages("auto");
      else { S.unread.set(msg.channel, (S.unread.get(msg.channel) || 0) + 1); renderChannels(); }
      if (msg.user_id !== S.me.id && (document.hidden || msg.channel !== S.text)) {
        toast(`${isDm(msg.channel) ? "Лично от " : ""}${user(msg.user_id).name}: ${msg.text || "картинка"}`);
      }
      if (isDm(msg.channel)) renderChannels();
      break;
    }
    case "msg_deleted":
      for (const list of S.msgs.values()) { const i = list.findIndex((x) => x.id === m.id); if (i >= 0) list.splice(i, 1); }
      renderMessages("keep");
      break;
    case "typing":
      if (m.channel === S.text) { S.typing.set(m.user, Date.now()); renderTyping(); }
      break;
    case "search": showSearch(m); break;
    case "rtc": {
      const w = rpcWait.get(m.id);
      if (!w) return;
      rpcWait.delete(m.id);
      m.error ? w.reject(new Error(m.error)) : w.resolve(m.body);
      break;
    }
    case "error": toast(m.error, 6000); break;
  }
}

// ---------- голос ----------

function onPresence(p) {
  const before = S.presence;
  S.presence = p;
  if (S.room) {
    for (const [id, st] of Object.entries(p)) {
      if (id === S.me.id) continue;
      const was = before[id]?.room === S.room, now = st.room === S.room;
      if (now && !was) { sfx("peerIn"); S.fresh.set(id, Date.now()); }
      if (was && !now) sfx("peerOut");
    }
    for (const id of Object.keys(before)) if (!p[id] && before[id].room === S.room && id !== S.me.id) sfx("peerOut");
  }
  if (S.watching && !p[S.watching]?.screen) stopWatching();
  syncPulls();
  renderChannels();
  renderPeople();
}

function syncPulls() {
  if (!voice || !S.room) return;
  const wanted = {};
  for (const [id, st] of Object.entries(S.presence)) {
    if (id === S.me.id || st.room !== S.room || !st.session) continue;
    for (const t of st.tracks) {
      if (t.role === "mic" || (S.watching === id && (t.role === "screen" || t.role === "screenaudio"))) {
        wanted[`${st.session}:${t.name}`] = { userId: id, sessionId: st.session, track: t };
      }
    }
  }
  voice.sync(wanted);
}

function announce() {
  send({ t: "voice", room: S.room, session: voice?.session, tracks: voice ? voice.myTracks() : [],
    muted: !!voice?.muted, deaf: !!voice?.deaf, screen: !!voice?.screen });
}

async function joinRoom(roomId) {
  if (S.joining || S.room === roomId) return;
  if (!S.realtime) return toast("Голос ещё не настроен на сервере (нет ключа Realtime).", 7000);
  if (S.room) leaveRoom(true);
  S.joining = true;
  renderChannels();
  try {
    voice = new Voice({
      rtc, me: S.me.id,
      onRemote: onRemote,
      onSpeaking: (uid, on) => {
        on ? S.speaking.add(uid) : S.speaking.delete(uid);
        document.querySelectorAll(`.avatar[data-uid="${uid}"]`).forEach((a) => a.classList.toggle("speaking", on));
      },
      onLevel: (lvl) => updateMeter(lvl),
      onConn: (st) => setVoiceState(st),
    });
    Object.assign(voice.settings, prefs.voice);
    for (const [uid, v] of Object.entries(prefs.volumes)) voice.volumes.set(uid, v);
    voice.muted = !!prefs.muted;
    voice.deaf = !!prefs.deaf;
    voice.onScreenEnded = () => { sfx("shareOff"); announce(); renderVoiceBar(); };
    await voice.join();
    S.room = roomId;
    announce();
    sfx("join");
    S.fresh.set(S.me.id, Date.now());
    syncPulls();
  } catch (e) {
    toast("Не удалось подключить голос: " + e.message, 8000);
    if (voice) voice.leave();
    voice = null;
    S.room = null;
  } finally {
    S.joining = false;
    renderAll();
  }
}

function leaveRoom(silent) {
  if (!voice) return;
  stopWatching();
  voice.leave();
  voice = null;
  S.room = null;
  S.speaking.clear();
  send({ t: "voice", room: null });
  if (!silent) sfx("leave");
  renderAll();
}

function setVoiceState(st) {
  const s = $("voiceState"), box = s.parentElement;
  const map = { connected: "Голос подключён", connecting: "Подключаюсь…", new: "Подключаюсь…",
    disconnected: "Связь прерывается…", failed: "Нет связи с голосом", closed: "Отключено" };
  s.textContent = map[st] || st;
  box.classList.toggle("bad", st !== "connected");
}
setInterval(async () => {
  if (!voice || voice.pc?.connectionState !== "connected") return;
  const ms = await voice.ping();
  if (ms != null) $("voiceState").textContent = `Голос подключён · ${ms} мс`;
}, 3000);

function onRemote(ev) {
  if (ev.role === "screen" && ev.userId === S.watching) {
    $("stageVideo").srcObject = ev.type === "added" ? ev.stream : null;
  }
}

function watch(uid) {
  S.watching = uid;
  sfx("watch");
  $("stage").classList.remove("hidden");
  $("stageTitle").textContent = `${user(uid).name} показывает экран`;
  $("stageVideo").srcObject = null;
  syncPulls();
}

function stopWatching() {
  if (!S.watching) return;
  S.watching = null;
  $("stage").classList.add("hidden");
  $("stageVideo").srcObject = null;
  syncPulls();
}
$("stageClose").onclick = stopWatching;
$("stageFull").onclick = () => $("stageVideo").requestFullscreen?.();

$("leaveBtn").onclick = () => leaveRoom();
$("shareBtn").onclick = async () => {
  if (!voice) return;
  try {
    if (voice.screen) { await voice.stopScreen(); sfx("shareOff"); }
    else { await voice.startScreen(prefs.quality); sfx("shareOn"); }
  } catch (e) {
    if (e.name !== "NotAllowedError") toast("Экран: " + e.message, 6000);
  }
  announce();
  renderVoiceBar();
};

$("micBtn").onclick = () => {
  prefs.muted = !prefs.muted; savePrefs();
  voice?.setMuted(prefs.muted);
  sfx(prefs.muted ? "mute" : "unmute"); bump("micBtn");
  announce(); renderMe(); renderChannels();
};
$("deafBtn").onclick = () => {
  prefs.deaf = !prefs.deaf; savePrefs();
  voice?.setDeaf(prefs.deaf);
  sfx(prefs.deaf ? "deaf" : "undeaf"); bump("deafBtn");
  announce(); renderMe(); renderChannels();
};

// Нажми и говори: клавишу ловит приложение на Windows даже поверх игры.
function pttChange(down) {
  if (!voice) return;
  if (down !== pttChange.down && !prefs.muted && !prefs.deaf) sfx("ptt");
  pttChange.down = down;
  voice.setPtt(down);
  $("micBtn").classList.toggle("talking", voice.transmitting());
}
listen("ptt", (e) => pttChange(!!e.payload));
if (!T) {
  addEventListener("keydown", (e) => { if (e.code === prefs.pttCode && !e.repeat && document.activeElement?.tagName !== "INPUT") pttChange(true); });
  addEventListener("keyup", (e) => { if (e.code === prefs.pttCode) pttChange(false); });
}
const applyPttKey = () => invoke("set_ptt", { vk: prefs.voice.mode === "vad" ? 0 : prefs.pttVk }).catch(() => {});

// ---------- отрисовка ----------

function renderAll() {
  renderChannels(); renderPeople(); renderMe(); renderMessages("keep");
}

function roomMembers(roomId) {
  return Object.entries(S.presence).filter(([, p]) => p.room === roomId).map(([id, p]) => ({ id, ...p }));
}

function renderChannels() {
  const vl = $("voiceList"), tl = $("textList");
  vl.replaceChildren(); tl.replaceChildren();
  for (const c of S.channels.filter((x) => x.kind === "voice")) {
    const members = roomMembers(c.id);
    const joined = S.room === c.id;
    vl.append(el("button", { class: `chan voice ${joined ? "joined" : ""}`, "data-id": c.id, onclick: () => joinRoom(c.id) },
      svg(ICON_VOICE), el("span", {}, c.name),
      el("span", { class: "count" }, S.joining && !joined ? "" : members.length ? String(members.length) : "")));
    if (members.length) {
      vl.append(el("div", { class: "members" }, members.map((p) => {
        const u = user(p.id);
        const tag = p.screen ? el("span", { class: "live" }, "ЭКРАН") :
          el("span", { class: "tag" }, p.deaf ? "без звука" : p.muted ? "мик выкл" :
            p.id !== S.me.id && (prefs.volumes[p.id] ?? 100) !== 100 ? `${prefs.volumes[p.id]}%` : "");
        const pop = Date.now() - (S.fresh.get(p.id) || 0) < 700;
        return el("button", { class: `member ${pop ? "pop" : ""}`, onclick: (e) => friendPop(p.id, e) }, avatar(u), el("span", {}, u.name), tag);
      })));
    }
  }
  for (const c of S.channels.filter((x) => x.kind === "text")) {
    const n = S.unread.get(c.id);
    tl.append(el("button", { class: `chan ${S.text === c.id ? "active" : ""}`, "data-id": c.id, onclick: () => openText(c.id) },
      el("span", { class: "hash" }, "#"), c.name, n ? el("span", { class: "badge" }, String(n)) : null));
  }
  const dl = $("dmList");
  dl.replaceChildren();
  const dms = [...S.dms].sort((a, b) => b[1] - a[1]);
  if (S.text && isDm(S.text) && !S.dms.has(S.text)) dms.unshift([S.text, Date.now()]);
  for (const [ch] of dms) {
    const u = user(dmOther(ch));
    if (u.gone || u.rel !== "friend") continue;
    const n = S.unread.get(ch);
    dl.append(el("button", { class: `chan ${S.text === ch ? "active" : ""}`, "data-dm": ch, onclick: () => openText(ch) },
      avatar(u), el("span", {}, u.name), n ? el("span", { class: "badge" }, String(n)) : null));
  }
  $("dmTitle").classList.toggle("hidden", !dl.childNodes.length);
  $("ownerTools").classList.toggle("hidden", !S.me?.owner);
  renderVoiceBar();
}

function renderVoiceBar() {
  $("voiceStatus").classList.toggle("hidden", !S.room);
  if (!S.room) return;
  $("voiceRoomName").textContent = S.channels.find((c) => c.id === S.room)?.name || "";
  $("shareBtn").textContent = voice?.screen ? "Остановить показ" : "Показать экран";
  $("shareBtn").classList.toggle("on", !!voice?.screen);
}

function renderMe() {
  if (!S.me) return;
  const me = user(S.me.id);
  $("meAvatar").replaceWith(Object.assign(avatar(me, "big"), { id: "meAvatar" }));
  $("meName").textContent = me.name;
  const mode = prefs.voice.mode || "ptt";
  $("meHint").textContent = prefs.deaf ? "звук выключен" : prefs.muted ? "микрофон выключен" :
    mode === "ptt" ? `Говорить: ${prefs.pttLabel}` : "Говорю по голосу";
  $("micBtn").classList.toggle("off", !!prefs.muted);
  $("deafBtn").classList.toggle("off", !!prefs.deaf);
}

function renderPeople() {
  const on = $("onlineList"), off = $("offlineList");
  on.replaceChildren(); off.replaceChildren();
  let nOn = 0, nOff = 0;
  const req = $("reqList"); req.replaceChildren();
  for (const u of S.users.values()) {
    if (u.gone || (u.rel !== "in" && u.rel !== "out")) continue;
    req.append(el("div", { class: "req" }, avatar(u),
      el("div", { class: "info" }, el("div", { class: "nm" }, u.name), el("div", { class: "at" }, u.rel === "in" ? "хочет дружить" : "заявка отправлена")),
      u.rel === "in" ? el("button", { class: "pill yes", title: "Принять", onclick: () => send({ t: "friend", id: u.id, action: "accept" }) }, "✓") : null,
      el("button", { class: "pill", title: u.rel === "in" ? "Отклонить" : "Отменить", onclick: () => send({ t: "friend", id: u.id, action: "remove" }) }, "✕")));
  }
  $("reqTitle").classList.toggle("hidden", !req.childNodes.length);
  for (const u of S.users.values()) {
    if (u.gone || (u.rel !== "friend" && u.rel !== "me")) continue;
    const p = S.presence[u.id];
    if (p) {
      nOn++;
      const room = p.room ? S.channels.find((c) => c.id === p.room)?.name : null;
      const st = p.screen ? "Показывает экран" : p.status || (room ? `В голосе · ${room}` : "В сети");
      const av = avatar(u); av.append(el("span", { class: "online" }));
      on.append(el("button", { class: "person", onclick: (e) => friendPop(u.id, e) }, av,
        el("div", { class: "info" }, el("div", { class: "nm" }, u.name), el("div", { class: "st" }, st))));
    } else {
      nOff++;
      off.append(el("button", { class: "person offline", onclick: (e) => friendPop(u.id, e) }, avatar(u, "off"),
        el("div", { class: "info" }, el("div", { class: "nm" }, u.name),
          u.last_seen ? el("div", { class: "st" }, "был(а) " + fmtDay(u.last_seen).toLowerCase() + " в " + fmtTime(u.last_seen)) : null)));
    }
  }
  $("onlineTitle").textContent = `В СЕТИ — ${nOn}`;
  $("offlineTitle").textContent = `НЕ В СЕТИ — ${nOff}`;
  $("offlineTitle").classList.toggle("hidden", !nOff);
  if (nOn + nOff <= 1) off.append(el("p", { class: "muted small empty" }, "Пока нет друзей. Узнай у друга его @ник и найди его в поле выше."));
}

function linkify(text) {
  const frag = document.createDocumentFragment();
  let last = 0;
  for (const m of text.matchAll(/https?:\/\/[^\s<]+/g)) {
    frag.append(text.slice(last, m.index));
    const url = m[0];
    frag.append(el("a", { href: "#", onclick: (e) => { e.preventDefault(); invoke("open_url", { url }).catch(() => window.open(url)); } }, url));
    last = m.index + url.length;
  }
  frag.append(text.slice(last));
  return frag;
}

function renderMessages(scroll) {
  const box = $("messages");
  const dm = isDm(S.text) && S.me;
  const ch = dm ? { name: user(dmOther(S.text)).name } : S.channels.find((c) => c.id === S.text);
  $("chanHash").textContent = dm ? "@" : "#";
  $("chanName").textContent = ch ? ch.name + (dm ? " · личный чат" : "") : "";
  $("msgInput").placeholder = ch ? (dm ? "Личное сообщение…" : `Написать в #${ch.name}… (картинку можно просто вставить)`) : "";
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
  const prevH = box.scrollHeight, prevTop = box.scrollTop;
  box.replaceChildren();
  const list = S.msgs.get(S.text) || [];
  if (S.more.get(S.text)) {
    box.append(el("button", { class: "pill more", onclick: () => send({ t: "history", channel: S.text, before: list[0]?.id }) }, "Показать раньше"));
  }
  let prev = null;
  for (const m of list) {
    if (!prev || fmtDay(prev.ts) !== fmtDay(m.ts)) box.append(el("div", { class: "day" }, fmtDay(m.ts)));
    const cont = prev && prev.user_id === m.user_id && m.ts - prev.ts < 5 * 60000 && fmtDay(prev.ts) === fmtDay(m.ts);
    const u = user(m.user_id);
    const canDel = m.user_id === S.me?.id || (S.me?.owner && !isDm(m.channel));
    const isNew = Date.now() - (S.fresh.get("m" + m.id) || 0) < 600;
    box.append(el("div", { class: `msg ${cont ? "cont" : ""} ${isNew ? (m.user_id === S.me?.id ? "new mine" : "new") : ""}` }, avatar(u),
      el("div", { class: "body" },
        cont ? null : el("div", { class: "head" }, el("span", { class: "who", style: `color:${u.color}` }, u.name), el("span", { class: "when" }, fmtTime(m.ts))),
        m.text ? el("div", { class: "text" }, linkify(m.text)) : null,
        m.image ? privateImage(m.image, {
          onload: () => { if (atBottom || scroll === "bottom") box.scrollTop = box.scrollHeight; } }) : null),
      canDel ? el("button", { class: "del", onclick: () => send({ t: "delete_msg", id: m.id }) }, "удалить") : null));
    prev = m;
  }
  if (scroll === "bottom" || (scroll === "auto" && atBottom)) box.scrollTop = box.scrollHeight;
  else if (scroll === "keep") box.scrollTop = prevTop + (box.scrollHeight - prevH) * (prevTop < 40 ? 1 : 0);
  renderTyping();
}

function renderTyping() {
  const now = Date.now();
  const names = [...S.typing].filter(([, t]) => now - t < 4000).map(([id]) => user(id).name);
  $("typing").textContent = names.length ? `${names.join(", ")} печата${names.length > 1 ? "ют" : "ет"}…` : "";
}
setInterval(renderTyping, 1500);

function privateImage(path, attrs) {
  const img = el("img", { ...attrs, alt: "Загрузка изображения" });
  if (!/^\/media\/[A-Za-z0-9]{24}\.(png|jpg|webp|gif)$/.test(path)) return img;
  const account = auth;
  const observer = new IntersectionObserver(entries => {
    if (!img.isConnected) { observer.disconnect(); return; }
    if (!entries.some(e => e.isIntersecting)) return;
    observer.disconnect();
    fetch(account.server + path, { redirect: "error", cache: "no-store",
      headers: { authorization: "Bearer " + account.key } }).then(async r => {
        if (!r.ok) throw new Error();
        const blob = await r.blob();
        if (!img.isConnected || auth !== account) return;
        const src = URL.createObjectURL(blob);
        img.src = src;
        img.alt = "картинка";
        img.onclick = () => lightbox(src);
        const cleanup = new MutationObserver(() => {
          if (!img.isConnected) { cleanup.disconnect(); URL.revokeObjectURL(src); }
        });
        cleanup.observe(document.body, { childList: true, subtree: true });
      }).catch(() => { img.alt = "Изображение недоступно"; });
  });
  observer.observe(img);
  return img;
}

function lightbox(src) {
  const lb = el("div", { class: "lightbox", onclick: () => lb.remove() }, el("img", { src }));
  document.body.append(lb);
}

function openText(id) {
  S.text = id;
  prefs.channel = id; savePrefs();
  S.unread.delete(id);
  S.typing.clear();
  if (!S.msgs.has(id)) send({ t: "history", channel: id });
  renderChannels();
  renderMessages("bottom");
  $("msgInput").focus();
}

// ---------- сообщения ----------

let lastTyping = 0;
$("msgInput").addEventListener("input", () => {
  if (Date.now() - lastTyping > 3000) { lastTyping = Date.now(); send({ t: "typing", channel: S.text }); }
});
$("composer").onsubmit = (e) => {
  e.preventDefault();
  const text = $("msgInput").value;
  if (!text.trim()) return;
  send({ t: "send", channel: S.text, text });
  $("msgInput").value = "";
};

async function uploadImage(file) {
  const channel = S.text;
  if (!file || !file.type.startsWith("image/")) return;
  if (file.size > 8 * 1024 * 1024) return toast("Картинка больше 8 МБ");
  toast("Загружаю картинку…", 20000);
  try {
    const r = await fetch(auth.server + "/api/upload", {
      method: "POST", redirect: "error", headers: { authorization: `Bearer ${auth.key}`, "content-type": file.type }, body: file,
    });
    const data = await r.json();
    if (!r.ok) throw new Error(data.error || r.status);
    if (channel !== S.text) throw new Error("Канал изменился. Выбери изображение снова.");
    send({ t: "send", channel, text: $("msgInput").value, image: data.url });
    $("msgInput").value = "";
    $("toast").classList.add("hidden");
  } catch (e) {
    toast("Не загрузилась: " + e.message, 6000);
  }
}
$("attachBtn").onclick = () => $("fileInput").click();
$("fileInput").onchange = (e) => { uploadImage(e.target.files[0]); e.target.value = ""; };
$("msgInput").addEventListener("paste", (e) => {
  const f = [...(e.clipboardData?.files || [])].find((x) => x.type.startsWith("image/"));
  if (f) { e.preventDefault(); uploadImage(f); }
});
const chat = document.querySelector(".chat");
chat.addEventListener("dragover", (e) => { e.preventDefault(); $("composer").classList.add("drop"); });
chat.addEventListener("dragleave", () => $("composer").classList.remove("drop"));
chat.addEventListener("drop", (e) => {
  e.preventDefault(); $("composer").classList.remove("drop");
  uploadImage([...e.dataTransfer.files].find((x) => x.type.startsWith("image/")));
});

let searchTimer;
$("searchInput").addEventListener("input", (e) => {
  clearTimeout(searchTimer);
  const q = e.target.value.trim();
  if (q.length < 2) return;
  searchTimer = setTimeout(() => send({ t: "search", q }), 350);
});
function showSearch(m) {
  const body = el("div", { class: "card" }, el("h2", {}, `Поиск: «${m.q}»`),
    m.messages.length ? null : el("p", { class: "muted" }, "Ничего не нашлось"),
    m.messages.map((x) => {
      const where = isDm(x.channel) ? `лично с ${user(dmOther(x.channel)).name}` : "#" + (S.channels.find((c) => c.id === x.channel)?.name || "?");
      return el("button", { class: "person", onclick: () => { closeModal(); openText(x.channel); } },
        avatar(user(x.user_id)), el("div", { class: "info" },
          el("div", { class: "nm" }, `${user(x.user_id).name} · ${where} · ${fmtDay(x.ts)} ${fmtTime(x.ts)}`),
          el("div", { class: "st" }, x.text || "картинка")));
    }),
    el("button", { class: "pill", onclick: closeModal }, "Закрыть"));
  openModal(body);
}

// ---------- поиск друзей ----------

$("addFriend").onsubmit = (e) => {
  e.preventDefault();
  const h = $("addFriendInput").value.trim().replace(/^@/, "");
  if (h) send({ t: "find", handle: h });
};

function showFound(m) {
  const box = $("foundBox");
  const close = el("button", { class: "pill", title: "Закрыть", onclick: () => box.replaceChildren() }, "✕");
  if (!m.user) {
    box.replaceChildren(el("div", { class: "found" }, el("div", { class: "info muted small" }, m.self ? "Это твой ник 🙂" : `Никого с ником @${m.handle} нет`), close));
    return;
  }
  const u = S.users.get(m.user.id) || m.user;
  const act = { friend: null, in: ["Принять", "accept"], out: null }[u.rel] ?? (u.rel ? null : ["Добавить", "add"]);
  const note = u.rel === "friend" ? "уже в друзьях" : u.rel === "out" ? "заявка отправлена" : "@" + u.handle;
  box.replaceChildren(el("div", { class: "found" }, avatar(u),
    el("div", { class: "info" }, el("div", { class: "nm" }, u.name), el("div", { class: "at" }, note)),
    act ? el("button", { class: "pill on", onclick: () => { send({ t: "friend", id: u.id, action: act[1] }); box.replaceChildren(); $("addFriendInput").value = ""; sfx("peerIn"); } }, act[0]) : null,
    close));
}

// ---------- всплывающие окна ----------

function closePop() { $("friendPop").classList.add("hidden"); }
addEventListener("mousedown", (e) => { if (!$("friendPop").contains(e.target) && !e.target.closest(".member,.person")) closePop(); });

function friendPop(uid, e) {
  const u = user(uid), p = S.presence[uid];
  const pop = $("friendPop");
  const vol = prefs.volumes[uid] ?? 100;
  const label = el("label", {}, `Громкость для меня · ${vol}%`);
  const kids = [
    el("div", { class: "top" }, avatar(u, "big"),
      el("div", {}, el("div", { style: "font-weight:700" }, u.name), el("div", { class: "at" }, u.handle ? "@" + u.handle : ""),
        u.rel === "friend" || u.rel === "me" ? el("div", { class: "muted small" }, p ? (p.status || (p.room ? "в голосе" : "в сети")) : "не в сети") : null),
      el("button", { class: "x", onclick: closePop, "aria-label": "Закрыть" }, "✕")),
  ];
  if (uid !== S.me.id) {
    const range = el("input", { type: "range", min: 0, max: 200, step: 5, value: vol, "aria-label": "Громкость друга" });
    range.oninput = () => {
      const v = Number(range.value);
      label.textContent = `Громкость для меня · ${v}%`;
      prefs.volumes[uid] = v; savePrefs();
      voice?.setVolume(uid, v);
    };
    range.onchange = () => renderChannels();
    kids.push(label, range);
  }
  const row = el("div", { class: "row" });
  if (u.rel === "friend") row.append(el("button", { class: "pill", onclick: () => { closePop(); openText(dmWith(uid)); } }, "Написать лично"));
  const fr = { friend: ["Удалить из друзей", "remove"], in: ["Принять в друзья", "accept"], out: ["Отменить заявку", "remove"] }[u.rel] || (u.rel ? null : ["Добавить в друзья", "add"]);
  if (fr && uid !== S.me.id) {
    const b = el("button", { class: "pill", onclick: () => {
      if (fr[1] === "remove" && u.rel === "friend" && !confirm(`Удалить ${u.name} из друзей?`)) return;
      send({ t: "friend", id: uid, action: fr[1] }); closePop();
    } }, fr[0]);
    kids.push(el("div", { class: "row" }, b));
  }
  if (p?.screen && S.room && p.room === S.room && uid !== S.me.id) row.append(el("button", { class: "pill", onclick: () => { closePop(); watch(uid); } }, "Смотреть экран"));
  if (row.childNodes.length) kids.push(row);
  pop.replaceChildren(...kids);
  pop.classList.remove("hidden");
  const r = e.currentTarget.getBoundingClientRect();
  const x = r.right + 8 + 260 > innerWidth ? r.left - 268 : r.right + 8;
  pop.style.left = Math.max(8, x) + "px";
  pop.style.top = Math.min(innerHeight - pop.offsetHeight - 8, r.top) + "px";
}

function openModal(card) {
  $("modalBody").replaceWith(Object.assign(card, { id: "modalBody" }));
  $("modal").classList.remove("hidden");
}
function closeModal() {
  $("modal").classList.add("hidden");
  if (settingsOpen) { settingsOpen = false; if (!voice) testVoice?.stopTest(); clearInterval(testTimer); testVoice = null; }
}
$("modal").addEventListener("mousedown", (e) => { if (e.target === $("modal")) closeModal(); });
addEventListener("keydown", (e) => { if (e.key === "Escape" && !capturing) { closeModal(); closePop(); } });

$("addText").onclick = () => { const n = prompt("Название текстового канала"); if (n) send({ t: "add_channel", kind: "text", name: n }); };
$("addVoice").onclick = () => { const n = prompt("Название голосовой комнаты"); if (n) send({ t: "add_channel", kind: "voice", name: n }); };

// ---------- настройки ----------

const VK = (code) => {
  let m;
  if ((m = code.match(/^Key([A-Z])$/))) return m[1].charCodeAt(0);
  if ((m = code.match(/^Digit(\d)$/))) return 0x30 + Number(m[1]);
  if ((m = code.match(/^Numpad(\d)$/))) return 0x60 + Number(m[1]);
  if ((m = code.match(/^F(\d{1,2})$/))) return 0x6f + Number(m[1]);
  return { Space: 0x20, Tab: 0x09, CapsLock: 0x14, Backquote: 0xc0, ShiftLeft: 0xa0, ShiftRight: 0xa1,
    ControlLeft: 0xa2, ControlRight: 0xa3, AltLeft: 0xa4, AltRight: 0xa5, Mouse3: 0x04, Mouse4: 0x05, Mouse5: 0x06,
    Insert: 0x2d, Home: 0x24, PageUp: 0x21, Delete: 0x2e, End: 0x23, PageDown: 0x22 }[code] || 0;
};
const keyLabel = (code) => ({ Mouse3: "Колёсико", Mouse4: "Боковая 1", Mouse5: "Боковая 2", Space: "Пробел",
  Backquote: "Ё", CapsLock: "Caps Lock", ShiftLeft: "Левый Shift", ShiftRight: "Правый Shift", ControlLeft: "Левый Ctrl",
  ControlRight: "Правый Ctrl", AltLeft: "Левый Alt", AltRight: "Правый Alt" }[code] ||
  code.replace(/^Key/, "").replace(/^Digit/, "").replace(/^Numpad/, "Num "));

let settingsOpen = false, testVoice = null, testTimer = null, capturing = false;
function updateMeter(lvl) {
  const m = document.querySelector("#meterLvl");
  if (m) m.style.width = lvl + "%";
}

async function devices() {
  try {
    const list = await navigator.mediaDevices.enumerateDevices();
    return { inputs: list.filter((d) => d.kind === "audioinput"), outputs: list.filter((d) => d.kind === "audiooutput") };
  } catch { return { inputs: [], outputs: [] }; }
}

async function openSettings() {
  settingsOpen = true;
  const v = Object.assign({ inputId: "default", outputId: "default", mode: "ptt", vadThreshold: 18,
    noiseSuppression: true, echoCancellation: true, autoGainControl: true }, prefs.voice);
  // Шкала микрофона работает и без звонка.
  if (!voice) {
    testVoice = new Voice({ rtc, me: S.me.id });
    Object.assign(testVoice.settings, v);
    try { await testVoice.startTest(); } catch (e) { toast("Микрофон недоступен: " + e.message, 6000); }
  }
  const meterSrc = () => voice || testVoice;
  clearInterval(testTimer);
  testTimer = setInterval(() => { if (!voice && testVoice) updateMeter(testVoice.micLevel()); }, 60);

  const { inputs, outputs } = await devices();
  const opt = (list, cur) => [el("option", { value: "default" }, "Как в Windows"),
    ...list.filter((d) => d.deviceId !== "default" && d.deviceId !== "communications")
      .map((d) => el("option", { value: d.deviceId, selected: d.deviceId === cur }, d.label || "Устройство"))];
  const inSel = el("select", { "aria-label": "Микрофон" }, opt(inputs, v.inputId));
  const outSel = el("select", { "aria-label": "Вывод звука" }, opt(outputs, v.outputId));
  const save = () => { prefs.voice = { ...v }; savePrefs(); renderMe(); };
  inSel.onchange = async () => { v.inputId = inSel.value; save(); await meterSrc()?.setInput(v.inputId).catch((e) => toast(e.message)); };
  outSel.onchange = async () => { v.outputId = outSel.value; save(); await voice?.setOutput(v.outputId); };

  const thr = el("div", { class: "thr", style: `left:${v.vadThreshold}%` });
  const vadRow = el("div", {}, el("label", {}, "Порог «по голосу»: говори и двигай ползунок так, чтобы шум был левее оранжевой черты"),
    el("input", { type: "range", min: 0, max: 100, value: v.vadThreshold, style: "width:100%;accent-color:var(--accent)", oninput: (e) => {
      v.vadThreshold = Number(e.target.value); thr.style.left = v.vadThreshold + "%"; if (voice) voice.settings.vadThreshold = v.vadThreshold; save();
    } }));
  const keyBtn = el("button", { class: "kbd" }, prefs.pttLabel);
  keyBtn.onclick = () => {
    capturing = true;
    keyBtn.textContent = "Нажми клавишу…";
    const done = (code) => {
      removeEventListener("keydown", kd, true); removeEventListener("mousedown", md, true);
      capturing = false;
      if (code && code !== "Escape" && VK(code)) { prefs.pttCode = code; prefs.pttVk = VK(code); prefs.pttLabel = keyLabel(code); savePrefs(); applyPttKey(); }
      keyBtn.textContent = prefs.pttLabel; renderMe();
    };
    const kd = (e) => { e.preventDefault(); e.stopPropagation(); done(e.code); };
    const md = (e) => { if (e.button >= 1 && e.target !== keyBtn) { e.preventDefault(); done("Mouse" + (e.button + 2)); } };
    setTimeout(() => { addEventListener("keydown", kd, true); addEventListener("mousedown", md, true); }, 0);
  };
  const pttRow = el("div", { class: "row" }, el("span", { class: "muted", style: "flex-grow:1" }, "Клавиша (работает и поверх игры)"), keyBtn);
  const modeBtns = ["ptt", "vad"].map((mode) => el("button", { class: `pill ${v.mode === mode ? "on" : ""}`, onclick: () => {
    v.mode = mode; save(); if (voice) { voice.settings.mode = mode; voice.applyGate(); }
    modeBtns.forEach((b, i) => b.classList.toggle("on", ["ptt", "vad"][i] === mode));
    pttRow.classList.toggle("hidden", mode !== "ptt"); vadRow.classList.toggle("hidden", mode !== "vad");
    applyPttKey();
  } }, mode === "ptt" ? "Нажми и говори" : "По голосу"));
  pttRow.classList.toggle("hidden", v.mode !== "ptt");
  vadRow.classList.toggle("hidden", v.mode !== "vad");

  const check = (key, text) => el("label", { class: "check" }, el("input", { type: "checkbox", checked: v[key], onchange: async (e) => {
    v[key] = e.target.checked; save(); const t = meterSrc(); if (t) { t.settings[key] = v[key]; await t.reapplyProcessing().catch(() => {}); }
  } }), text);

  const pref = (key, text) => el("label", { class: "check" }, el("input", { type: "checkbox", checked: !!prefs[key], onchange: (e) => {
    prefs[key] = e.target.checked; savePrefs(); if (e.target.checked) sfx(key === "msgSound" ? "msg" : key === "pttClick" ? "ptt" : "join");
  } }), text);
  const pName = el("input", { value: S.me.name, maxlength: 24 });
  const pHandle = el("input", { value: S.me.handle || "", maxlength: 20, spellcheck: "false" });
  const status = el("input", { value: prefs.status, maxlength: 60, placeholder: "Например: Fallen of the Wild" });
  status.onchange = () => { prefs.status = status.value.trim(); savePrefs(); send({ t: "status", status: prefs.status }); };
  const quality = el("select", { onchange: (e) => { prefs.quality = e.target.value; savePrefs(); } },
    el("option", { value: "detail", selected: prefs.quality === "detail" }, "Чёткость (1080p, 30 к/с), для текста и карт"),
    el("option", { value: "smooth", selected: prefs.quality === "smooth" }, "Плавность (1080p, 60 к/с), для игр"));

  const kids = [
    el("h2", {}, "Голос · меняется сразу, без перезапуска"),
    el("label", {}, "Микрофон", inSel),
    el("div", { class: "meter" }, el("div", { class: "lvl", id: "meterLvl" }), thr),
    el("label", {}, "Вывод звука", outSel),
    el("div", { class: "seg" }, modeBtns), pttRow, vadRow,
    check("noiseSuppression", "Шумоподавление"), check("echoCancellation", "Убирать эхо"), check("autoGainControl", "Выравнивать громкость микрофона"),
    el("h2", {}, "Звуки"),
    pref("sounds", "Звуки интерфейса (вход, выход, микрофон, демонстрация)"),
    el("label", {}, "Громкость звуков", el("input", { type: "range", min: 10, max: 150, value: Math.round(prefs.soundVol * 100),
      style: "width:100%;accent-color:var(--accent);padding:0", oninput: (e) => { prefs.soundVol = e.target.value / 100; savePrefs(); },
      onchange: () => sfx("peerIn") })),
    pref("msgSound", "Звук новых сообщений (в другом канале, в личке или когда окно свёрнуто)"),
    pref("pttClick", "Тихий щелчок при нажатии «Нажми и говори»"),
    el("h2", {}, "Демонстрация экрана"), el("label", {}, "Качество", quality),
    el("h2", {}, "Профиль"),
    el("div", { class: "row" }, el("label", { style: "flex:1" }, "Имя", pName), el("label", { style: "flex:1" }, "Ник", el("div", { class: "handle" }, el("span", {}, "@"), pHandle))),
    el("div", { class: "row" }, el("span", { class: "spacer" }), el("button", { class: "pill", onclick: () => send({ t: "profile", name: pName.value, handle: pHandle.value }) }, "Сохранить имя и ник")),
    el("label", {}, "Во что играю (видят друзья)", status),
  ];
  if (S.me.owner) {
    kids.push(el("h2", {}, "Сервер"), el("div", { class: "row" },
      el("span", { class: "muted small" }, "Ты админ: каналы добавляются кнопками слева, удаляются правой кнопкой по каналу. Ключи друзьям выдаются в меню fotw-publish, пункт 8.")));
  }
  kids.push(el("div", { class: "row" },
    el("button", { class: "pill danger", onclick: () => {
      if (!confirm("Выйти на этом компьютере? Чтобы войти снова, понадобится твой ключ.")) return;
      store.set("auth", null); location.reload();
    } }, "Выйти из аккаунта"),
    el("span", { class: "spacer" }), el("span", { class: "muted tiny", id: "verLabel" }),
    el("button", { class: "primary", onclick: closeModal }, "Готово")));
  openModal(el("div", { class: "card" }, kids));
  invoke("version").then((ver) => { const l = $("verLabel"); if (l) l.textContent = "версия " + ver; }).catch(() => {});
}
$("settingsBtn").onclick = openSettings;

// Удаление канала владельцем: правая кнопка мыши.
$("main").addEventListener("contextmenu", (e) => {
  const b = e.target.closest(".chan");
  if (!b || !S.me?.owner) return;
  e.preventDefault();
  const c = S.channels.find((x) => x.id === b.dataset.id);
  if (c && confirm(`Удалить «${c.name}»? История сообщений канала тоже удалится.`)) send({ t: "remove_channel", id: c.id });
});

// Микрофон или наушники отключили/подключили: переподключаемся сами.
navigator.mediaDevices?.addEventListener("devicechange", async () => {
  if (!voice) return;
  const { inputs, outputs } = await devices();
  if (voice.settings.inputId !== "default" && !inputs.some((d) => d.deviceId === voice.settings.inputId)) {
    toast("Микрофон отключён, переключаюсь на стандартный");
    await voice.setInput("default").catch(() => {});
  } else if (voice.settings.inputId === "default") {
    await voice.setInput("default").catch(() => {});
  }
  if (voice.settings.outputId !== "default" && !outputs.some((d) => d.deviceId === voice.settings.outputId)) await voice.setOutput("default");
  else await voice.applyOutput();
});

// ---------- обновления ----------

async function checkUpdate() {
  try {
    const u = await invoke("check_update");
    if (!u) return;
    $("updateBadge").classList.remove("hidden");
    $("updateBtn").textContent = `Обновить до ${u.version}`;
    $("updateBtn").onclick = async () => {
      if (S.room && !confirm("Открыть установщик и выйти из голосовой комнаты?")) return;
      $("updateBtn").textContent = "Скачиваю…";
      try { await invoke("install_update"); } catch (e) { toast("Обновление: " + e, 8000); $("updateBtn").textContent = "Повторить обновление"; }
    };
  } catch {}
}
checkUpdate();
setInterval(checkUpdate, 3 * 3600 * 1000);

// ---------- запуск ----------

applyPttKey();
resume();
