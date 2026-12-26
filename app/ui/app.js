import { designs, themeTokens, contrast, foreground, icon, guide } from "./workspace.js";
import { PendingWrites } from "./delivery.js";
import { Relay } from "./relay.js";
import { cropAvatar } from "./avatar.js";
import { playCallCue } from "./call-cues.js";
import { Voice } from "./voice.js";

// ---------- окружение ----------

const previewOnly = document.documentElement.hasAttribute("data-preview");
let demo = previewOnly;
const T = window.__TAURI__;
for (const node of document.querySelectorAll("[data-icon]")) node.prepend(icon(node.dataset.icon));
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

const storageKey = k => (demo ? "zareg.preview11." : "bonfire.") + k;
const store = {
  get(k,d) { try { return JSON.parse(localStorage.getItem(storageKey(k))) ?? d; } catch { return d; } },
  set(k,v) { localStorage.setItem(storageKey(k),JSON.stringify(v)); }
};
let auth = null;
function loadPreferences() {
  const saved = store.get("prefs", {});
  return Object.assign({
    showGame:!demo, pttCode:"KeyV", pttVk:0x56, pttLabel:"V", channel:null, quality:"detail", status:"",
    ringtone:true, sounds:true, soundVol:.8, pttClick:false, msgSound:true
  }, saved, { voice: saved.voice || {}, volumes: saved.volumes || {},
    soundVol:Number.isFinite(+saved.soundVol)?Math.max(0,Math.min(1.5,Number(saved.soundVol??.8))):.8 });
}
let prefs = loadPreferences();
function activityFor(uid) {
  const prior=store.get("lastAccount",null)||store.get("archiveUid",null);
  const legacy=store.get("prefs",{});
  const defaults={status:"",looking:false,showGame:false,channel:null};
  // Legacy preferences can only be assigned to their known owner.
  if(prior && !store.get("activity."+prior,null)){
    store.set("activity."+prior,{...defaults,status:legacy.status||"",looking:!!legacy.looking,
      showGame:legacy.showGame!==false,channel:legacy.channel||null});
  }
  const value=store.get("activity."+uid,defaults);
  store.set("activity."+uid,value);
  store.set("lastAccount",uid);
  store.set("archiveUid",uid);
  return value;
}
function savePrefs() {
  try {
    if(demo)store.set("prefs",prefs);
    else {
      const {status,showGame,looking,channel,...common}=prefs;
      if(S.me?.id){
        store.set("activity."+S.me.id,{status,showGame,looking:!!looking,channel});
        // v1.0 reads only the common record on rollback. Never let it default
        // to publishing a game if this user disabled it or changed accounts.
        store.set("prefs",{...common,showGame:false});
      }else store.set("prefs",{...store.get("prefs",{}),...common});
    }
    return true;
  } catch {
    toast("Настройки действуют до закрытия. Не удалось сохранить их на этом устройстве.",7500);
    return false;
  }
}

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
  const a = el("span", { class: `avatar ${extra}`, "data-uid": u.id, style: `background:${validColor(u.color,"#6095ac")};color:${foreground(validColor(u.color,"#6095ac"))}` }, initial(u.name));
  if(u.pic)a.replaceChildren(photoView(u.pic,""));
  else if(demo && u.portrait) a.replaceChildren(portrait(u.portrait));
  if(["orbit","ice","glow"].includes(u.frame))a.classList.add(u.frame);
  if(u.badge)a.append(el("small",{class:"mark"},u.badge));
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
// Исходные сигналы Zareg 1.0. Для ошибок используем прежний звук отключения наушников.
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
const activeEffects=new Set(), effectCache=new Map();
let effectSequence=0;
function stopEffects(){
  effectSequence++;
  for(const node of activeEffects)try{node.stop();}catch{}
  activeEffects.clear();
}
async function sfx(kind,preview=false) {
  if (!prefs.sounds || prefs.soundVol<=0) {
    if(preview)toast("Включи звуки и подними громкость для прослушивания.");
    return;
  }
  if(preview && prefs.deaf)return toast("Сначала включи звук кнопкой наушников.");
  const sequence=effectSequence;
  if (kind === "ptt" && !prefs.pttClick) return;
  if (prefs.deaf && kind !== "deaf" && kind !== "undeaf") return;
  const now = Date.now();
  if (!preview && now-(sfxLast[kind]||0)<(kind==="error"?10000:kind==="msg"||kind==="dm"?900:120))return;
  sfxLast[kind] = now;
  const custom=store.get("tone."+kind,null);
  try {
    const ctx = await sfxContext();
    const level=Math.min(S.room?1:1.5,Math.max(0,prefs.soundVol))*(S.room ? .42 : .86);
    if(custom?.startsWith("data:audio/")){
      let buffer=effectCache.get(kind);
      if(!buffer||buffer.custom!==custom){
        const decoded=await ctx.decodeAudioData(await dataBlob(custom).arrayBuffer());
        buffer={custom,decoded}; effectCache.set(kind,buffer);
      }
      if(sequence!==effectSequence || !prefs.sounds || prefs.deaf)return;
      const source=ctx.createBufferSource(), gain=ctx.createGain();
      source.buffer=buffer.decoded;
      gain.gain.value=level*.38;
      source.connect(gain);gain.connect(ctx.destination);
      activeEffects.add(source);
      source.onended=()=>{activeEffects.delete(source);source.disconnect();gain.disconnect();};
      source.start(0,0,Math.min(5,buffer.decoded.duration));
      return;
    }
    if(sequence!==effectSequence || !prefs.sounds)return;
    const vol = .09*Math.min(S.room?1:1.5,Math.max(0,prefs.soundVol))*(S.room ? .42 : 1);
    const bus = ctx.createGain(); bus.gain.value = vol;
    const lp = ctx.createBiquadFilter(); lp.type = "lowpass"; lp.frequency.value = 3200;
    bus.connect(lp); lp.connect(ctx.destination);
    const t0 = ctx.currentTime + 0.01;
    for (const [f, at, len = 0.11, lvl = 1] of SFX[kind==="error"?"deaf":kind] || []) {
      for (const [mult, type, amp] of [[1, "sine", 1], [2, "triangle", 0.18]]) {
        const o = ctx.createOscillator(), g = ctx.createGain();
        o.type = type; o.frequency.value = f * mult;
        const s = t0 + at;
        g.gain.setValueAtTime(0.0001, s);
        g.gain.exponentialRampToValueAtTime(lvl * amp, s + 0.008);
        g.gain.exponentialRampToValueAtTime(0.0001, s + len + 0.12);
        o.connect(g); g.connect(bus);
        activeEffects.add(o);
        o.onended=()=>{activeEffects.delete(o);o.disconnect();g.disconnect();};
        o.start(s); o.stop(s + len + 0.15);
      }
    }
  } catch { if(preview)toast("Не удалось воспроизвести сигнал. Проверь устройство или сбрось свой файл."); }
}

// Schedule a finite phrase in Web Audio so a minimized window needs no timer to repeat it.
let ringing=null, sample=null;
function ringVolume(){
  return Math.min(1,Math.max(0,prefs.soundVol??.8)) * Math.min(1,Math.max(0,prefs.ringLevel??.8));
}
function playChime(incoming, seconds) {
  return playCallCue(incoming, {
    seconds, volume:ringVolume(), output:prefs.voice?.outputId,
    onError:()=>toast("Не слышно звонка? Проверь вывод звука в настройках.")
  });
}
function ringControl(){
  const value=el("span",{},Math.round((prefs.ringLevel??.8)*100)+"%");
  const level=el("input",{type:"range",min:5,max:100,step:1,value:Math.round((prefs.ringLevel??.8)*100),
    "aria-label":"Громкость рингтона",style:"width:100%;accent-color:var(--accent);padding:0",
    oninput:()=>{
      value.textContent=level.value+"%";
      prefs.ringLevel=Number(level.value)/100;
      sample?.setVolume(ringVolume());
      ringing?.stop?.setVolume(ringVolume());
      savePrefs();
    }});
  return el("label",{},wrap("Громкость рингтона",value),level);
}
function previewChime(incoming=true){
  if(!prefs.sounds || !prefs.soundVol || prefs.deaf)return toast("Включи звуки и проверь громкость.");
  if(ringing)return;
  stopEffects();sample?.();sample=playChime(incoming);
}
function endRing(){
  if(!ringing)return;
  clearTimeout(ringing.timer);
  ringing.stop?.();
  ringing=null;
  $("ringBox").classList.add("hidden");
}
function ring(room,caller){
  if(ringing||!permitted(room))return;
  const incoming=caller!==S.me.id;
  logCall(room,incoming?"Входящий":"Исходящий");
  if(incoming)desk("Звонит "+user(caller).name,room);
  const item=ringing={room,caller,incoming};
  $("ringWho").textContent=incoming?user(caller).name+" звонит": "Звоним…";
  $("ringWhere").textContent=incoming && isDm(room)?"Личный звонок":titleOf(room);
  $("ringAnswer").classList.toggle("hidden",!incoming);
  $("ringDismiss").textContent=incoming?"Отклонить":"Отменить";
  $("ringBox").classList.remove("hidden");
  sample?.();
  if(prefs.sounds!==false && prefs.soundVol!==0 && prefs.ringtone && !prefs.deaf)try{item.stop=playChime(incoming,30);}catch{}
  item.timer=setTimeout(()=>{
    if(ringing!==item)return;
    endRing();
    if(!incoming && S.room===room && !roomMembers(room).some(p=>p.id!==S.me.id)){
      toast("Пока никто не ответил. Ты остаёшься в звонке.");
    }
  },30000);
}
function updateRing(before,p){
  if(!S.privateChats||!S.me?.handle)return endRing();
  if(ringing){
    const {room,caller,incoming}=ringing;
    if(!permitted(room) || (incoming ? S.room || S.joining || p[caller]?.room!==room || p[S.me.id]?.room :
        S.room!==room || roomMembers(room).some(peer=>peer.id!==S.me.id)))endRing();
  }
  if(ringing||S.room||S.joining||p[S.me.id]?.room)return;
  const seen=new Set(Object.values(before).map(peer=>peer.room));
  for(const [id,st] of Object.entries(p)){
    if(id!==S.me.id && st.room && !seen.has(st.room) && permitted(st.room)){ring(st.room,id);break;}
  }
}
$("ringAnswer").onclick=()=>{
  if(!ringing?.incoming)return;
  const {room,caller}=ringing;
  endRing();
  if(!permitted(room)||S.presence[caller]?.room!==room)return;
  closeModal();closePop();openText(room);joinRoom(room);
};
$("ringDismiss").onclick=()=>{
  const cancel=ringing&&!ringing.incoming&&S.room===ringing.room;
  endRing();
  if(cancel)leaveRoom(false);
};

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
    if (saved.server && saved.server.replace(/\/+$/, "") !== server) return showLogin("Адрес сервера поменялся. Вставь ключ ещё раз.");
    const key = saved.cipher ? await invoke("restore_login", { cipher: saved.cipher }) : saved.key;
    if (!/^bf-[0-9a-f]{48}$/.test(key)) return showLogin();
    if (!saved.cipher) await remember(key);
    auth = { server, key };
    start();
  } catch { showLogin("Не получилось открыть сохранённый ключ. Вставь его ещё раз."); }
}

let loginPending=false;
$("loginForm").onsubmit = async (e) => {
  e.preventDefault();
  if (demo || loginPending) return;
  const text = $("loginKey").value.trim();
  const key = (text.match(/bf-[0-9a-f]{48}/) || [])[0];
  $("loginError").textContent = "";
  if (!key) { $("loginError").textContent = "Проверь ключ. В начале должно быть bf-, а дальше ещё 48 знаков."; return; }
  loginPending=true;
  const submit=$("loginForm").querySelector("[type=submit]");
  submit.disabled=$("demo").disabled=true;
  try {
    const server = await serverUrl();
    if(demo)return;
    let temporary=false;
    try{await remember(key);}
    catch{
      if(!confirm("Не удалось безопасно сохранить ключ на устройстве. Войти без сохранения ключа до закрытия Zareg?")){
        $("loginError").textContent="Ключ не сохранён. Проверь место на устройстве и доступ к хранилищу Windows.";
        return;
      }
      temporary=true;
    }
    if(demo)return;
    auth = {server,key,temporary};
    $("loginKey").value = "";
    start();
  } catch { $("loginError").textContent = "Не удалось открыть подключение. Проверь адрес сервера и повтори вход."; }
  finally {submit.disabled=$("demo").disabled=loginPending=false;}
};

let firstProbe=null, firstTimer, firstAvatar, firstTone, wizardPreview=false;
function stopFirst(){
  const p=firstProbe;firstProbe=null;
  clearInterval(firstTimer);
  p?.stopTest();p?.ctx?.close().catch(()=>{});
  $("firstMeter").value=0;
  $("firstTest").textContent="Проверить микрофон";
}
function finishFirst(){
  stopFirst();
  firstTone?.close().catch(()=>{});firstTone=null;
}
async function scanFirst(){
  const {inputs,outputs}=await devices();
  for(const [id,list] of [["firstIn",inputs],["firstOut",outputs]]){
    const select=$(id), old=select.value;
    select.replaceChildren(el("option",{value:"default"},"Как в Windows"),...list.filter(d=>d.deviceId&&!["default","communications"].includes(d.deviceId))
      .map((d,i)=>el("option",{value:d.deviceId,selected:d.deviceId===old},d.label||"Устройство "+(i+1))));
  }
}
async function testFirst(){
  stopFirst();
  const p=firstProbe=new Voice({rtc,me:"setup"});
  p.settings.inputId=$("firstIn").value;
  $("firstTest").textContent="Остановить";
  $("firstHelp").textContent="Разреши доступ к микрофону для локальной проверки.";
  try{
    await p.startTest();
    if(firstProbe!==p){p.stopTest();p.ctx?.close().catch(()=>{});return;}
    await scanFirst();
    if(firstProbe!==p)return;
    $("firstIn").value=p.settings.inputId;
    $("firstHelp").textContent="Скажи пару слов. Звук остаётся на устройстве.";
    firstTimer=setInterval(()=>{$("firstMeter").value=p.micLevel();},75);
  }catch(e){
    if(firstProbe!==p)return;
    stopFirst();$("firstHelp").textContent="Микрофон недоступен. Можно войти без него и проверить доступ в настройках.";
  }
}
$("firstTest").onclick=()=>{if(firstProbe){stopFirst();$("firstHelp").textContent="Проверка завершена.";}else testFirst();};
$("firstIn").onchange=()=>{if(firstProbe)testFirst();};
$("firstMode").onchange=()=>$("firstSensitivity").classList.toggle("hidden",$("firstMode").value!=="vad");
$("firstTone").onclick=async()=>{
  firstTone?.close().catch(()=>{});
  const ctx=firstTone=new AudioContext(),out=$("firstOut").value;
  try{
    if(out!=="default")await ctx.setSinkId(out);
    await ctx.resume();
    const sine=ctx.createOscillator(),gain=ctx.createGain(),t=ctx.currentTime;
    sine.connect(gain);gain.connect(ctx.destination);
    sine.frequency.value=523;sine.frequency.setValueAtTime(659,t+.22);
    gain.gain.setValueAtTime(0,t);gain.gain.linearRampToValueAtTime(.07,t+.04);gain.gain.linearRampToValueAtTime(0,t+.56);
    sine.onended=()=>{if(ctx===firstTone){ctx.close().catch(()=>{});firstTone=null;}};
    sine.start();sine.stop(t+.6);
  }catch{$("firstHelp").textContent="Не удалось проиграть звук. Выбери другое устройство.";ctx.close().catch(()=>{});}
};
$("firstPic").onclick=()=>picker("image/*",async f=>{
  const file=await cropAvatar(f);
  if(!file || $("setup").classList.contains("hidden"))return;
  const preview=await avatarPreview(file);
  firstAvatar=file;
  $("firstPic").replaceChildren(preview,"Заменить аватар");
});
$("setupForm").onsubmit=e=>{
  e.preventDefault();
  if(!online&&!wizardPreview)return $("setupError").textContent="Подожди подключения";
  const name=$("setupName").value.trim(),handle=$("setupHandle").value.trim().replace(/^@/,"");
  if(name.length<2||!/^[a-zA-Z0-9_.]{3,20}$/.test(handle))return $("setupError").textContent="Имя — от двух символов. Ник — 3–20 латинских букв, цифр, точек или знаков _.";
  finishFirst();
  $("setupError").textContent="";
  prefs.showGame=$("firstGame").checked;
  prefs.voice={...prefs.voice,mode:$("firstMode").value,inputId:$("firstIn").value,outputId:$("firstOut").value,vadThreshold:+$("firstGate").value};
  savePrefs();applyPttKey();
  if(wizardPreview){
    $("setup").classList.add("hidden");$("demo").click();
    Object.assign(S.me,{name,handle});Object.assign(user(S.me.id),{name,handle});renderAll();
    firstPhoto().then(rememberDemoProfile).catch(()=>toast("Демо-профиль не сохранён"));return;
  }
  send({t:"profile",name,handle});
};
async function firstPhoto(){
  const file=firstAvatar;firstAvatar=null;
  if(!file||!S.liquid)return;
  try{
    if(!demo&&!S.cardGuard){
      const account=auth,uid=S.me.id;
      const preview=await avatarPreview(file);
      if(online && auth===account && S.me?.id===uid)
        openSettings("profile",{file,preview});
      return;
    }
    const uid=S.me.id,pic=await uploadAsset(file);
    if(S.me?.id===uid){
      const {bio,banner,hidden,frame,badge,color}=user(uid);
      send({t:"card",pic,bio,banner,hidden:!!hidden,frame,badge,color:color||"#77efce",expected:cardSnapshot(user(uid))});
    }
  }catch{toast("Аватар можно добавить позже в профиле");}
}
function showSetup(){
  $("main").classList.add("hidden");$("login").classList.add("hidden");
  const fresh=$("setup").classList.contains("hidden");
  $("setup").classList.remove("hidden");
  if(fresh){
    $("setupName").value="";$("setupHandle").value="";
    $("firstGame").checked=prefs.showGame!==false;
    $("firstMode").value="vad";$("firstMode").onchange();
    $("setupName").focus();scanFirst();
  }
}
addEventListener("pagehide",finishFirst);
function showLogin(err) {
  finishFirst();firstAvatar=null;$("firstPic").textContent="+ Выбрать аватар";
  $("setup").classList.add("hidden");
  $("login").classList.remove("hidden");
  $("main").classList.add("hidden");
  $("loginError").textContent = err || "";
}

// ---------- соединение ----------

function start() {
  $("login").classList.add("hidden");
  $("main").classList.remove("hidden");
  $("serverName").textContent = "";
  connect();
}

const writes=new PendingWrites(renderDelivery);
const clientId=crypto.randomUUID();
let connectionEpoch=0, fallback=false, failures=0, online=false, voiceRetry=0;
function netStatus(text) {
  $("serverName").textContent=text || (prefs.https ? "Только HTTPS" : "Связь · Авто");
  if ($("networkStatus")) $("networkStatus").textContent=$("serverName").textContent;
  $("connection")?.setAttribute?.("data-state", online ? "up" : "down");
}
function recovery(title,detail="",kind="network") {
  const panel=$("recovery");
  panel.classList.toggle("hidden",!title);
  panel.dataset.type=kind;
  $("recoveryTitle").textContent=title || "";
  $("recoveryDetail").textContent=detail;
  $("retry").classList.toggle("hidden",kind==="waiting");
  $("switchRoute").textContent=kind==="mic"?"Настроить микрофон":"Сменить канал";
  $("switchRoute").classList.toggle("hidden",kind==="waiting"||demo);
  $("abandon").classList.toggle("hidden",!(S.rejoin||S.retryRoom));
  $("abandon").textContent=S.rejoin?"Не возвращаться":"Скрыть";
}
function reconnectNow() {
  if (demo || !auth) return;
  clearTimeout(wsTimer);
  const old=ws;
  if (old) {
    // close may already be queued while audio capture is still live.
    old.manual=true;
    old.onclose({code:1000});
    if (old.readyState < 2) old.close();
  }
  clearTimeout(wsTimer);
  connect();
}
function forceMode(https) {
  if (demo) return;
  if (S.room && !confirm("Связь прервётся на время переключения. Вернуться в этот звонок автоматически?")) return;
  prefs.https=https; savePrefs(); fallback=false; failures=0;
  closeModal();
  netStatus(https?"Только HTTPS":"Связь · Авто");
  if (auth) reconnectNow();
}
function networkControls() {
  const mode=el("div",{id:"networkStatus",class:"routeLabel"},$("serverName").textContent);
  const media=voice?.pc ? "Медиа · WebRTC · "+(voice.route||voice.pc.connectionState) : "Активного сетевого звонка нет";
  return [
    el("h3",{},"Канал связи"), mode,
    note(demo?"В демо нет сетевого подключения. В клиенте доступен выбор между автоматическим режимом и HTTPS.":media),
    demo ? null : wrap(...[false,true].map(https=>{
      const chosen=!!prefs.https===https;
      const b=btn(https?"Только HTTPS":"Авто",()=>forceMode(https),chosen?"pill on":"pill");
      b.setAttribute("aria-pressed",String(chosen));
      return b;
    })),
    note("Авто начинает с WebSocket. При сбое клиент пробует HTTPS на том же сервере. Переключение прервёт соединение и заново подключит звонок."),
    wrap(btn("Офлайн-справка",()=>openSettings("help")), demo && S.me?.handle?btn("Показать обрыв связи",simulateLoss):auth?btn("Проверить сеть",diagnose):null)
  ];
}
function showNetwork() {
  if (S.me?.handle) {
    openSettings("voice");
    $("networkStatus")?.scrollIntoView({block:"center"});
    return;
  }
  sheet("Подключение",...networkControls(),auth&&!auth.temporary&&!demo?btn("Локальная история",openLibrary):null);
}
function simulateLoss(){
  if(!demo || !S.me?.handle)return;
  closeModal();
  S.rejoin=S.room;
  if(voice)leaveRoom(true);
  online=false;
  netStatus("Демо · связь прервана");renderChannels();
  recovery("Потеряна связь · пример",S.rejoin?"Возврат в «"+titleOf(S.rejoin)+"» при повторе.":"Данные в демо остаются на устройстве.");
}
function retryConnection() {
  const target=S.retryRoom || S.rejoin;
  S.retryRoom=null;
  if(demo){
    S.rejoin=null;online=true;netStatus("Демо · без сети");recovery();
    if(S.text && (!S.msgs.has(S.text) || histories.has(S.text)))requestHistory(S.text);
    if(target)previewCall(target);else if(S.me?.handle)renderChannels();
    return;
  }
  if(!online) { reconnectNow(); return; }
  recovery();
  if(target && permitted(target)) {
    if(voice)leaveRoom(true);
    joinRoom(target,true);
  }
}
function connectStatus(){
  if (S.rejoin) return "Возвращаемся в «"+(titleOf(S.rejoin)||"звонок")+"». Микрофон сейчас не передаёт звук.";
  return "Чаты и звонки временно недоступны. Черновики остаются здесь.";
}
function connect() {
  clearTimeout(wsTimer);
  if(demo||!auth)return;
  online=false;
  const relay=prefs.https||fallback;
  const mode=relay?"HTTPS":"WebSocket";
  netStatus("Подключение · "+mode);
  if (!S.me && !S.rejoin) recovery("Подключение…", "Ждём ответ сервера по "+mode, "waiting");
  const socket=ws=relay?new Relay(invoke,clientId):new WebSocket(auth.server.replace(/^http/, "ws") + "/api/ws");
  let watchdog;
  function timeout(){
    if(ws!==socket)return;
    socket.onclose({code:1006});
    socket.close();
  }
  function arm(ms){clearTimeout(watchdog);watchdog=setTimeout(timeout,ms);}
  arm(relay?26000:8500);
  socket.onopen=()=>{if(ws===socket)socket.send(JSON.stringify({t:"hello",key:auth.key,client:clientId,epoch:++connectionEpoch,privateMedia:true,groups:true}));};
  socket.onmessage=e=>{
    if(ws!==socket)return;
    const m=JSON.parse(e.data);
    if(m.t==="ready"){
      online=true;failures=0;
      netStatus("На связи · "+mode);
      recovery();
    }
    if(online){if(relay)clearTimeout(watchdog);else arm(35000);}
    onMessage(m);
  };
  socket.onclose = (e) => {
    if(ws!==socket)return;
    finishFirst();circleStop?.();discardRec();ws=null;online=false;clearTimeout(watchdog);
    if(settingsOpen && settingsTab==="voice") closeModal();
    if(e.code!==4003)writes.interrupt();
    if(e.code===4003){fallback=false;failures=0;wsBackoff=1000;}
    else if(!prefs.https && !socket.manual){
      if(!relay){fallback=true;failures=0;}
      else if(++failures>=2){fallback=false;failures=0;}
    }
    netStatus("Нет связи · "+(prefs.https||fallback?"HTTPS":"WebSocket"));
    endRing();stopWatching();
    for (const [, w] of rpcWait) w.reject(new Error("связь пропала"));
    rpcWait.clear();
    const wasRoom = S.room || S.joinTarget;
    S.joining=false; S.joinTarget=null; S.speaking.clear(); S.retryRoom=null;
    S.joinGeneration=(S.joinGeneration||0)+1;
    profilePending?.reject(Error("Нет связи. Проверь профиль после подключения."));
    if (e.code === 4003) {
      auth=null;
      recovery();
      if (voice) { voice.leave(); voice = null; }
      S.room = null;musicLevel();callUI();clearMedia();seenBy.clear();
      closePop(); closeModal(); toggleFriends(false); S.me=null; S.users.clear(); S.channels=[]; S.text=null; S.rejoin=null; S.msgs.clear(); $("messages").replaceChildren(); $("msgInput").value="";
      clearLogin();wipeArchive();
      netStatus("");return showLogin("Этот ключ не работает. Проверь его или попроси новый.");
    }
    if (voice) { voice.leave(); voice = null; }
    S.room = null;musicLevel();callUI();
    S.rejoin = wasRoom || S.rejoin;
    recovery("Восстанавливаем связь",connectStatus());
    if(!socket.manual)sfx("error");
    if(S.me)renderAll();
    wsTimer = setTimeout(connect, wsBackoff);
    wsBackoff = Math.min(wsBackoff * 2, 15000);
  };
}
setInterval(() => { if (online && ws?.readyState === 1 && !(ws instanceof Relay)) ws.send('{"t":"ping"}'); }, 12000);

function send(m) {
  if(!online)return false;
  if(demo){simulate(m);return true;}
  if(ws?.readyState!==1)return false;
  try {ws.send(JSON.stringify(m));return true;} catch {return false;}
}

function rtc(op, body) {
  if(!online || !ws || ws.readyState!==1)return Promise.reject(Error("Нет связи с сервером"));
  return new Promise((resolve, reject) => {
    const id = ++rpcId;
    rpcWait.set(id, { resolve, reject });
    send({ t: "rtc", id, op, body, room: S.joinTarget || S.room });
    setTimeout(() => { if (rpcWait.delete(id)) reject(new Error("сервер голоса не ответил")); }, 15000);
  });
}

function onMessage(m) {
  switch (m.t) {
    case "ready": {
      wsBackoff = 1000;
      const previousChannel=S.me?.id===m.me.id?S.text:null;
      if (!demo && m.me?.id) {
        try { Object.assign(prefs,activityFor(m.me.id)); }
        catch {
          Object.assign(prefs,{status:"",looking:false,showGame:false,channel:null});
          toast("Личные настройки недоступны. Статус и название игры не передаются.");
        }
      }
      if(!prefs.voice.mode)prefs.voice.mode=m.me?.handle&&!demo?"ptt":"vad";applyPttKey();
      if(!demo&&typeof m.profileText==="string")prefs.status=m.profileText;
      S.cardGuard=!!m.cardGuard;S.writeReceipt=!!m.writeReceipt;
      S.statusReceipt=!!m.statusReceipt;S.historyReceipt=!!m.historyReceipt;
      S.liquid=!!m.liquid; S.me = m.me; S.realtime = m.realtime;
      S.users = new Map(m.users.map((u) => [u.id, u]));
      S.privateChats=m.privateChats===true; S.channels=m.groups||[]; S.presence=m.presence; S.more.clear(); S.typing.clear(); S.unread.clear();
      S.dms = new Map((m.dms || []).map((d) => [d.channel, d.ts]));
      S.text = permitted(previousChannel)?previousChannel:permitted(prefs.channel)?prefs.channel:null;
      if(S.text)prefs.channel=S.text;appearance();
      S.msgs.clear(); recentEvents.clear(); clearHistoryRequests();
      writes.retain(S.me.id,permitted);pruneCompositions();
      if(!S.text || S.text!==previousChannel){
        compose=null; $("composeHint").classList.add("hidden");
        $("msgInput").value=local().drafts?.[S.text]||"";
      }
      if(S.text) requestHistory(S.text);
      if(!S.privateChats) $("serverName").textContent="· Пока работает только личка";
      if(!demo&&typeof m.profileText==="string")savePrefs();
      lastGame=null;updateGame();
      if (!S.me.handle) { showSetup(); break; }
      $("setup").classList.add("hidden"); $("main").classList.remove("hidden");
      renderAll();
      if (S.rejoin) { const r = S.rejoin; S.rejoin = null; if(permitted(r))joinRoom(r,true); }
      break;
    }
    case "status_written":
      if(profilePending?.kind==="status"&&m.ref===profilePending.message.ref)profilePending.resolve();
      break;
    case "own_status":
      if(typeof m.profileText==="string" && !demo && m.profileText!==prefs.status){
        prefs.status=m.profileText;
        savePrefs();
        if(settingsOpen&&settingsTab==="profile")toast("Статус изменён в другом окне. Открой профиль заново.",6000);
      }
      break;
    case "card_conflict": {
      const problem="Профиль изменён в другом окне. Открой его заново и проверь видимость перед сохранением.";
      if(profilePending?.kind==="card")profilePending.reject(Error(problem));
      else toast(problem);
      break;
    }
    case "profile":
      if (profilePending?.kind==="profile") {
        if (m.ok) { S.me=m.me; profilePending.resolve(); }
        else profilePending.reject(Error(m.error || "Проверь имя и ник"));
        break;
      }
      if (!m.ok) { $("setupError").textContent = m.error; toast(m.error); break; }
      if (!S.me.handle) { S.me = m.me; $("setup").classList.add("hidden"); $("main").classList.remove("hidden"); sfx("join"); renderAll(); firstPhoto();updateGame(); }
      else { S.me = m.me; toast("Готово!"); renderMe(); }
      break;
    case "found": showFound(m); break;
    case "friend_request":
      sfx("dm"); toast(`${user(m.from).name} (@${user(m.from).handle}) хочет дружить`, 7000);
      break;
    case "users": {
      const was = S.users;
      S.users = new Map(m.users.map((u) => [u.id, u]));
      verifyCard();
      for (const u of S.users.values()) if (u.rel === "friend" && was.get(u.id)?.rel === "out") { sfx("peerIn"); toast(`${u.name} теперь у тебя в друзьях`); }
      clearMedia();reconcile(); if (S.me?.handle) renderAll();
      break;
    }
    case "groups":
      clearMedia();S.channels=m.groups; reconcile();
      if(m.open) openText(m.open);
      renderAll(); break;
    case "call_ended":
      if(ringing?.room===m.room)endRing();
      if(S.room===m.room || S.joinTarget===m.room) {leaveRoom(true);toast("Звонок закончился");}
      break;
    case "presence": onPresence(m.presence); break;
    case "call_event":callEvent(m);break;
    case "pins":showPins(m);break;
    case "plan":showPlan(m.list);break;
    case "written": writes.finish(m.ref);break;
    case "changed":{
      if(!permitted(m.message.channel))break;
      writes.echo("changed",m.message);
      histories.get(m.message.channel)?.live.set(m.message.id,m.message);
      const list=S.msgs.get(m.message.channel)||[],i=list.findIndex(x=>x.id===m.message.id);
      if(i>=0){
        const r=meta(m.message).reactions||{},old=meta(list[i]).reactions||{};
        if(S.text===m.message.channel)burst(Object.entries(r).find(([id,e])=>old[id]!==e)?.[1]);
        list[i]=m.message;
      }
      if(S.text===m.message.channel)renderMessages("keep");
      renderChannels();
      break;
    }
    case "seen":if(permitted(m.channel)){receipts(m.channel,[m]);if(S.text===m.channel&&m.uid!==S.me.id)renderMessages("keep");}break;
    case "history": {
      if(!permitted(m.channel))break;
      const pending=histories.get(m.channel);
      if(!pending || (S.historyReceipt && pending.ref!==m.ref))break;
      endHistory(m.channel);
      // A server without request IDs can have only one outstanding read per
      // chat. Drain an expired response before issuing the queued fresh read.
      if(!S.historyReceipt && pending.timedOut && pending.followUp){
        if(pending.followUp.review && pending.before!=null && m.messages.every(row=>row.id<pending.before)){
          // Keep the requested older page, then fetch the latest page separately.
          pending.reviewNext=true;
        }else{
          requestHistory(m.channel,pending.followUp.review,pending.followUp.before);
          if(m.channel===S.text)renderMessages("keep");
          break;
        }
      }
      const reviewing=pending.review;
      receipts(m.channel,m.seen||[]);
      const cur = S.msgs.get(m.channel) || [];
      const rows=new Map(cur.map(row=>[row.id,row]));
      // A review is an explicit refresh, including edits to cached rows.
      // Changes delivered since the request take precedence over a delayed
      // snapshot. A deleted row must never reappear on a refresh.
      for(const row of m.messages){
        if(pending.live.has(row.id)){
          const live=pending.live.get(row.id);
          if(live)rows.set(row.id,live);else rows.delete(row.id);
        } else if(reviewing||!rows.has(row.id))rows.set(row.id,row);
      }
      S.msgs.set(m.channel,[...rows.values()].sort((a,b)=>a.id-b.id));
      if(reviewing && S.text===m.channel)toast(S.historyReceipt?
        "История обновлена. Сверь сообщения перед повторной отправкой.":
        "Получена история. Проверь последние сообщения перед повторной отправкой.");
      if(!reviewing||!cur.length||!S.more.has(m.channel))S.more.set(m.channel,m.more);
      if(pending?.reviewNext)requestHistory(m.channel,true);
      renderChannels();
      if (m.channel === S.text) renderMessages(cur.length === 0 ? "bottom" : "keep");
      break;
    }
    case "msg": {
      const msg = m.message;
      if(!permitted(msg.channel))break;
      const eventId=msg.channel+"/"+msg.id;
      if(recentEvents.has(eventId) || S.msgs.get(msg.channel)?.some(row=>row.id===msg.id)) break;
      writes.echo("msg",msg);
      recentEvents.add(eventId);
      if(recentEvents.size>1500) recentEvents.delete(recentEvents.values().next().value);
      if(group(msg.channel)) group(msg.channel).ts=msg.ts;
      if (S.msgs.has(msg.channel)) S.msgs.get(msg.channel).push(msg);
      else if(S.text===msg.channel) S.msgs.set(msg.channel,[msg]);
      S.fresh.set("m" + msg.id, Date.now());
      if (!quiet(msg.channel) && msg.user_id !== S.me.id && prefs.msgSound && (document.hidden || msg.channel !== S.text || isDm(msg.channel))) sfx(isDm(msg.channel) ? "dm" : "msg");
      if (isDm(msg.channel)) S.dms.set(msg.channel, msg.ts);
      S.typing.delete(msg.user_id);
      if (msg.channel === S.text) renderMessages("auto");
      else if(msg.user_id!==S.me.id) S.unread.set(msg.channel,(S.unread.get(msg.channel)||0)+1);
      if (!quiet(msg.channel)&& msg.user_id !== S.me.id && (document.hidden || msg.channel !== S.text)) {
        desk(user(msg.user_id).name+" · новое сообщение",msg.channel);
        toast(`${isDm(msg.channel) ? "Лично от " : ""}${user(msg.user_id).name}: ${snippet(msg)}`);
      }
      renderChannels();
      break;
    }
    case "msg_deleted":
      clearMedia();
      for(const pending of histories.values())pending.live.set(m.id,null);
      for (const list of S.msgs.values()) { const i = list.findIndex((x) => x.id === m.id); if (i >= 0) list.splice(i, 1); }
      renderMessages("keep");renderChannels();
      break;
    case "typing":
      if (m.channel === S.text) { S.typing.set(m.user, Date.now()); renderTyping(); }
      break;
    case "search": showSearch({...m,messages:m.messages.filter(row=>permitted(row.channel))}); break;
    case "rtc": {
      const w = rpcWait.get(m.id);
      if (!w) return;
      rpcWait.delete(m.id);
      m.error ? w.reject(new Error(m.error)) : w.resolve(m.body);
      break;
    }
    case "error": sfx("error"); toast(m.error, 6000); break;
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
  updateRing(before,p);
  if(!demo && S.watching && (!p[S.watching]?.screen || p[S.watching].room!==S.room))stopWatching();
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
      if ((t.role==="camera"&&joinedVideos&&t.kind==="video") || t.role === "mic" || (S.watching === id && (t.role === "screen" || t.role === "screenaudio"))) {
        wanted[`${st.session}:${t.name}`] = { userId: id, sessionId: st.session, track: t };
      }
    }
  }
  voice.sync(wanted);
  if (voice.missingMics) {
    for(const key of voice.missingMics.keys())if(!wanted[key])voice.missingMics.delete(key);
    showMissingMics();
  }
}

function announce() {
  // During negotiation room:null is a hang-up, not a mute update.
  if(!S.room || !voice)return;
  send({ t: "voice", room: S.room, session: voice?.session, tracks: voice ? voice.myTracks() : [],
    muted: !!(voice?.muted || voice?.deaf), deaf: !!voice?.deaf, screen: !!voice?.screen });
}

async function joinRoom(roomId,rejoining=false,relayOnly=false) {
  if (!online) return recovery("Нет связи",connectStatus());
  ++captureGeneration;
  if(settingsOpen && settingsTab==="voice")closeModal();
  if(demo)return previewCall(roomId);
  if(recording)return toast("Сначала заверши запись");
  circleStop?.();finishFirst();
  if (!S.privateChats || !permitted(roomId) || S.joining || S.room === roomId) return;
  if (!S.realtime) return toast("Звонки пока не настроены. Можно написать в чат.", 7000);
  endRing();
  const outgoing=!rejoining && !roomMembers(roomId).length;
  if (S.room) leaveRoom(true);
  recovery();
  S.retryRoom=null;
  const generation=S.joinGeneration=(S.joinGeneration||0)+1;
  S.joining = true; S.joinTarget=roomId;
  renderChannels();
  try {
    voice = new Voice({
      rtc: (op,body) => voice===pendingVoice ? rtc(op,body) : Promise.reject(Error("Звонок завершён")),
      me: S.me.id,
      onRemote: ev => { if (voice===pendingVoice) onRemote(ev); },
      onSpeaking: (uid, on) => {
        on ? S.speaking.add(uid) : S.speaking.delete(uid);
        document.querySelectorAll(`.avatar[data-uid="${uid}"]`).forEach((a) => a.classList.toggle("speaking", on));
      },
      onLevel: (lvl) => updateMeter(lvl),
      onConn: (st) => {
        if(voice!==pendingVoice)return;
        setVoiceState(st);
        if (st==="connected" && $("recovery").dataset.type==="media") {recovery();S.retryRoom=null;showMissingMics();}
        if(st==="failed"||st==="disconnected"){
          S.retryRoom=roomId;
          recovery("Прервалась передача голоса","Звонок «"+titleOf(roomId)+"». Проверь сеть или подключись заново.","media");
          setTimeout(()=>{
            if(voice!==pendingVoice || !online || S.room!==roomId || S.joining ||
               !["failed","disconnected"].includes(voice.pc?.connectionState) || Date.now()-voiceRetry<60000)return;
            voiceRetry=Date.now();
            const relayOnly=voice.turnReady;
            leaveRoom(true);
            joinRoom(roomId,true,relayOnly);
          },st==="failed"?1000:5000);
        }
      },
    });
    Object.assign(voice.settings, prefs.voice);
    for (const [uid, v] of Object.entries(prefs.volumes)) voice.volumes.set(uid, v);
    voice.muted = !!prefs.muted;
    voice.deaf = !!prefs.deaf;
    voice.onDeviceLost = restored => {
      if(voice!==pendingVoice)return;
      if(restored)toast("Микрофон отключён. Сейчас используется системный вход.");
      else {
        voice.setMuted(true); prefs.muted=true; savePrefs(); announce(); renderMe();
        S.retryRoom=roomId;
        recovery("Микрофон отключён","Проверь устройство в настройках и повтори вход.","mic");
      }
    };
    voice.onScreenEnded = () => { if(voice===pendingVoice){sfx("shareOff"); announce(); renderChannels();} };
    const pendingVoice=voice; try { await pendingVoice.join(relayOnly); } catch(e) { pendingVoice.leave(); throw e; }
    if(pendingVoice!==voice || !permitted(roomId)){
      pendingVoice.leave();
      if(voice===pendingVoice)voice=null;
      return;
    }
    if(prefs.voice.inputId && prefs.voice.inputId!==voice.settings.inputId)toast("Сохранённый микрофон недоступен. Выбран системный вход.");
    setVoiceState(voice.pc?.connectionState||"connecting");
    musicLevel();callSince=Date.now();logCall(roomId,"Подключение");
    S.room = roomId;
    announce();
    if(outgoing && !roomMembers(roomId).length)ring(roomId,S.me.id);
    // The outgoing cue is already the audible confirmation of this call.
    if(ringing?.room!==roomId || !ringing.stop)sfx("join");
    S.fresh.set(S.me.id, Date.now());
    syncPulls();
  } catch (e) {
    if (generation!==S.joinGeneration) return;
    S.retryRoom=roomId;
    const mic=["NotAllowedError","NotFoundError","NotReadableError","OverconstrainedError"].includes(e.name);
    recovery(mic?"Нет доступа к микрофону":"Не получилось войти в звонок",
      mic?"Проверь устройство и разрешения в разделе «Микрофон и связь».":e.message,mic?"mic":"media");
    sfx("error");
    if (voice) voice.leave();
    voice = null;
    S.room = null;musicLevel();callUI();
  } finally {
    if(generation===S.joinGeneration) {
      S.joining = false; S.joinTarget=null;
      renderAll();
    }
  }
}

function leaveRoom(silent) {
  if(settingsOpen && settingsTab==="voice")closeModal();
  ++captureGeneration;
  S.joinGeneration=(S.joinGeneration||0)+1; S.joinTarget=null; S.joining=false; S.retryRoom=null;
  if(online)recovery();
  endRing();
  if (!voice) {renderChannels();return;}
  stopWatching();
  voice.leave();
  voice = null;
  S.room = null;musicLevel();callUI();
  S.speaking.clear();
  send({ t: "voice", room: null });
  if (!silent) sfx("leave");
  renderAll();
}

function setVoiceState(st) {
  const s = $("voiceState"), box = s.parentElement;
  const map = { connected: "Ты в звонке", connecting: "Подключаюсь…", new: "Подключаюсь…",
    disconnected: "Связь барахлит…", failed: "Звонок прервался", closed: "Отключено" };
  s.textContent = map[st] || st;
  box.classList.toggle("bad", st !== "connected");
}
setInterval(async () => {
  if (!voice || voice.pc?.connectionState !== "connected") return;
  const ms = await voice.ping();
  if (ms != null && voice?.pc?.connectionState==="connected") $("voiceState").textContent = `${Math.floor((Date.now()-callSince)/60000)}:${String(Math.floor((Date.now()-callSince)/1000)%60).padStart(2,"0")} · ${ms} мс`;
}, 3000);

let watchTimer;
function showMissingMics(){
  const panel=$("recovery");
  const missing=voice?.missingMics;
  if(!online || !S.room || !missing || (!panel.classList.contains("hidden") && panel.dataset.type!=="remote"))return;
  if(!missing.size) {
    if(panel.dataset.type==="remote"){S.retryRoom=null;recovery();}
    return;
  }
  S.retryRoom=S.room;
  const names=[...new Set(missing.values())].map(id=>user(id).name).join(", ");
  recovery("Не слышно участника",names+" · переподключись к звонку.","remote");
}
function onRemote(ev) {
  if(ev.role==="mic" && S.room && voice){
    if(ev.type==="unavailable"){
      (voice.missingMics??=new Map()).set(ev.key,ev.userId);
      showMissingMics();
    }else if(ev.type==="added" && voice.missingMics?.delete(ev.key))showMissingMics();
    return;
  }
  if(ev.role==="camera"){
    if(ev.type==="added")cams.set(ev.userId,ev.stream);else cams.delete(ev.userId);
    videoPanel();return;
  }
  if(ev.role!=="screen" || ev.userId!==S.watching)return;
  if(ev.type==="error"){
    stopWatching();toast("Экран не загрузился. Нажми «Смотреть экран» ещё раз.",6500);return;
  }
  const video=$("stageVideo");
  video.srcObject=ev.type==="added"?ev.stream:null;
  if(video.srcObject){
    clearTimeout(watchTimer);
    $("stageTitle").textContent=user(ev.userId).name+" показывает экран";
    video.play().catch(()=>{if(video.srcObject===ev.stream)video.controls=true;});
  }
}

async function watch(uid) {
  const room=S.presence[uid]?.room;
  if(!room || !permitted(room) || !S.presence[uid].screen || uid===S.me.id)return;
  if(S.watching===uid){stopWatching();return;}
  if(S.room!==room){
    if(S.joining)return;
    const prompt=S.room?"Выйти из текущего звонка и зайти в этот, чтобы посмотреть экран?":"Чтобы смотреть экран, нужно зайти в звонок. Подключиться?";
    if(!confirm(prompt))return;
    if(!S.presence[uid]?.screen || S.presence[uid].room!==room)return;
    await joinRoom(room);
  }
  if(!voice || S.room!==room || S.presence[uid]?.room!==room || !S.presence[uid].screen)return;
  clearTimeout(watchTimer);
  S.watching=uid;resetInk();
  sfx("watch");
  $("stage").classList.remove("hidden");
  $("stageTitle").textContent="Подключаем экран · "+user(uid).name;
  $("stageVideo").srcObject=null;
  $("stageVideo").controls=false;
  watchTimer=setTimeout(()=>{
    if(S.watching===uid&&!$("stageVideo").srcObject){
      stopWatching();toast("Экран пока не загрузился. Попробуй подключиться ещё раз.",6000);
    }
  },15000);
  syncPulls();renderChannels();
}

function stopWatching(){
  clearTimeout(watchTimer);
  if(!S.watching)return;
  S.watching=null;resetInk();
  $("stage").classList.add("hidden");
  if(document.fullscreenElement===$("stageVideo"))document.exitFullscreen().catch(()=>{});
  $("stageVideo").srcObject=null;
  syncPulls();renderChannels();
}
$("stageClose").onclick = stopWatching;
$("stageFull").onclick = () => $("stageVideo").requestFullscreen?.();

$("leaveBtn").onclick = () => leaveRoom();
$("shareBtn").onclick = async () => {
  if (!voice) return;
  const owner=voice;
  $("shareBtn").disabled=true;
  try {
    if (voice.screen) { await voice.stopScreen(); sfx("shareOff"); }
    else { await voice.startScreen(prefs.quality); sfx("shareOn"); }
  } catch (e) {
    if (e.name !== "NotAllowedError") toast("Экран: " + e.message, 6000);
  }
  $("shareBtn").disabled=false;
  if(voice!==owner)return;
  announce();
  renderChannels();
};

$("micBtn").onclick = () => {
  if (prefs.deaf) return toast("Сначала включи звук кнопкой наушников. Пока он выключен, микрофон тоже отключён.");
  prefs.muted = !prefs.muted;
  voice?.setMuted(prefs.muted);
  savePrefs();
  sfx(prefs.muted ? "mute" : "unmute"); bump("micBtn");
  announce(); renderMe(); renderChannels();
};
$("deafBtn").onclick = () => {
  prefs.deaf = !prefs.deaf;
  if(prefs.deaf){ringing?.stop?.();sample?.();stopEffects();}
  voice?.setDeaf(prefs.deaf);
  savePrefs();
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
const applyPttKey = () => !demo && invoke("set_ptt", { vk: prefs.voice.mode === "ptt" ? prefs.pttVk : 0 }).catch(() => {});

// ---------- отрисовка ----------

function renderAll() {
  renderChannels(); renderPeople(); renderMe(); renderMessages("keep");
}

function roomMembers(roomId) {
  return Object.entries(S.presence).filter(([, p]) => p.room === roomId).map(([id, p]) => ({ id, ...p }));
}

const friends = () => [...S.users.values()].filter(u=>u.rel==="friend" && !u.gone);
const group = id => S.channels.find(c=>c.id===id);
const permitted = id => isDm(id) ? friends().some(u=>dmWith(u.id)===id) : !!group(id);
const titleOf = id => isDm(id) ? user(dmOther(id)).name : group(id)?.name;
function reconcile() {
  writes.retain(S.me?.id,permitted);pruneCompositions();
  if(ringing&&!permitted(ringing.room))endRing();
  for (const id of histories.keys())if(!permitted(id))endHistory(id);
  for (const map of [S.dms,S.msgs,S.unread,S.more]) for (const id of map.keys()) if (!permitted(id)) map.delete(id);
  if (S.room && !permitted(S.room)) leaveRoom(true);
  if (S.text && !permitted(S.text)) { cancelCompose(); S.text=null; S.typing.clear(); $("msgInput").value=""; closeModal(); }
}
function toggleFriends(show) {
  $("friends").classList.toggle("hidden",!show);
  $("friendsBtn").classList.toggle("current",show);
  $("chatsBtn").classList.toggle("current",!show);
  if(show) $("addFriendInput").focus();
}
$("friendsBtn").onclick=()=>toggleFriends($("friends").classList.contains("hidden"));
$("hideFriends").onclick=()=>toggleFriends(false);
addEventListener("keydown",e=>{ if(e.key==="Escape") toggleFriends(false); });
function choose(multi) {
  toggleFriends(false);
  if(multi && !S.privateChats) return toast("С группами пока придётся подождать. В личку уже можно писать.");
  const peers=friends(), selected=new Set();
  const name=el("input",{maxlength:48,placeholder:"Как назовём группу?",required:true});
  const submit=el("button",{class:"primary",disabled:true},"Создать группу");
  const count=el("p",{class:"muted"},"Кого зовём? Выбери от 2 до 15 друзей.");
  const update=()=>{submit.disabled=!name.value.trim() || selected.size<2 || selected.size>15; count.textContent="Выбрано "+selected.size+" · от 2 до 15 друзей";};
  name.oninput=update;
  const form=el("form",{class:"card"},el("h2",{},multi?"Новая группа":"Новый чат"),
    multi?name:null,multi?count:null,
    peers.map(u=>{
      const cb=el("input",{type:"checkbox",onchange:e=>{if(e.target.checked) selected.add(u.id); else selected.delete(u.id);update();}});
      return el(multi?"label":"button",multi?{class:"person pick"}:{class:"person",type:"button",onclick:()=>{closeModal();openText(dmWith(u.id));}},
        avatar(u),el("span",{class:"grow"},u.name+" · @"+u.handle),multi?cb:null);
    }),
    peers.length<(multi?2:1)?el("button",{type:"button",class:"pill",onclick:()=>{closeModal();toggleFriends(true);}},"Найти друзей по @нику"):null,
    multi?submit:null,el("button",{type:"button",class:"pill",onclick:closeModal},"Отмена"));
  form.onsubmit=e=>{e.preventDefault(); if(!multi || submit.disabled)return;
    send({t:"create_group",name:name.value.trim(),members:[...selected]});closeModal();};
  openModal(form);if(multi)name.focus();
}
$("newChat").onclick=()=>choose(false);
$("newGroup").onclick=()=>choose(true);
$("details").onclick=()=>{
  const g=group(S.text); if(!g)return;
  openModal(el("div",{class:"card"},el("h2",{},g.name),
    g.members.map(uid=>el("div",{class:"person"},avatar(user(uid)),user(uid).name)),
    el("button",{class:"pill danger",onclick:()=>{
      if(!confirm("Выйти из группы? Ты больше не увидишь переписку. Если сейчас идёт звонок, он закончится для всех."))return;
      send({t:"leave_group",channel:g.id});closeModal();
    }},"Выйти из группы"),el("button",{class:"pill",onclick:closeModal},"Закрыть")));
};
$("call").onclick=()=>{
  if(S.room===S.text)return leaveRoom(false);
  if(S.room && !confirm("Перейти в другой звонок? Из этого ты выйдешь."))return;
  joinRoom(S.text);
};
const recentEvents=new Set(), histories=new Map();
const snippet=message=>iconText(message).replace(/\|\|[\s\S]*?\|\|/g,"Скрытый текст");
function endHistory(id){
  clearTimeout(histories.get(id)?.timer);
  histories.delete(id);
}
function clearHistoryRequests(){
  for(const id of histories.keys()) endHistory(id);
}
function requestHistory(id,review=false,before){
  if(!permitted(id))return;
  const prev=histories.get(id);
  if(prev?.pending){
    if(review){
      if(prev.before){
        prev.reviewNext=true;
        toast("Загружаем предыдущие сообщения. Затем проверим последние.");
      }else prev.review=true;
    }
    return;
  }
  if(!S.historyReceipt && prev?.timedOut){
    if(review || !prev.followUp)prev.followUp={review,before};
    return;
  }
  const pending={pending:true,review,before,ref:crypto.randomUUID(),live:new Map()};
  const fail=(expired=false)=>{
    if(histories.get(id)!==pending)return;
    pending.pending=false;
    pending.timedOut=expired;
    if(expired && !S.historyReceipt && pending.reviewNext)pending.followUp={review:true};
    if(S.text===id){
      if((!expired || S.historyReceipt) && (pending.review||pending.reviewNext))
        toast("История не обновилась. Проверь связь и повтори сверку.",6000);
      renderMessages("keep");
    }
  };
  histories.set(id,pending);
  if(!online)return fail();
  pending.timer=setTimeout(()=>fail(true),12000);
  if(!send({t:"history",channel:id,before,ref:pending.ref})){clearTimeout(pending.timer);fail();}
}
function checkHistory(item){
  if(!permitted(item.channel)||!writes.entries.has(item.ref))return;
  if(!online)return toast("Дождись подключения. Сообщение могло дойти до сервера.");
  closeModal();
  openText(item.channel);
  if(!histories.get(item.channel)?.timedOut || S.historyReceipt)toast("Обновляем историю…");
  requestHistory(item.channel,true);
  renderMessages("bottom");
}
function groupImage(g) {
  const box=el("span",{class:"groupPic"});
  if (g.pic) box.append(photoView(g.pic,""));
  else if (demo && g.id==="g:"+"A".repeat(20)) box.append(portrait("moon"));
  else if (demo && g.id==="g:"+"B".repeat(20)) box.append(portrait("hills"));
  else box.append(initial(g.name));
  return box;
}
function participants(){
  if(!S.room)return [];
  const all=roomMembers(S.room).filter(p=>p.id!==S.me.id);
  if(demo) {
    const ids=isDm(S.room)?[dmOther(S.room)]:(group(S.room)?.members||[]).filter(id=>id!==S.me.id).slice(0,2);
    all.push(...ids.map((id,i)=>({id,muted:i===1,example:true})));
  }
  return [{id:S.me.id,muted:prefs.muted,deaf:prefs.deaf,screen:voice?.screen},...all];
}
function renderChannels(){
  const gl=$("groupList"),dl=$("dmList");
  const box=$("messages"),atEnd=box.scrollHeight-box.scrollTop-box.clientHeight<45;
  gl.replaceChildren();dl.replaceChildren();
  const match=$("filter").value.trim().toLocaleLowerCase();
  const row=(id,label,pic,sub)=>{
    const n=S.unread.get(id), live=online?roomMembers(id).length:0;
    const latest=S.msgs.get(id)?.filter(m=>!opt("hidden",m.id)).at(-1);
    const preview=latest && !voice?.screen && (prefs.listPreview??demo)?((latest.user_id===S.me.id?"Ты: ":"")+snippet(latest)):sub;
    return el("button",{
      class:"chan"+(S.text===id?" active":""),title:label+" · "+sub,
      "aria-current":S.text===id?"true":null, onclick:()=>openText(id)
    },pic,el("span",{class:"rowWords"},
      el("strong",{class:"clip"},opt("pins",id)?icon("star"):null,label),
      el("small",{class:"clip"},preview)),
      el("span",{class:"rowTail"},n?el("span",{class:"badge"},n>99?"99+":n):null,
        live?el("span",{class:"ok"},svg(ICON_VOICE)," "+live):latest?el("time",{},fmtTime(latest.ts)):null));
  };
  const inOrder=(x,y)=>Number(!!opt("pins",y))-Number(!!opt("pins",x));
  for (const g of [...S.channels].filter(g=>!opt("archive",g.id) && g.name.toLocaleLowerCase().includes(match))
    .sort((a,b)=>inOrder(a.id,b.id)||b.ts-a.ts))
    gl.append(row(g.id,g.name,groupImage(g),"Участники · "+g.members.length));
  $("groupTitle").classList.toggle("hidden",!gl.childNodes.length);
  for(const u of friends().filter(u=>!opt("archive",dmWith(u.id)) && (u.name+" @"+u.handle).toLocaleLowerCase().includes(match))
    .sort((a,b)=>inOrder(dmWith(a.id),dmWith(b.id))||(S.dms.get(dmWith(b.id))||0)-(S.dms.get(dmWith(a.id))||0))){
    const av=avatar(u);if(online&&S.presence[u.id])av.append(el("span",{class:"online"}));
    dl.append(row(dmWith(u.id),u.name,av,"@"+u.handle));
  }
  $("dmTitle").classList.toggle("hidden",!dl.childNodes.length);
  const empty=$("emptyList");
  empty.classList.toggle("hidden",!!(dl.childElementCount+gl.childElementCount));
  empty.replaceChildren(note(!S.me?"Подключаем чаты…":match?"Ничего не найдено":"Здесь появятся твои чаты."),
    !S.me?null:match?btn("Сбросить поиск",()=>{$("filter").value="";renderChannels();}):btn("Найти друзей",()=>toggleFriends(true)));
  const pending=[...S.users.values()].filter(u=>u.rel==="in"&&!u.gone).length;
  $("pending").textContent=String(pending);$("pending").classList.toggle("hidden",!pending);
  const g=group(S.text), members=online && S.text ? roomMembers(S.text) : [];
  if (S.me && isDm(S.text)) {
    const peer=user(dmOther(S.text));
    $("chanSubtitle").textContent="@"+peer.handle+" · "+(!online?"статус неизвестен":S.presence[peer.id]?"в сети":"не в сети");
  }
  $("roomMenu").classList.toggle("hidden",!S.text);
  $("details").classList.toggle("hidden",!g);
  $("details").title=g?"Участники группы · "+g.members.length:"Участники группы";
  const call=$("call"), here=S.room && S.room===S.text;
  call.classList.toggle("hidden",!S.text || !S.privateChats || !!here);
  call.disabled=S.joining||!online;
  call.replaceChildren(icon("phone"),S.joining?"Подключение…":demo?"Тест звонка":members.length?"Присоединиться":"Позвонить");
  const inCall=!!S.room;
  const peers=inCall?participants():members;
  const title=inCall?titleOf(S.room):S.joining?titleOf(S.joinTarget):titleOf(S.text);
  $("callPanel").classList.toggle("hidden",!S.joining&&!inCall&&!peers.length);
  $("callLocation").textContent=(S.joining?"Подключение · ":"Звонок · ")+(title||"")+"  ·  "+peers.length;
  $("callLocation").title=title||"";
  $("callLocation").onclick=()=>openText(S.room||S.joinTarget||S.text);
  $("callHint").textContent=demo?"Демо · без передачи звука":inCall&&here?"Ты в звонке":"";
  $("goToCall").classList.toggle("hidden",!inCall||here);
  $("goToCall").onclick=()=>openText(S.room);
  $("foldCall").classList.toggle("hidden",!peers.length);
  const bar=$("live");
  bar.classList.toggle("hidden",!peers.length);
  bar.replaceChildren(...peers.map(p=>{
    const mine=p.id===S.me.id, watching=S.watching===p.id;
    const who=user(p.id), label=mine?"Ты":who.name;
    const state=p.deaf?"Звук и микрофон выкл.":p.muted?"Микрофон выкл.":p.example?"Участник демо":mine&&prefs.voice.mode==="ptt"?"Клавиша "+prefs.pttLabel:"Микрофон вкл.";
    return el("div",{class:"livePeer"+(p.muted||p.deaf?" silent":"")},
      el("button",{class:"member",title:who.name+" · "+state,onclick:e=>friendPop(p.id,e)},avatar(who),
        el("span",{class:"rowWords"},el("strong",{class:"clip"},label),
          el("small",{},icon(p.deaf||p.muted?"muted":"mic"),state))),
      p.screen&&!mine?el("button",{class:"watchScreen",disabled:S.joining,
        title:who.name+" показывает экран",onclick:()=>watch(p.id)},
        icon("screen"),watching?"Закрыть экран":"Смотреть экран"):null);
  }));
  renderVoiceBar();
  if(atEnd)box.scrollTop=box.scrollHeight;
}
$("filter").oninput=renderChannels;
$("backToChat").onclick=$("showRooms").onclick=()=>$("main").classList.toggle("showRooms");
$("chatsBtn").onclick=()=>{toggleFriends(false);$("filter").focus();};
$("self").onclick=()=>openSettings("profile");
$("returnCall").onclick=()=>{if(S.room)openText(S.room);};
$("foldCall").onclick=()=>{
  const folded=$("callPanel").classList.toggle("folded");
  $("foldCall").title=folded?"Показать участников":"Свернуть участников";
  $("foldCall").setAttribute("aria-label",$("foldCall").title);
  $("foldCall").setAttribute("aria-expanded",String(!folded));
};
$("callMic").onclick=()=>$(prefs.deaf?"deafBtn":"micBtn").click();
$("connection").onclick=showNetwork;
$("switchRoute").onclick=()=>$("recovery").dataset.type==="mic"?openSettings("voice"):showNetwork();
$("retry").onclick=retryConnection;
$("abandon").onclick=()=>{
  S.rejoin=null; S.retryRoom=null;
  if(demo&&!online)return retryConnection();
  if(online)recovery();else recovery("Восстанавливаем связь",connectStatus());
};
function openGuide(index=0){
  openSettings("help");
  const items=document.querySelectorAll(".faq");
  items.forEach((item,i)=>item.open=index===i);
  items[index]?.scrollIntoView({block:"nearest"});
}
for(const id of ["helpTop","helpSetup","helpLogin","helpError"])$(id).onclick=()=>{
  const problem=id==="helpError"?$("recovery").dataset.type:"";
  openGuide(id==="helpSetup"||problem==="mic"?2:["media","remote"].includes(problem)?3:0);
};
window.addEventListener("online",()=>{if(!demo && !online && auth)reconnectNow();});
window.addEventListener("offline",()=>{
  if (!demo && auth && ws) {
    const sock=ws;
    sock.onclose({code:1006});sock.close();
  }
});
function renderVoiceBar() {
  callUI();
  $("voiceStatus").classList.toggle("hidden", !S.room);
  if (!S.room) return;
  $("voiceRoomName").textContent = titleOf(S.room) || "";
  $("returnCall").classList.toggle("sameRoom",S.room===S.text);
  $("shareBtn").replaceChildren(icon("screen"),voice?.screen?"Остановить показ":"Показать экран");
  $("shareBtn").classList.toggle("on", !!voice?.screen);
  $("callMic").replaceChildren(icon(prefs.muted||prefs.deaf?"muted":"mic"),
    prefs.deaf?"Включить звук":prefs.muted?"Включить микрофон":"Выключить микрофон");
  $("callMic").classList.toggle("off",!!(prefs.muted||prefs.deaf));
  $("callMic").setAttribute("aria-pressed",String(!(prefs.deaf||prefs.muted)));
}
function renderMe() {
  if (!S.me) return;
  const me = user(S.me.id);
  $("meAvatar").replaceWith(Object.assign(avatar(me, "big"), { id: "meAvatar" }));
  $("meName").textContent = me.name;
  const mode = prefs.voice.mode || "vad";
  $("meHint").textContent = prefs.deaf ? "Звук и микрофон выкл." : prefs.muted ? "микрофон выключен" :
    mode === "ptt" ? `Говорить: ${prefs.pttLabel}` : "Микрофон по голосу";
  const muted=!!(prefs.muted||prefs.deaf);
  $("micBtn").replaceChildren(icon(muted?"muted":"mic"));
  $("micBtn").classList.toggle("off", muted);
  $("micBtn").title=prefs.deaf?"Сначала включи звук":muted?"Включить микрофон":"Выключить микрофон";
  $("deafBtn").title=prefs.deaf?"Включить звук":"Выключить звук и микрофон";
  for(const [id,pressed] of [["micBtn",!muted],["deafBtn",!prefs.deaf]]){
    $(id).setAttribute("aria-label",$(id).title);$(id).setAttribute("aria-pressed",String(pressed));
  }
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
      const room = p.room && permitted(p.room) ? titleOf(p.room) : null;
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
  if (nOn + nOff <= 1) off.append(el("p", { class: "muted small empty" }, "Введи @ник друга наверху, чтобы найти его."));
}

function linkify(text) {
  if(demo)return document.createTextNode(text);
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
  const peer=dm?user(dmOther(S.text)):null;
  $("chanHash").replaceChildren(...(ch?[dm?avatar(peer):groupImage(ch)]:[]));
  $("chanName").textContent=ch?.name || "Чаты";
  $("chanName").title=ch?.name||"";
  $("chanSubtitle").textContent=dm?"@"+peer.handle+" · "+(!online?"статус неизвестен":S.presence[peer.id]?"в сети":"не в сети"):ch?"Группа · участников "+ch.members.length:"";
  $("composer").classList.toggle("hidden",!ch);
  $("msgInput").placeholder=dm?"Напиши что-нибудь…":"Напиши ребятам…";
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
  const prevH = box.scrollHeight, prevTop = box.scrollTop;
  box.replaceChildren();
  cacheLater();
  const list = (S.msgs.get(S.text) || []).filter(m=>!opt("hidden",m.id));
  const active=$("actionPop")?.dataset.message;
  if(active&&!list.some(m=>String(m.id)===active))closeActions();
  const pin=list.filter(x=>meta(x).pin).at(-1);
  $("pinned").classList.toggle("hidden",!pin);
  $("pinned").replaceChildren();
  if(pin)$("pinned").append(btn("📌 "+iconText(pin).slice(0,55),e=>actions(pin,e)));
  markRead();
  const request=histories.get(S.text);
  const delayed=!!(ch && online && !S.historyReceipt && request?.timedOut);
  $("historyDelay").classList.toggle("hidden",!delayed);
  if(delayed)$("historyDelayLabel").textContent=request.followUp
    ?"Ждём ответ сервера. Затем запросим историю заново."
    :"История задерживается. Можно подождать или переподключиться.";
  box.setAttribute("aria-busy",String(!!request?.pending));
  if(ch && !list.length && request) {
    const loading=request.pending || delayed;
    box.append(el("div",{class:"welcome",role:"status"},el("h2",{},loading?"Загружаем сообщения…":"Не удалось получить историю"),
      loading?null:btn("Загрузить ещё раз",()=>{requestHistory(S.text);renderMessages("keep");})));
  } else if(!ch || !list.length) {
    const welcome=el("div",{class:"welcome"},
      ch?null:el("img",{class:"helloLogo",src:"zareg.png",alt:""}),
      el("h1",{},ch?ch.name:"Кому напишем?"),
      el("p",{class:"muted"},ch?(dm?"Можно начать с простого «привет» 👋":"Здесь только ваша компания. Кто первый скажет «привет»?"):"Можно один на один, а можно всей компанией."),
      ch?null:el("div",{},el("button",{class:"primary",onclick:()=>choose(false)},"Новый чат"),el("button",{class:"pill",onclick:()=>choose(true)},"Создать группу")));
    box.append(welcome);
  }
  if (S.more.get(S.text) && !delayed) {
    box.append(el("button",{class:"pill more",disabled:!!request?.pending,onclick:()=>{
      requestHistory(S.text,false,S.msgs.get(S.text)?.[0]?.id);
      renderMessages("keep");
    }},request?.pending?"Загрузка…":"Показать ещё"));
  }
  let prev = null;
  for (const m of list) {
    if (!prev || fmtDay(prev.ts) !== fmtDay(m.ts)) box.append(el("div", { class: "day" }, fmtDay(m.ts)));
    const cont = prev && prev.user_id === m.user_id && m.ts - prev.ts < 5 * 60000 && fmtDay(prev.ts) === fmtDay(m.ts);
    const u = user(m.user_id);

    const isNew = Date.now() - (S.fresh.get("m" + m.id) || 0) < 600;
    box.append(el("div", { oncontextmenu:e=>{e.preventDefault();actions(m,e);}, class: `msg ${active===String(m.id)?"actionTarget":""} ${m.user_id===S.me?.id?"own":""} ${cont ? "cont" : ""} ${isNew ? (m.user_id === S.me?.id ? "new mine" : "new") : ""}` }, avatar(u),
      el("div", { class: "body" },
        cont ? null : el("div", { class: "head" }, el("span", { class:"who","data-color":u.color, style:"color:"+nameColor(u.color) }, u.name)),
        ...messageParts(m)),
      btn("•••",e=>actions(m,e),"del")));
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

function lightbox(src) {
  const lb = el("div", { class: "lightbox", onclick: () => lb.remove() }, el("img", { src }));
  document.body.append(lb);
}

function openText(id) {
  closeActions();
  if(!permitted(id))return;
  toggleFriends(false);
  if(S.text!==id){
    discardRec();
    pauseComposition();
    $("msgInput").value=local().drafts?.[id]||"";
    const saved=pausedCompositions.get(id);
    if(saved && saved.uid===S.me.id){
      pausedCompositions.delete(id);
      prep(saved.context.kind,saved.context.m);
      $("msgInput").value=saved.text;
    }
  }
  S.text = id;appearance();const panel=document.querySelector(".chat");panel.classList.remove("switch");void panel.offsetWidth;panel.classList.add("switch");
  prefs.channel = id; savePrefs();
  S.unread.delete(id);
  S.typing.clear();
  $("main").classList.remove("showRooms");
  if (!S.msgs.has(id)) requestHistory(id);
  renderChannels();
  renderMessages("bottom");
  $("msgInput").focus();
}

// ---------- сообщения ----------

let lastTyping = 0;
$("msgInput").addEventListener("input", () => {
  draft();if (Date.now() - lastTyping > 3000) { lastTyping = Date.now(); send({ t: "typing", channel: S.text }); }
});
$("composer").onsubmit = (e) => {
  e.preventDefault();
  const text = $("msgInput").value;
  if (!text.trim() || !permitted(S.text)) return;
  post({text});
};
$("attachBtn").onclick=special;
$("fileInput").onchange=e=>{sendFiles(e.target.files);e.target.value="";};
$("msgInput").addEventListener("paste",e=>{if(e.clipboardData?.files.length){e.preventDefault();sendFiles(e.clipboardData.files);}});
const chat = document.querySelector(".chat");
chat.addEventListener("dragover", (e) => { e.preventDefault(); $("composer").classList.add("drop"); });
chat.addEventListener("dragleave", () => $("composer").classList.remove("drop"));
chat.addEventListener("drop", (e) => {
  e.preventDefault(); $("composer").classList.remove("drop");
  sendFiles(e.dataTransfer.files);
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
    box.replaceChildren(el("div", { class: "found" }, el("div", { class: "info muted small" }, m.self ? "Это твой ник 🙂" : `Не нашёл @${m.handle}. Проверь ник.`), close));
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
  const label = el("label", {}, `Громкость · ${vol}%`);
  const kids = [
    el("div", { class: "top" }, avatar(u, "big"),
      el("div", {}, el("div", { style: "font-weight:700" }, u.name), el("div", { class: "at" }, u.handle ? "@" + u.handle : ""),
        u.rel === "friend" || u.rel === "me" ? el("div", { class: "muted small" }, p ? (p.status || (p.room ? "в голосе" : "в сети")) : "не в сети") : null),
      el("button", { class: "x", onclick: closePop, "aria-label": "Закрыть" }, "✕")),
  ];
  if(u.banner)kids.push(photoView(u.banner,"cover"));if(u.bio)kids.push(note(u.bio));
  if (uid !== S.me.id) {
    const range = el("input", { type: "range", min: 0, max: 200, step: 5, value: vol, "aria-label": "Громкость друга" });
    range.oninput = () => {
      const v = Number(range.value);
      label.textContent = `Громкость · ${v}%`;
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
  if (p?.screen && S.room && p.room === S.room && uid !== S.me.id) row.append(el("button", { class: "pill", onclick: () => { closePop(); watch(uid); } }, S.watching===uid?"Закрыть экран":"Смотреть экран"));
  if (row.childNodes.length) kids.push(row);
  pop.replaceChildren(...kids);
  pop.classList.remove("hidden");
  const r = e.currentTarget.getBoundingClientRect();
  const x = r.right + 8 + 260 > innerWidth ? r.left - 268 : r.right + 8;
  pop.style.left = Math.max(8, x) + "px";
  pop.style.top = Math.min(innerHeight - pop.offsetHeight - 8, r.top) + "px";
}

function openModal(card) {
  if(settingsOpen && !card.classList.contains("settings")) closeModal();
  closeActions();
  $("modalBody").replaceWith(Object.assign(card, { id: "modalBody" }));
  $("modal").classList.remove("hidden");
}
function closeModal() {
  closeActions();
  circleStop?.();
  if(previewUrl){URL.revokeObjectURL(previewUrl);previewUrl=null;}
  sample?.();
  $("modal").classList.add("hidden");
  if(closeTheme){closeTheme();closeTheme=null;}
  if (settingsOpen) { stopSettingsSection();settingsOpen=false;settingsTab=""; }
  $("modalBody").replaceChildren();
}
$("modal").addEventListener("mousedown", (e) => { if (e.target === $("modal")) closeModal(); });
addEventListener("keydown", (e) => { if (e.key === "Escape" && !capturing && !$("avatarCrop").open) { closeModal(); closePop(); } });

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

const sections = {
  profile:["Профиль","person"], look:["Внешний вид","paint"],
  sounds:["Звук и уведомления","wave"],voice:["Микрофон и связь","mic"],help:["Помощь","help"]
};
let settingsTab="", settingsCleanup=null, cancelKey=null;
function stopSettingsSection(){
  cancelKey?.();
  clearInterval(testTimer);
  testVoice?.stopTest(); testVoice=null;
  sample?.();sample=null;stopEffects();
  settingsCleanup?.();settingsCleanup=null;
}
function helpSection(){
  return [
    el("div",{class:"offlineNote"},icon("check"),"Справка уже на устройстве. Интернет не нужен."),
    ...guide.map(([title,steps],i)=>el("details",{class:"faq",open:i===0},
      el("summary",{},title),el("ol",{},steps.map(s=>el("li",{},s))))),
    wrap(btn("Канал связи",showNetwork), S.me?.handle?btn("Проверить микрофон",()=>openSettings("voice")):null,btn("Что нового",$("news").onclick)),
    note("Быстрые клавиши в окне Zareg · Ctrl + Shift + M — микрофон, Ctrl + Shift + D — звук.")
  ];
}
function openSettings(tab="profile",initialPhoto) {
  if(!sections[tab])tab="profile";
  const signed=!!S.me?.handle;
  if(!signed)tab="help";
  if(!settingsOpen){
    closePop();closeModal();
    settingsOpen=true;
    const nav=el("nav",{class:"settingsNav","aria-label":"Разделы настроек"},
      el("h2",{},signed?"Настройки":"Zareg"),
      ...Object.entries(sections).filter(([id])=>signed||id==="help").map(([id,[label,symbol]])=>{
        const button=btn(label,()=>openSettings(id),"tab");
        button.dataset.tab=id;button.prepend(icon(symbol));return button;
      }),
      el("span",{class:"spacer"}),
      el("span",{id:"verLabel",class:"small muted"},demo?"Демо · без сети":"Zareg"));
    const close=btn(icon("close"),closeModal,"icon dismiss");
    close.setAttribute("aria-label","Закрыть настройки");
    openModal(el("div",{class:"card settings"},nav,
      el("section",{class:"settingsBody"},
        el("div",{class:"settingsHeading"},el("h2",{id:"currentTab"}),close),
        el("div",{id:"sectionBody"}))));
    invoke("version").then(ver=>{if($("verLabel"))$("verLabel").textContent="Zareg "+ver+(demo?" · демо":"");}).catch(()=>{});
  }
  if(!$("sectionBody"))return;
  stopSettingsSection();settingsTab=tab;
  for(const node of document.querySelectorAll(".tab[data-tab]"))node.setAttribute("aria-current",String(node.dataset.tab===tab));
  $("currentTab").textContent=sections[tab][0];
  const body=$("sectionBody");
  body.replaceChildren();
  if(tab==="help") body.append(...helpSection().filter(Boolean));
  if(tab==="profile") body.append(...profileControls(initialPhoto).filter(Boolean));
  if(tab==="look") body.append(...themeControls(false));
  if(tab==="sounds") body.append(...soundControls().filter(Boolean));
  if(tab==="voice") voiceControls(body);
  body.scrollTop=0;
}
$("settingsBtn").onclick=()=>openSettings();
document.querySelector(".mobileSettings").onclick=()=>openSettings();

function voiceControls(body) {
  const v=Object.assign({inputId:"default",outputId:"default",mode:"vad",vadThreshold:18,
    noiseSuppression:true,echoCancellation:true,autoGainControl:true},prefs.voice);
  const session=voice;
  const probe=testVoice=session?null:new Voice({rtc,me:S.me.id});
  if(probe)Object.assign(probe.settings,v);
  const current=()=>settingsOpen && settingsTab==="voice" && (session?voice===session:testVoice===probe&&!voice);
  const save=()=>{prefs.voice={...v};savePrefs();renderMe();renderVoiceBar();};
  const inSel=el("select",{id:"audioInput","aria-label":"Микрофон",disabled:S.joining},el("option",{value:"default"},"Ищем микрофоны…"));
  const outSel=el("select",{id:"audioOutput","aria-label":"Вывод звука"},el("option",{value:"default"},"Ищем устройства…"));
  const micHelp=el("p",{class:"muted small",id:"micHelp",role:"status"},
    session?(demo?"Тест звонка без передачи. Выйди из него для локальной проверки.":"Шкала показывает уровень текущего входа. Для сброса доступа выйди из звонка."):"Тест начнётся только по кнопке. Звук остаётся на устройстве.");
  const resetMic=btn("Сбросить разрешение на микрофон",()=>T?checkMic(true):openGuide(2));
  resetMic.id="resetMic";resetMic.disabled=!!(session||S.joining);
  const testBtn=btn("Проверить микрофон",()=>checkMic(false),"primary");
  testBtn.id="testMic";testBtn.disabled=!!(session||S.joining);
  const opt=(list,cur)=>[
    el("option",{value:"default"},T?"Как в Windows":"Системное устройство"),
    ...list.filter(d=>d.deviceId && !["default","communications"].includes(d.deviceId))
      .map((d,i)=>el("option",{value:d.deviceId,selected:d.deviceId===cur},d.label||"Устройство "+(i+1))),
    ...(cur!=="default" && !list.some(d=>d.deviceId===cur)?[el("option",{value:cur,selected:true},"Сохранённое устройство · нет доступа")]:[])
  ];
  async function refresh(){
    const {inputs,outputs}=await devices();
    if(!current())return;
    inSel.replaceChildren(...opt(inputs,session?.settings.inputId||(probe?.test && probe.settings.inputId)||v.inputId));
    outSel.replaceChildren(...opt(outputs,session?.settings.outputId||v.outputId));
  }
  refresh();
  navigator.mediaDevices?.addEventListener?.("devicechange",refresh);
  settingsCleanup=()=>navigator.mediaDevices?.removeEventListener?.("devicechange",refresh);
  async function checkMic(reset){
    if (!current() || !probe || testBtn.disabled || S.joining) return;
    if(probe.test){
      probe.stopTest();clearInterval(testTimer);updateMeter(0);
      testBtn.textContent="Проверить микрофон";
      micHelp.textContent="Проверка завершена.";
      if(!reset)return;
    }
    testBtn.disabled=resetMic.disabled=inSel.disabled=true;
    try {
      if(reset && T){
        micHelp.textContent="Сбрасываем разрешение WebView2 для Zareg…";
        await invoke("reset_microphone_permission");
        if(!current())return;
      }
      micHelp.textContent="Когда появится запрос, выбери «Разрешить».";
      await probe.startTest();
      if(!current()){ probe.stopTest();return; }
      testBtn.textContent="Остановить проверку";
      micHelp.textContent=(probe.settings.inputId!==v.inputId?"Сохранённый вход недоступен. Используется системный. ":"")+"Скажи пару слов и посмотри на шкалу.";
      testTimer=setInterval(()=>updateMeter(probe.micLevel()),60);
      await refresh();
    } catch (e) {
      probe.stopTest();
      if(!current())return;
      micHelp.textContent=e.name==="NotAllowedError"?
        (T?"Доступ закрыт. Попробуй сбросить разрешение. В Windows проверь Win + R → ms-settings:privacy-microphone.":"Доступ закрыт. Разреши микрофон в настройках этой страницы и перезагрузи её."):
        e.name==="NotFoundError"?"Подключи микрофон и выбери его снова.":"Проверка не удалась. Проверь доступ в Windows или открой помощь.";
      sfx("error");
    } finally {testBtn.disabled=resetMic.disabled=inSel.disabled=false;}
  }
  if(!T) {
    resetMic.textContent="Как разрешить доступ в браузере";
    resetMic.disabled=false;
  }
  inSel.onchange=async()=>{
    if(!current()||S.joining)return;
    const target=session||probe;
    const old=target.settings.inputId;
    inSel.disabled=true;
    try{
      await target.setInput(inSel.value);
      if(!current())return;
      v.inputId=target.settings.inputId;save();micHelp.textContent="Выбран вход · "+inSel.selectedOptions[0].textContent;
    } catch {
      inSel.value=old;
      micHelp.textContent="Переключение не удалось. Остался прежний вход. Проверь подключение и разрешения.";
    } finally {inSel.disabled=false;}
  };
  outSel.onchange=async()=>{
    outSel.disabled=true;
    try{
      const requested=outSel.value;
      const actual=await (session||probe).setOutput(requested);
      if(!current())return;
      v.outputId=actual||"default";outSel.value=v.outputId;
      micHelp.textContent=v.outputId===requested?"Выбран выход · "+outSel.selectedOptions[0].textContent:"Этот выход недоступен. Используется системный.";
      if(sfxCtx?.setSinkId)await sfxCtx.setSinkId(v.outputId==="default"?"":v.outputId).catch(()=>{});
      save();
    } finally {outSel.disabled=false;}
  };
  const meterSrc=()=>current()?(session||probe):null;
  const thr = el("div", { class: "thr", style: `left:${v.vadThreshold}%` });
  const vadRow = el("div", {}, el("label", {}, "Скажи пару слов и подвинь ползунок. Фоновый шум должен остаться слева от черты."),
    el("input", { type: "range", min: 0, max: 100, value: v.vadThreshold, style: "width:100%;accent-color:var(--accent)", oninput: (e) => {
      v.vadThreshold = Number(e.target.value); thr.style.left = v.vadThreshold + "%"; if (voice) voice.settings.vadThreshold = v.vadThreshold; save();
    } }));
  const keyBtn = el("button", { class: "kbd" }, prefs.pttLabel);
  keyBtn.onclick = () => {
    capturing = true;
    keyBtn.textContent = "Нажми клавишу…";
    const done = (code) => {
      removeEventListener("keydown", kd, true); removeEventListener("mousedown", md, true);
      capturing = false; cancelKey=null;
      if (code && code !== "Escape" && VK(code)) { prefs.pttCode = code; prefs.pttVk = VK(code); prefs.pttLabel = keyLabel(code); savePrefs(); applyPttKey(); }
      keyBtn.textContent = prefs.pttLabel; renderMe();
    };
    const kd = (e) => { e.preventDefault(); e.stopPropagation(); done(e.code); };
    const md = (e) => { if (e.button >= 1 && e.target !== keyBtn) { e.preventDefault(); done("Mouse" + (e.button + 2)); } };
    cancelKey=()=>done(null);
    setTimeout(() => { if(!capturing)return; addEventListener("keydown", kd, true); addEventListener("mousedown", md, true); }, 0);
  };
  const pttRow = el("div", { class: "row" }, el("span", { class: "muted", style: "flex-grow:1" }, demo?"Клавиша в профиле демо · без передачи звука":"Клавиша (работает и поверх игры)"), keyBtn);
  const modeBtns = ["ptt", "vad"].map((mode) => el("button", { class: `pill ${v.mode === mode ? "on" : ""}`, onclick: () => {
    v.mode = mode; save(); if (voice) { voice.setPtt(false); voice.settings.mode = mode; voice.applyGate(); renderChannels(); }
    modeBtns.forEach((b, i) => b.classList.toggle("on", ["ptt", "vad"][i] === mode));
    pttRow.classList.toggle("hidden", mode !== "ptt"); vadRow.classList.toggle("hidden", mode !== "vad");
    applyPttKey();
  } }, mode === "ptt" ? "Нажми и говори" : "По голосу"));
  pttRow.classList.toggle("hidden", v.mode !== "ptt");
  vadRow.classList.toggle("hidden", v.mode !== "vad");

  const check = (key, text) => el("label", { class: "check" }, el("input", { type: "checkbox", checked: v[key], onchange: async (e) => {
    v[key] = e.target.checked; save(); const t = meterSrc(); if (t) { t.settings[key] = v[key]; await t.reapplyProcessing().catch(() => {}); }
  } }), text);

  const quality = el("select", { onchange: (e) => { prefs.quality = e.target.value; savePrefs(); } },
    el("option",{value:"eco",selected:prefs.quality==="eco"},"Экономия (480p, 15 к/с)"),
    el("option",{value:"hd",selected:prefs.quality==="hd"},"Стандарт (720p, 30 к/с)"),
    el("option", { value: "detail", selected: prefs.quality === "detail" }, "Чёткость (1080p, 30 к/с), для текста и карт"),
    el("option", { value: "smooth", selected: prefs.quality === "smooth" }, "Плавность (1080p, 60 к/с), для игр"));
  body.append(
    el("div",{class:"deviceGrid"},el("label",{},"Микрофон",inSel),el("label",{},"Вывод звука",outSel)),
    el("div",{class:"meter"},el("div",{class:"lvl",id:"meterLvl"}),thr),
    micHelp,wrap(testBtn,resetMic),el("div",{class:"seg"},modeBtns),pttRow,vadRow,
    check("noiseSuppression","Шумоподавление"),check("echoCancellation","Убирать эхо"),check("autoGainControl","Выравнивать громкость"),
    ...networkControls().filter(Boolean),
    el("h3",{},"Камера и экран"),el("label",{},"Качество демонстрации",quality),
    wrap(btn("Игры и звонки",activitySettings),btn("Копия переписки",openLibrary)));
}

// Микрофон или наушники отключили/подключили: переподключаемся сами.
navigator.mediaDevices?.addEventListener("devicechange", async () => {
  const owner=voice;
  if (!owner || demo || S.joining) return;
  const { inputs, outputs } = await devices();
  if (voice!==owner || !inputs.length && !outputs.length) return;
  if (voice.settings.inputId !== "default" && !inputs.some((d) => d.deviceId === voice.settings.inputId)) {
    toast("Микрофон отключился. Выбираю микрофон по умолчанию.");
    await voice.setInput("default").catch(() => {});
  } else if (voice.settings.inputId === "default") {
    await voice.setInput("default").catch(() => {});
  }
  if(voice!==owner)return;
  if (voice.settings.outputId !== "default" && !outputs.some((d) => d.deviceId === voice.settings.outputId)) await voice.setOutput("default");
  else await voice.applyOutput();
});

// ---------- обновления ----------

async function checkUpdate() {
  if(demo)return;
  try {
    const u = await invoke("check_update");
    if (!u||demo) return;
    $("updateBadge").classList.remove("hidden");
    $("updateBtn").textContent = `Обновить до ${u.version}`;
    $("updateBtn").onclick = async () => {
      if (S.room && !confirm("Обновить Zareg? Для этого придётся выйти из звонка.")) return;
      $("updateBtn").textContent = "Скачиваю…";
      try { await invoke("install_update"); } catch (e) { toast("Обновление: " + e, 8000); $("updateBtn").textContent = "Попробовать ещё раз"; }
    };
  } catch {}
}

// Liquid: local state is scoped to the currently authenticated profile.
let compose=null, recording=null, captureGeneration=0, callSince=0, readTimer;
const demoFiles=new Map(), mediaCache=new Map(), seenBy=new Map();
const localKey=()=> "liquid."+(demo?"preview":S.me?.id);
const unsaved=new Map();
const local=()=>unsaved.get(localKey()) || store.get(localKey(),{});
function setLocal(k,v){
  const obj=local();obj[k]=v;
  try{store.set(localKey(),obj);unsaved.delete(localKey());}
  catch{unsaved.set(localKey(),obj);toast("Не хватает места. Последние изменения не сохранятся на устройстве.",6000);}
}
function clearLogin(){
  writes.retain(null);pausedCompositions.clear();cancelCompose();
  auth=null;
  try {
    localStorage.removeItem(storageKey("auth"));
    localStorage.removeItem(storageKey("archiveUid"));
  } catch {toast("Хранилище недоступно. Проверь сохранённый вход после перезапуска.");}
}
const opt=(k,id=S.text)=>local()[k]?.includes(id);
function flip(k,id){
 const values=new Set(local()[k]||[]);
 if(values.has(id))values.delete(id);else values.add(id);
 setLocal(k,[...values]);closeModal();renderAll();
}
const meta=m=>JSON.parse(m?.extra||"{}");
const btn=(label,fn,kind="pill")=>el("button",{type:"button",class:kind,onclick:fn},label);
const wrap=(...kids)=>el("div",{class:"wrap"},...kids);
const tile=(...kids)=>el("div",{class:"tile"},...kids);
const note=t=>el("p",{class:"muted small"},t);
function sheet(title,...kids){
 closePop();closeModal();
 openModal(el("div",{class:"card"},wrap(el("h2",{class:"grow"},title),btn("Закрыть",closeModal)),...kids));
}
const iconText=(m)=>m.text||meta(m).file||(m.image?.endsWith(".opus")?"Голосовое":"Вложение");
const quiet=(id)=>prefs.game||voice?.screen||opt("muted",id);
function desk(text,id){
 if(!demo&&prefs.notify&&!quiet(id))invoke("notify_desktop",{body:text}).catch(()=>{});
}
function networkRequired(){
 if(!online){toast("Подожди подключения");return false;}
 if(!S.liquid){toast("Для этого нужен сервер 1.0.0");return false;}
 return true;
}
$("news").onclick=()=>sheet("Что нового",...[
 [previewOnly?"1.1   ·   Тестовая версия":"1.1.0   ·   Чаты и звонки","Список чатов с поиском, панель участников звонка, повторное подключение и офлайн-справка."],
 ["Настройки","Примерь шесть новых тем в разделе «Внешний вид». Микрофон и канал связи можно проверить в одном месте."],
 ["Первый вход","Имя, аватар и звук в одном окне. Скажи пару слов, проверь наушники или настрой позже."],
 ["Компания","Кружочки, опросы, отложенные сообщения, лобби и наборы стикеров через кнопку +."],
 ["Звуки","Рингтон и сигналы остались из версии 1.0. Прослушай их или измени громкость в разделе «Звук и уведомления»."],
 ["Аватар","Перетащи фото внутри круглой рамки и проверь, как оно выглядит в чате."],
 ["Видеосвязь","Камера, рисунки поверх демонстрации, панель звуков и компактное окно разговора."],
 ["1.0.0   ·   Liquid","Шесть тем, стеклянные панели и свои обои. Примерь оформление в настройках."],
 ["Переписка","Правой кнопкой по сообщению можно ответить, отредактировать его или оставить реакцию. Кнопка ☺ открывает эмодзи и стикеры."],
 ["Голос и файлы","Нажми микрофон, запиши голосовое и проверь запись перед отправкой. В меню чата появилась галерея."],
 ["0.3.6   ·   Связь","При зависании WebSocket чаты переключаются на HTTPS. У звонков появился запасной маршрут через TURN."],
 ["0.3.5   ·   Профиль","Обновили первый вход и подсказки для приглашения друзей."],
 ["0.3.4   ·   Экран","Исправили запуск демонстрации во время разговора."]
].map(([title,t])=>el("div",{class:"news-item"},el("strong",{},title),note(t))));
const palettes={
 midnight:["Midnight","#080e1e","#142340","#0d1832ce","#7ab9ff","#14224966","#1c425963"],
 glass:["Liquid Glass","#091124","#1d233a","#151c32a6","#77efce","#8b4ceb72","#0dba9975"],
 aurora:["Aurora","#081625","#15233d","#0b1938aa","#9df4fd","#ad55f9bb","#17ceabbb"],
 light:["Light","#e4ecfa","#edf3ff","#ffffffa8","#56dcbd","#9686ed40","#53e0ca55"],
 oled:["OLED","#000000","#080808","#000000","#b9e8d8","#0000","#0000"],
 custom:["Своя","#151120","#261e35","#20152eb0","#ffcead","#c57ace61","#eb925949"]
};
for (const [id,[label]] of Object.entries(designs)) {
  const {base,solid,raised,tint,selected}=themeTokens(id);
  palettes[id]=[label,base,solid,solid,tint,raised,selected];
}
const validColor=(v,d)=>/^#[0-9a-f]{6}$/i.test(v)?v:d;
const scopeKey=()=>S.me&&S.text?localKey()+".theme."+S.text:null;
const globalTheme=()=>Object.hasOwn(palettes,prefs.palette)?prefs.palette:(prefs.light?"light":demo?"graphite":"glass");
function nameColor(value) {
  const root=document.documentElement;
  const bg=root.style.getPropertyValue("--raised");
  const color=validColor(value,"#89bff7");
  return bg && contrast(color,bg)>=4.5?color:"var(--ink)";
}
function appearance(forced=null,options=prefs){
  const root=document.documentElement;
  const chosen=forced||scopeKey()&&store.get(scopeKey(),null)||globalTheme();
  const id=Object.hasOwn(palettes,chosen)?chosen:"glass";
  const [,base,solid,glass,tint,glow,aura]=palettes[id];
  const light=["light","rose","lavender"].includes(id);
  const design=themeTokens(id);
  const colors=design || (light?
    {ink:"#14213a",dim:"#425372",raised:"#f7faff",selected:"#d3e2f5",ok:"#15614c",error:"#992635",alert:"#ffe3e6",outline:"#6f778d"}:
    {ink:"#f4f6ff",dim:"#bcc8e2",raised:id==="oled"?"#151515":solid,selected:id==="oled"?"#252525":"#2a3a57",ok:"#88e6be",error:"#ffb2b4",alert:"#492633",outline:"#8e9cbb"});
  const accent=validColor(options.tints?.[id],tint);
  const style={...colors,base:id==="custom"?validColor(options.base,base):base,solid,glass,tint:accent,glow,aura,
    onTint:foreground(accent), readable:contrast(accent,solid)>=4.5?accent:colors.ink};
  root.dataset.theme=id;
  root.classList.toggle("solidTheme",!!design);
  for(const [k,v] of Object.entries(style))root.style.setProperty("--"+k,v);
  root.style.setProperty("--opacity",Math.max(30,Math.min(100,options.opacity||72))+"%");
  root.classList.toggle("light",light);
  root.classList.toggle("lite",!!options.lite);
  root.classList.toggle("compact",!!options.compact);
  const bg=store.get("wall","");
  const wall=!options.lite && id!=="oled" && /^data:image\/(?:gif|webp);base64,[A-Za-z0-9+/=]+$/.test(bg);
  root.classList.toggle("wallpaper",!!wall);
  $("app").style.background=wall?'linear-gradient(#05092366,#05092366),url("'+bg+'") center/cover':"";
  for (const name of document.querySelectorAll(".who[data-color]")) name.style.color=nameColor(name.dataset.color);
  if(S.room)syncMini();
}
function themes(chat=false) {
  if(!chat)return openSettings("look");
  sheet("Тема этого чата",...themeControls(true));
}
function themeControls(chat) {
  const key=chat?scopeKey():null, saved=key&&store.get(key,null);
  let picked=saved&&Object.hasOwn(palettes,saved)?saved:globalTheme();
  const pending={...prefs,tints:{...prefs.tints}};
  const grid=el("div",{class:"swatches"});
  const active=el("strong",{});
  const accent=el("input",{type:"color","aria-label":"Акцент темы",oninput:()=>{
    pending.tints[picked]=accent.value;paint();
  }});
  const base=el("input",{type:"color",value:pending.base||palettes.custom[1],oninput:()=>{pending.base=base.value;paint();}});
  const bg=el("label",{},"Цвет фона",base);
  const opacity=el("label",{},"Плотность стекла",el("input",{type:"range",min:30,max:100,value:prefs.opacity||72,oninput:e=>{pending.opacity=+e.target.value;paint();}}));
  const preview=el("div",{class:"miniChat"},el("span",{},"Как слышно?"),el("span",{},"Отлично!"));
  function paint(){
    appearance(picked,pending);
    active.textContent="Предпросмотр · "+palettes[picked][0];
    bg.classList.toggle("hidden",picked!=="custom");
    opacity.classList.toggle("hidden",!!designs[picked]);
    accent.value=pending.tints[picked]||palettes[picked][4];
    for(const node of grid.children){
      const on=node.dataset.id===picked;
      node.setAttribute("aria-pressed",String(on));node.classList.toggle("chosen",on);
    }
  }
  for(const id of [...Object.keys(designs),...Object.keys(palettes).filter(x=>!designs[x])]){
    const [label,base,solid,g,tint,glow,aura]=palettes[id];
    const b=btn(label,()=>{picked=id;paint();},"swatch");
    b.dataset.id=id;b.title=label;
    b.prepend(el("span",{style:"background:linear-gradient(112deg,"+base+" 38%,"+solid+" 38% 72%,"+aura+" 72%),"+glow},
      el("i",{style:"background:"+tint})));
    grid.append(b);
  }
  function apply(){
    if (key) store.set(key,picked);
    else prefs.palette=picked;
    Object.assign(prefs,{tints:pending.tints,base:pending.base,opacity:pending.opacity});
    if(!savePrefs())return;
    if (key) closeModal();
    appearance();
    toast(!key&&scopeKey()&&store.get(scopeKey(),null)?"Для этого чата действует отдельная тема":"Тема сохранена");
  }
  const check=(title,k)=>el("label",{class:"row"},el("input",{type:"checkbox",checked:!!prefs[k],onchange:e=>{
    prefs[k]=pending[k]=e.target.checked;savePrefs();paint();
  }}),title);
  paint();
  const reset=()=>appearance();
  if(chat)closeTheme=reset;else settingsCleanup=reset;
  return [
    wrap(active,btn("Применить",apply,"primary"),btn("Отмена",()=>{closeModal();appearance();})),
    grid,preview,wrap(el("label",{class:"row"},"Акцент",accent),btn("Вернуть цвет",()=>{delete pending.tints[picked];paint();}),bg),opacity,
    key?btn("Как в приложении",()=>{store.set(key,null);closeModal();appearance();}):null,
    chat?note("Тема меняется только здесь. Акцент и плотность общие для приложения."):null,
    !chat?el("h3",{},"Сразу на этом устройстве"):null,
    !chat?wrap(check("Компактный вид","compact"),check("Без анимаций","lite")):null,
    !chat?el("label",{class:"row"},el("input",{type:"checkbox",checked:prefs.listPreview??demo,onchange:e=>{
      prefs.listPreview=e.target.checked;savePrefs();renderChannels();
    }}),"Текст последнего сообщения в списке · скрывается при показе экрана"):null,
    !chat?wrap(btn("Свои обои",()=>picker("image/*",async file=>{
      const b=await decorative(file,1440,1200000);
      if(b.size>1200000)throw Error("Выбери картинку поменьше");
      store.set("wall","data:"+b.type+";base64,"+await encode(b));paint();
    })),btn("Сбросить фон",()=>{store.set("wall","");paint();})):null,
    !demo&&!chat?toggle("Сворачивать в трей при закрытии","tray",enabled=>invoke("tray_mode",{enabled})):null,
    !demo&&!chat?toggle("Открывать при входе в Windows","startup",enabled=>invoke("startup",{enabled})):null
  ].filter(Boolean);
}
let closeTheme=null;
function toggle(label,k,action){
 const input=el("input",{type:"checkbox",checked:!!prefs[k],onchange:async()=>{
  try{await action?.(input.checked);prefs[k]=input.checked;savePrefs();appearance();}
  catch(e){input.checked=!input.checked;toast(String(e));}
 }});
 return el("label",{class:"row"},input,label);
}
const picker=(accept,fn)=>{
 const file=el("input",{type:"file",accept,onchange:()=>{if(file.files[0])Promise.resolve(fn(file.files[0])).catch(e=>toast(String(e)));}});
 file.click();
};
async function avatarPreview(file){
 return el("img",{src:"data:"+file.type+";base64,"+await encode(file),alt:"Выбранный аватар"});
}
let profilePending=null;
function submitProfile(message) {
  if (profilePending || !online) return Promise.reject(Error("Подожди подключения и повтори сохранение"));
  return new Promise((ok,no)=>{
    const done=(fn,value)=>{
      clearTimeout(timer);
      if(profilePending===pending)profilePending=null;
      fn(value);
    };
    const pending=profilePending={kind:message.t,message,resolve:()=>done(ok),reject:e=>done(no,e)};
    const timer=setTimeout(()=>pending.reject(Error("Сервер не подтвердил изменения. Проверь профиль и повтори сохранение.")),12000);
    try { if(!send(message))pending.reject(Error("Нет связи. Изменения не отправлены.")); } catch(error) { pending.reject(error); }
  });
}
function cardSnapshot({pic,banner,bio,hidden,color,frame,badge}){
  return {pic,banner,bio,hidden:!!hidden,color,frame,badge};
}
function verifyCard(){
  if(profilePending?.kind!=="card")return;
  const u=user(S.me.id),expected=profilePending.message;
  if(["pic","banner","bio","frame","badge","color"].every(k=>(u[k]||"")===(expected[k]||"")) && !!u.hidden===expected.hidden)profilePending.resolve();
}
function profileControls(initialPhoto){
  // On first sign-in, the profile acknowledgement can precede the users list.
  const u=initialPhoto ? {...user(S.me.id),name:S.me.name,handle:S.me.handle} : user(S.me.id);
  const name=el("input",{id:"editName",value:u.name,maxlength:24,autocomplete:"off"});
  const handle=el("input",{id:"editHandle",value:u.handle||"",maxlength:20,spellcheck:"false",autocomplete:"off"});
  const initialStatus=prefs.status||"";
  const status=el("input",{id:"editStatus",value:initialStatus,maxlength:60,placeholder:"Например, «Освобожусь после девяти»"});
  const bio=el("textarea",{id:"editBio",rows:2,placeholder:"Расскажи о себе",maxlength:160},u.bio||"");
  const color=el("input",{type:"color",id:"editColor",value:validColor(u.color,"#77efce")});
  const hidden=el("input",{type:"checkbox",id:"editHidden",checked:!!u.hidden});
  const frame=el("select",{},...Object.entries({"":"Без рамки",glow:"Свечение",orbit:"Орбита",ice:"Лёд"}).map(([value,label])=>el("option",{value,selected:value===u.frame},label)));
  const badge=el("select",{},...["","🎧","🎮","✨","🌙","🔥","🐾"].map(value=>el("option",{value,selected:value===u.badge},value||"Без значка")));
  let pic=initialPhoto?.file||null,banner=null,preview=initialPhoto?.preview||null;
  const stage=el("div",{class:"profileStage"});
  const cover=el("div",{class:"profileCover"},u.banner?photoView(u.banner,"cover"):null);
  const identity=el("div",{class:"identity"});
  stage.append(cover,identity);
  function paint(){
    stage.style.setProperty("--profile",color.value);
    const face=avatar({...u,name:name.value,color:color.value,badge:badge.value,frame:frame.value});
    if(preview)face.replaceChildren(preview,...face.querySelectorAll(".mark"));
    identity.replaceChildren(face,el("div",{class:"bioPreview"},
      el("strong",{},name.value||"Твоё имя"),el("span",{},"@"+handle.value.replace(/^@/,"")),
      el("p",{},status.value||"Без статуса"),bio.value?el("div",{},bio.value):null));
  }
  for(const field of [name,handle,status,bio,color,frame,badge])field.oninput=paint;
  paint();
  const change=btn("Изменить аватар",()=>picker("image/*",async file=>{
    const cropped=await cropAvatar(file);
    if(!cropped || !stage.isConnected)return;
    preview=await avatarPreview(cropped);pic=cropped;paint();
  }));
  const changeBanner=btn("Выбрать баннер",()=>picker("image/*",async file=>{
    const selected=await decorative(file,800,524288);
    if(!stage.isConnected)return;
    banner=selected;cover.replaceChildren(await avatarPreview(banner));
  }));
  const error=el("div",{class:"error",role:"alert"});
  const controls=[name,handle,status,bio,color,hidden,frame,badge,change,changeBanner];
  const save=btn("Сохранить профиль",async()=>{
    if(!networkRequired()||save.disabled||profilePending)return;
    const label=name.value.trim().replace(/\s+/g," "),nick=handle.value.trim().replace(/^@/,"").toLowerCase();
    if(label.length<2||!/^[a-z0-9_.]{3,20}$/.test(nick)){
      error.textContent="Имя — от двух символов. Ник — 3–20 латинских букв, цифр, точек или знаков _.";
      return;
    }
    error.textContent="";
    for(const c of [save,...controls])c.disabled=true;
    const account=auth, current=()=>stage.isConnected && account===auth && u.id===S.me?.id && online;
    try{
      const checkCurrent=()=>{
        if((prefs.status||"")!==initialStatus && status.value.trim()!==initialStatus)
          throw Error("Статус уже изменился в другом окне. Открой профиль заново.");
        const latest=user(u.id);
        if(["frame","badge","pic","banner","bio","color","hidden"].some(k=>(u[k]||"")!==(latest[k]||"")))
          throw Error("Профиль изменён в другом окне. Открой его заново, чтобы сохранить актуальные настройки видимости.");
      };
      checkCurrent();
      const changedName=label!==u.name||nick!==u.handle;
      const latest=user(u.id);
      if(changedName && (latest.name!==u.name||latest.handle!==u.handle))throw Error("Имя уже изменилось. Открой профиль заново.");
      const card={t:"card",pic:u.pic,banner:u.banner,frame:frame.value,badge:badge.value,bio:bio.value,color:color.value,hidden:hidden.checked};
      const hasCardChanges=!!pic||!!banner||["frame","badge","bio"].some(k=>(u[k]||"")!==card[k])||
        u.color?.toLowerCase()!==card.color.toLowerCase()||!!u.hidden!==card.hidden;
      if(hasCardChanges&&!demo&&!S.cardGuard){
        const result=card.hidden?"скрыт вне звонка":"виден друзьям";
        if(!confirm("Сервер не проверяет изменения из других окон. После сохранения статус «В сети» будет "+result+". Сохранить с такой видимостью?"))return;
      }
      if(pic)card.pic=await uploadAsset(pic);
      if(!current())return;
      if(banner)card.banner=await uploadAsset(banner);
      if(!current())return;
      if(changedName)await submitProfile({t:"profile",name:label,handle:nick});
      if(!current())return;
      if(!demo)card.expected=cardSnapshot(u);
      if(hasCardChanges){checkCurrent();await submitProfile(card);}
      if(!current())return;
      const changedStatus=status.value.trim()!==initialStatus;
      if(changedStatus){
        const next=status.value.trim();
        if(!demo&&!await updateGame(true,next))
          throw Error("Связь прервалась. Проверь статус после подключения и повтори сохранение.");
        if(account!==auth)return;
        prefs.status=next;
      }
      if(demo)await rememberDemoProfile();
      if(!savePrefs()||!stage.isConnected||auth!==account)return;
      renderAll();closeModal();
      toast(demo?"Изменения сохранены в демо":changedStatus&&!S.statusReceipt?
        "Статус отправлен. Сервер не поддерживает подтверждение.":"Профиль сохранён");
    }catch(e){error.textContent=e.message||String(e);sfx("error");}
    finally{for(const c of [save,...controls])c.disabled=false;}
  },"primary");
  save.id="saveProfile";
  const exit=btn(demo?"К началу демо":"Выйти из аккаунта",()=>{
    if(demo)return location.reload();
    if(!confirm("Выйти из Zareg на этом компьютере? Для входа понадобится ключ."))return;
    if(voice)leaveRoom(true);
    clearLogin();wipeArchive().finally(()=>location.reload());
  },"pill danger");
  return [
    stage,
    initialPhoto?note("Фото пока видно только тебе. Проверь видимость и нажми «Сохранить профиль», чтобы добавить аватар."):null,
    note(demo?"Это локальный пример. Данные не отправляются.":"Карточку видят друзья, участники общих групп и обе стороны заявки в друзья. Статус видят друзья. Скрытие присутствия не скрывает сам профиль."),
    wrap(change,changeBanner,el("label",{class:"row"},"Акцент",color)),
    el("div",{class:"deviceGrid"},el("label",{},"Имя",name),el("label",{},"Ник",handle)),
    el("label",{},"Статус для друзей",status),el("label",{},"О себе",bio),
    el("div",{class:"deviceGrid"},el("label",{},"Рамка",frame),el("label",{},"Значок",badge)),
    el("label",{class:"row"},hidden,"Скрывать присутствие вне звонка"),
    error,el("div",{class:"saveLine"},save,btn("Отмена",closeModal)),
    wrap(btn("Игровой статус",activitySettings),btn("Очистить кеш вложений",()=>{clearMedia();toast("Кеш очищен");}),exit),
    S.me.owner?note("Для приглашения отправь другу отдельный ключ. Свой ключ оставь себе."):null
  ];
}
function chatMenu(){
 const id=S.text,g=group(id),items=S.msgs.get(id)||[];
 const action=(key,label)=>btn((opt(key)?"✓ ":"")+label,()=>flip(key,id));
 const controls=[wrap(btn("Закреплённые",pins),btn("Тема чата",()=>themes(true)),btn("Отложенные",planner)),note("Сообщения: **жирный**, _курсив_, ||спойлер|| и @ник. Одна галочка — принято сервером, две — прочитал хотя бы один участник."),wrap(action("pins","Закрепить"),action("archive","В архив"),action("muted","Без звука")),
 btn("Галерея",()=>sheet("Вложения в загруженной истории",...items.filter(m=>m.image).map(m=>tile(mediaNode(m),fmtDay(m.ts))),note("Более ранние файлы появятся после загрузки истории.")))];
 if(g&&g.owner===S.me.id){
  const manage=obj=>{if(networkRequired()){send({t:"manage",channel:id,...obj});closeModal();}};
  const groupPic=btn("Аватар группы",()=>picker("image/*",async file=>{
    const pic=await cropAvatar(file);
    if(!pic||!groupPic.isConnected||!networkRequired())return;
    groupPic.disabled=true;
    try{
      const path=await uploadAsset(pic);
      if(groupPic.isConnected&&S.text===id)manage({pic:path});
    }finally{groupPic.disabled=false;}
  }));
  controls.push(groupPic,
    ...g.members.filter(k=>k!==S.me.id).map(k=>tile(user(k).name,btn("Убрать",()=>{if(confirm("Убрать участника из группы?"))manage({remove:k});}))),
    ...friends().filter(u=>!g.members.includes(u.id)).map(u=>tile(u.name,btn("Добавить",()=>manage({add:u.id})))));
 }else if(!g){const u=user(dmOther(id));controls.unshift(u.banner?photoView(u.banner,"cover"):null,wrap(avatar(u),"@"+u.handle),note(u.bio||""));}
 sheet(titleOf(id),...controls);
}
$("roomMenu").onclick=chatMenu;
const conversations=()=>[...friends().map(u=>dmWith(u.id)),...S.channels.map(g=>g.id)];
$("archive").onclick=()=>sheet("Архив",...conversations().filter(id=>opt("archive",id)).map(id=>tile(btn(titleOf(id),()=>{closeModal();openText(id);}),btn("Вернуть",()=>flip("archive",id)))),note("Отметь чат в меню •••, чтобы убрать его из основного списка."));
$("saved").onclick=()=>sheet("Избранное",...(local().saved||[]).filter(m=>permitted(m.channel)).map(m=>tile(btn(titleOf(m.channel),()=>{closeModal();openText(m.channel);}),iconText(m),btn("✕",()=>favorite(m)))),note("Сохранённые копии текста доступны на этом компьютере."));
function favorite(m){
 const list=local().saved||[];
 setLocal("saved",list.some(x=>x.id===m.id)?list.filter(x=>x.id!==m.id):[{channel:m.channel,id:m.id,text:iconText(m)},...list].slice(0,100));closeModal();
}
function logCall(id,kind){
 setLocal("calls",[{id,kind,ts:Date.now()},...(local().calls||[])].slice(0,60));
}
$("recentCalls").onclick=()=>sheet("Недавние звонки",...(local().calls||[]).filter(x=>permitted(x.id)).map(x=>tile(btn(titleOf(x.id),()=>{closeModal();openText(x.id);}),x.kind,fmtDay(x.ts),fmtTime(x.ts))),note("История на этом устройстве"));
$("pip").onclick=async()=>{try{await $("stageVideo").requestPictureInPicture();}catch{toast("Окно поверх других приложений недоступно");}};
addEventListener("keydown",e=>{if(S.room&&e.ctrlKey&&e.shiftKey&&["KeyM","KeyD"].includes(e.code)&&!e.repeat)$(e.code==="KeyM"?"micBtn":"deafBtn").click();});

const emojis=["❤️","😂","👍","🔥","😮","😢","👏","💯","😊","😭","🥹","🤣","🥰","🤝","🤔","🙃","🫠","😏","😎","🤯","😡","🤡","💀","🙌","👀","🫶","🤍","👋","😴","🫡","🎉","🎮","☕","🌙","🚀","🍕","⚡","🎧","💎","✨"];
function insert(t){
 const i=$("msgInput");closeModal();i.setRangeText(t,i.selectionStart,i.selectionEnd,"end");i.focus();draft();
}
function mood(){
 const packs=store.get(localKey()+".packs",[]);
 const pack=local().pack||"Мои";
 const saved=packs.filter(x=>x.pack===pack);
 const write=items=>{store.set(localKey()+".packs",items.slice(0,12));mood();};
 const name=el("input",{maxlength:24,placeholder:"Название нового набора"});
 sheet("Эмодзи и стикеры",wrap(...[...new Set([...(local().recent||[]),...emojis])].map(e=>btn(e,()=>{
  setLocal("recent",[e,...(local().recent||[]).filter(x=>x!==e)].slice(0,8));insert(e);
 },"emoji"))),el("h2",{},"Стикеры"),wrap(...["🐈‍⬛","🦊","🐸","🦝","🐼","🦥"].map(e=>btn(e,()=>{post({text:e,sticker:true});closeModal();},"emoji"))),
 wrap(...[...new Set(["Мои",pack,...packs.map(x=>x.pack)])].map(k=>btn((pack===k?"✓ ":"")+k,()=>{setLocal("pack",k);mood();}))),
 wrap(...saved.map(s=>wrap(btn(el("img",{src:s.src,width:64,height:64}),async()=>{closeModal();await sendFile(dataBlob(s.src),true);}),btn("×",()=>write(packs.filter(x=>x!==s)))))),
 wrap(name,btn("Создать набор",()=>{if(name.value.trim()){setLocal("pack",name.value.trim());mood();}})),
 btn("Создать из картинки или GIF",()=>picker("image/*",async file=>{
  const b=file.type==="image/gif"||file.type==="image/webp"?file:await shrink(file,320,true);
  if(b.size>150000)throw Error("Для стикера нужно до 150 КБ");
  write([{pack,src:"data:"+b.type+";base64,"+await encode(b)},...packs]);
 })),note("До 12 своих стикеров на этом устройстве. Для анимации выбери GIF или WebP."));
}
$("smile").onclick=mood;
function rich(text){
 const f=document.createDocumentFragment();
 for(const x of text.split(/(\*\*[^*]+\*\*|\|\|[^|]+\|\||_[^_\n]+_|@[\w.]{3,20})/g)){
  if(x.startsWith("||")&&x.endsWith("||")&&x.length>4)f.append(el("span",{class:"spoiler",onclick:e=>e.target.classList.toggle("open")},x.slice(2,-2)));
  else if(x.startsWith("**")&&x.endsWith("**"))f.append(el("strong",{},x.slice(2,-2)));
  else if(/^_.+_$/.test(x))f.append(el("em",{},x.slice(1,-1)));
  else if(x.startsWith("@"))f.append(el("strong",{},x));
  else f.append(linkify(x));
 }
 return f;
}
// Pending edits/reply targets live only in this window. A separate plain
// draft may exist under an edit. Do not copy edits into persistent drafts.
const pausedCompositions=new Map();
function pruneCompositions(){
 for(const [channel,item] of pausedCompositions){
   if(item.uid!==S.me?.id||!permitted(channel))pausedCompositions.delete(channel);
 }
}
function pauseComposition(){
 if(compose && S.text && S.me)pausedCompositions.set(S.text,{
   uid:S.me.id,context:compose,text:$("msgInput").value
 });
 draft();
 cancelCompose();
}
function draft(){
 if(!S.text||!S.me||compose?.kind==="edit")return;
 const drafts=local().drafts||{};drafts[S.text]=$("msgInput").value;setLocal("drafts",drafts);
}
function cancelCompose(){
 if(compose?.kind==="edit")$("msgInput").value=local().drafts?.[S.text]||"";
 compose=null;$("composeHint").classList.add("hidden");
}
function prep(kind,m){
 if(recording)return toast("Закончи запись");
 if(compose?.kind==="edit" && $("msgInput").value!==compose.m.text){
   if(compose.m.id===m.id&&kind==="edit")return $("msgInput").focus();
   if(!confirm("Заменить текущую правку? Введённый текст пропадёт."))return;
 }
 closeModal();cancelCompose();compose={kind,m};
 if(kind==="edit")$("msgInput").value=m.text;
 $("composeHint").replaceChildren(el("span",{class:"clip grow"},(kind==="edit"?"Правка · ":"Ответ · ")+iconText(m)),btn("✕",cancelCompose));
 $("composeHint").classList.remove("hidden");$("msgInput").focus();
}
function renderDelivery(){
 const items=writes.review();
 $("deliveryCount").textContent=items.length?"Нет подтверждения · "+items.length:"";
 $("deliveryNotice").classList.toggle("hidden",!items.length);
 const old=$("deliveryReview");
 if(!old)return;
 if(!items.length){closeModal();return;}
 old.replaceChildren(...reviewItems(items));
}
function restoreWrite(item){
 if(recording)return toast("Закончи запись");
 if(!writes.entries.has(item.ref)||item.uid!==S.me?.id||!permitted(item.channel))return;
 const chat=item.channel, edit=!!item.editId;
 const current=chat===S.text?$("msgInput").value:local().drafts?.[chat];
 if((chat===S.text?compose:pausedCompositions.has(chat)) || (!edit && current && current!==item.text))
   return toast("В поле уже есть черновик или правка. Заверши его до возврата текста.",6000);
 closeModal();openText(chat);
 if(item.context)prep(item.context.kind,item.context.m);
 $("msgInput").value=item.text;
 draft();$("msgInput").focus();
 writes.finish(item.ref);
}
function reviewItems(items){
 return items.map(item=>{
   const name=item.editId?"Правка":item.image?"Вложение":item.context?"Ответ":"Сообщение";
   return tile(el("strong",{},(titleOf(item.channel)||"Чат")+" · "+name+" · "+new Date(item.sentAt).toLocaleTimeString("ru-RU")),
     item.text?el("div",{class:"reviewText"},item.text):null,
     item.image?note((item.file?item.file+" · ":"")+"Вложение нужно выбрать заново."):null,
     item.complex?note("Восстановится только текст. Опрос или встречу нужно создать заново."):null,
     wrap(btn("Сверить с чатом",()=>checkHistory(item)),
       item.text?btn("Вернуть в поле",()=>restoreWrite(item)):null,
       btn("Убрать из списка",()=>writes.finish(item.ref))));
 });
}
$("retryHistory").onclick=()=>{
  if(!online || S.historyReceipt || !histories.get(S.text)?.timedOut)return;
  if((S.room || S.joining || recording || circleStop) &&
     !confirm("Переподключение прервёт звонок или запись. Продолжить?"))return;
  reconnectNow();
};
$("reviewDelivery").onclick=()=>{
 if(!writes.review().length)return;
 sheet("Проверить отправку",
   note("Сервер мог получить сообщение. Сверься с чатом перед повторной отправкой. Эти копии хранятся до закрытия приложения или выхода из аккаунта."),
   el("div",{id:"deliveryReview"},...reviewItems(writes.review())));
};
function post(payload,context=compose,consume=true){
 if(recording)return toast("Закончи запись");
 if(!online||!permitted(S.text))return toast("Чат пока недоступен");
 if(context&&!networkRequired())return;
 const edit=context?.kind==="edit";
 if(edit&&(payload.image||payload.sticker))return toast("Закончи правку сообщения");
 const request=edit?{t:"change",action:"edit",id:context.m.id,text:payload.text}:
    {t:"send",channel:S.text,reply:context?.m.id,...payload};
 const ref=crypto.randomUUID();
 if(!demo){
   if(writes.entries.size>=100)return toast("Есть неподтверждённые сообщения. Проверь отправку и повтори.");
   if(S.writeReceipt)request.ref=ref;
   writes.begin(ref,{uid:S.me.id,channel:S.text,text:payload.text||"",image:payload.image,
     sentAt:Date.now(),file:payload.file,complex:!!(payload.options||payload.lobby),
     context,editId:edit?context.m.id:null,receipts:S.writeReceipt});
 }
 if(!send(request)){
   writes.finish(ref);
   return toast(edit?"Связь прервалась. Правка не отправлена.":"Сообщение не отправлено. Текст остался в поле ввода.");
 }
 if(!consume||compose!==context)return true;
 cancelCompose();
 // Preserve a draft under an edit, or text typed while an attachment uploaded.
 if(!edit&&$("msgInput").value===payload.text){$("msgInput").value="";draft();}
 return true;
}
function closeActions(){
 const pop=$("actionPop");
 if(!pop)return;
 pop.remove();
 document.querySelector(".msg.actionTarget")?.classList.remove("actionTarget");
}
addEventListener("pointerdown",e=>{if(!e.target.closest?.("#actionPop"))closeActions();},true);
addEventListener("focusin",e=>{if(!e.target.closest?.("#actionPop"))closeActions();});
addEventListener("resize",()=>{
 const pop=$("actionPop");
 if(pop)positionActions(pop,document.querySelector(".msg.actionTarget")||$("pinned"));
});
addEventListener("blur",closeActions);
// An async scroll event may arrive after opening the context menu, even
// when the visible row has stayed in place. Only dismiss on deliberate
// scrolling or after its target leaves the conversation viewport.
$("messages").addEventListener("wheel",closeActions,{passive:true});
$("messages").addEventListener("touchmove",closeActions,{passive:true});
$("messages").addEventListener("scroll",()=>{
  const pop=$("actionPop");
  if(!pop)return;
  const row=document.querySelector(".msg.actionTarget");
  if(!row)return;
  const bounds=row.getBoundingClientRect(),box=$("messages").getBoundingClientRect();
  if(bounds.bottom<box.top||bounds.top>box.bottom)closeActions();
});
function actions(m,event){
 const target=event.currentTarget, row=target.closest(".msg");
 const bounds=(row||target).getBoundingClientRect();
 const keyboard=event.clientX===0&&event.clientY===0;
 const x=keyboard?bounds.left+bounds.width/2:event.clientX;
 const y=keyboard?bounds.top+bounds.height/2:event.clientY;
 closePop();closeModal();
 row?.classList.add("actionTarget");
 const mine=m.user_id===S.me.id,ex=meta(m);
 const change=(action,value)=>{if(networkRequired())send({t:"change",id:m.id,action,value});closeModal();};
 const reactions=el("div",{class:"quickReactions"},...emojis.slice(0,8).map(e=>btn(e,()=>change("react",e),"emoji")));
 const commands=el("div",{class:"messageCommands"},
 btn("Ответить",()=>prep("reply",m)),mine&&m.text?btn("Изменить",()=>prep("edit",m)):null,
 btn(ex.pin?"Открепить":"Закрепить",()=>change("pin")),btn("★ Избранное",()=>favorite(m)),
 btn("Переслать",()=>sheet("Кому переслать?",...conversations().map(id=>btn(titleOf(id),async()=>{
   closeModal();if(!networkRequired())return;
   try{const copy=m.image?await uploadAsset((await getMedia(m.image)).blob):null;
   if(online&&permitted(id))send({t:"send",channel:id,text:m.text,image:copy,file:ex.file,sticker:ex.sticker,forward:true});}
   catch(e){toast(String(e));}
 })))),
 ex.sticker&&m.image?btn("В мой набор",async()=>{
   try{const {blob}=await getMedia(m.image);if(!blob.type.startsWith("image/")||blob.size>150000)throw Error("Этот файл не подходит");
   const key=localKey()+".packs";store.set(key,[{pack:local().pack||"Мои",src:"data:"+blob.type+";base64,"+await encode(blob)},...store.get(key,[])].slice(0,12));mood();
   }catch(e){toast(String(e));}
 }):null,
 btn("Скрыть у меня",()=>flip("hidden",m.id)),
 mine?btn("Удалить у всех",()=>{if(confirm("Удалить сообщение у всех?"))send({t:"delete_msg",id:m.id});closeModal();},"pill danger"):null);
 const pop=el("div",{id:"actionPop","data-message":m.id,role:"group","aria-label":"Действия с сообщением"},reactions,commands);
 pop.addEventListener("click",e=>{if(e.target.closest("button"))closeActions();},true);
 pop.addEventListener("contextmenu",e=>e.preventDefault());
 $("app").append(pop);
 positionActions(pop,row||target,bounds,x,y);
 if(keyboard)commands.firstElementChild.focus({preventScroll:true});
}
function positionActions(pop,target,bounds=target.getBoundingClientRect(),x=bounds.left+bounds.width/2,y=bounds.top+bounds.height/2){
 const w=pop.offsetWidth,h=pop.offsetHeight,edge=6;
 const clamp=(n,max)=>Math.max(edge,Math.min(n,max-edge));
 const top=Math.max(bounds.top,y-44),bottom=Math.min(bounds.bottom,y+44);
 const above=bottom+h+edge*2>innerHeight && top>innerHeight-bottom;
 pop.classList.toggle("above",above);
 pop.style.left=clamp(x-w/2,innerWidth-w)+"px";
 pop.style.top=clamp(above?top-h-edge:bottom+edge,innerHeight-h)+"px";
}
function messageParts(m){
 const ex=meta(m),parent=ex.reply&&S.msgs.get(m.channel)?.find(x=>x.id===ex.reply);
 const counts={};for(const e of Object.values(ex.reactions||{}))counts[e]=(counts[e]||0)+1;
 const read=[...(seenBy.get(m.channel)||new Map())].some(([uid,id])=>uid!==S.me.id&&id>=m.id);
 const stamp=el("span",{class:"stamp"},ex.pin?"📌 ":"",ex.edited?"изменено · ":"",fmtTime(m.ts),m.user_id===S.me.id?(read?"  ✓✓":"  ✓"):"");
 const text=m.text?el("div",{class:ex.sticker?"emojiOnly":"text"},rich(m.text)):null;
 const link=m.text?linkCard(m.text):null, interactive=interaction(m,ex);
 const inline=text&&!m.image&&!ex.sticker&&!link&&!interactive;
 if(inline)text.append(stamp);
 return [ex.forward?el("small",{},"Переслано"):null,ex.reply?el("span",{class:"quote"},parent?user(parent.user_id).name+" · "+iconText(parent):"Ответ на сообщение"):null,
 text,link,interactive,m.image?mediaNode(m):null,
 ...Object.entries(counts).map(([e,n])=>btn(e+" "+n,()=>send({t:"change",id:m.id,action:"react",value:e}),"pill react")),
 inline?null:stamp];
}
function markRead(){
 clearTimeout(readTimer);
 readTimer=setTimeout(()=>{
 const box=$("messages"),m=S.msgs.get(S.text)?.at(-1);
 if(!document.hasFocus()||!m||!online||!S.liquid||box.scrollHeight-box.scrollTop-box.clientHeight>70)return;
 if((seenBy.get(S.text)?.get(S.me.id)||0)<m.id)send({t:"seen",channel:S.text,id:m.id});
 },600);
}
$("messages").addEventListener("scroll",markRead);addEventListener("focus",markRead);
function receipts(channel,items){
 const map=seenBy.get(channel)||new Map();
 for(const x of items)map.set(x.uid,Math.max(map.get(x.uid)||0,x.seen??x.id));
 seenBy.set(channel,map);
}

const types={png:"image/png",jpg:"image/jpeg",gif:"image/gif",webp:"image/webp",opus:"audio/webm",mp4:"video/mp4",webm:"video/webm",bin:"application/octet-stream"};
function encode(blob){return new Promise((ok,no)=>{const reader=new FileReader();reader.onload=()=>ok(reader.result.split(",")[1]);reader.onerror=no;reader.readAsDataURL(blob);});}
function unpack(s,type){return new Blob([Uint8Array.from(atob(s),x=>x.charCodeAt(0))],{type});}
function dataBlob(s){return unpack(s.split(",")[1],s.slice(5,s.indexOf(";")));}
async function decorative(file,max,limit){
 // Keep small animated files intact. Reject oversized GIFs instead of silently flattening them.
 if(file.type==="image/gif"&&file.size>limit)throw Error("Для анимации выбери GIF до "+Math.floor(limit/1024)+" КБ");
 if(["image/gif","image/webp"].includes(file.type)&&file.size<=limit){
   const image=await createImageBitmap(file);
   const area=image.width*image.height;image.close();
   if(area>4096000)throw Error("Уменьши разрешение изображения");
   return file;
 }
 const compressed=await shrink(file,max,true);
 if(compressed.size>limit)throw Error("Выбери картинку поменьше");
 return compressed;
}
async function shrink(file,max,force=false){
 if(file.size>25*1024*1024)throw Error("До 25 МБ");
 if(!force&&(!["image/jpeg","image/png"].includes(file.type)||file.size<360000))return file;
 const bmp=await createImageBitmap(file),ratio=Math.min(1,max/Math.max(bmp.width,bmp.height));
 const c=document.createElement("canvas");c.width=Math.max(1,bmp.width*ratio);c.height=Math.max(1,bmp.height*ratio);
 c.getContext("2d").drawImage(bmp,0,0,c.width,c.height);bmp.close();
 return new Promise((ok,no)=>c.toBlob(b=>b?ok(b):no(Error("Не удалось сжать")), "image/webp",.84));
}
async function uploadAsset(b){
 if(!b.size||b.size>25*1024*1024)throw Error("Выбери файл до 25 МБ");
 const type=Object.values(types).includes(b.type)?b.type:types.bin;
 if(demo){const path="/media/"+crypto.randomUUID().replaceAll("-","").slice(0,24)+"."+Object.keys(types).find(k=>types[k]===type);demoFiles.set(path,b);return path;}
 const r=await fetch(auth.server+"/api/upload",{method:"POST",redirect:"error",headers:{authorization:"Bearer "+auth.key,"content-type":type},body:b,signal:AbortSignal.timeout(90000)});
 const data=await r.json();if(!r.ok||!data.url)throw Error(data.error||"Не удалось отправить");
 return data.url;
}
async function sendFile(file,sticker=false,target=S.text,circle=false,
  caption={text:$("msgInput").value,context:compose}){
 if(recording)return toast("Закончи запись");
 if(!file||!permitted(target)||target!==S.text||!online)return;
 if(!S.liquid&&(!file.type.startsWith("image/")||file.size>8*1024*1024))return toast("Нужен сервер 1.0.0");
 if(caption?.context?.kind==="edit")return toast("Закончи правку сообщения");
 const text=caption?.text||"",account=auth;
 toast("Загружаю…",15000);
 try{
 const image=await uploadAsset(await shrink(file,1920));
 if(account!==auth||S.text!==target||!online)throw Error("Чат сменился или пропала связь");
 const sent=post({image,text,sticker,circle,file:file.name||""},caption?.context||null,!!caption);
 if(sent)$("toast").classList.add("hidden");
 return sent;
 }catch(e){toast(String(e),6000);}
}
async function sendFiles(files){
 const id=S.text,account=auth,caption={text:$("msgInput").value,context:compose};
 // Snapshot once. The next message typed during a long upload is never a
 // caption, and changing reply target must not redirect an in-flight batch.
 for(const [i,f] of [...files].slice(0,10).entries()){
   if(account!==auth||id!==S.text||!await sendFile(f,false,id,false,i===0?caption:null))break;
 }
}
function clearMedia(){
 for(const p of mediaCache.values())p.then(m=>URL.revokeObjectURL(m.url)).catch(()=>{});
 mediaCache.clear();
}
function getMedia(path){
 if(!/^\/media\/[A-Za-z0-9]{24}\.(png|jpg|gif|webp|opus|mp4|webm|bin)$/.test(path))return Promise.reject(Error("Файл недоступен"));
 if(!mediaCache.has(path)){
 const account=auth,ext=path.split(".").pop();
 const task=(async()=>{
 const blob=demo?demoFiles.get(path):unpack(await invoke("media_bytes",{token:account.key,path,small:prefs.lowData||ws instanceof Relay}),types[ext]);
 if(auth!==account||!blob)throw Error("Файл недоступен");
 return {url:URL.createObjectURL(blob),blob,ext};
 })();
 mediaCache.set(path,task);task.catch(()=>mediaCache.delete(path));
 if(mediaCache.size>32){
 const oldest=mediaCache.keys().next().value;
 mediaCache.get(oldest).then(m=>URL.revokeObjectURL(m.url)).catch(()=>{});mediaCache.delete(oldest);
 }
 }
 return mediaCache.get(path);
}
function lazy(node,path,ready){
 const obs=new IntersectionObserver(items=>{
 if(!node.isConnected){obs.disconnect();return;}
 if(!items.some(x=>x.isIntersecting))return;
 obs.disconnect();getMedia(path).then(m=>{if(node.isConnected)ready(m);}).catch(()=>{node.title="Не удалось загрузить";node.alt="Нет связи";});
 });obs.observe(node);return node;
}
function photoView(path,cls){
 const img=el("img",{class:cls,alt:"",onclick:e=>{e.stopPropagation();if(img.src)lightbox(img.src);}});
 return lazy(img,path,m=>{img.src=m.url;});
}
function mediaNode(m){
 const path=m.image,ex=meta(m);
 if(/\.(webp|jpg|png|gif)$/.test(path))return photoView(path,ex.sticker?"sticker":"clipMedia");
 const audio=path.endsWith(".opus"),video=/\.(mp4|webm)$/.test(path);
 const download=demo?note("Локальный файл демо"):btn("Сохранить",async()=>{try{const {blob,ext}=await getMedia(path);toast(await invoke("save_media",{data:await encode(blob),ext}));}catch(e){toast(String(e));}});
 if(ex.file==="Стикеры.zpack")return btn("Добавить набор стикеров",()=>importPack(path));
 if(!audio&&!video)return wrap(el("span",{},ex.file||"Документ .bin"),download);
 const holder=el("div",{}),load=async()=>{
 try{
 const {url,blob}=await getMedia(path);
 const player=el(audio?"audio":"video",{src:url,controls:true,class:ex.circle?"clipMedia circleVideo":"clipMedia",preload:"metadata"});
 if(player.setSinkId&&prefs.voice.outputId&&prefs.voice.outputId!=="default")player.setSinkId(prefs.voice.outputId).catch(()=>{});
 holder.replaceChildren(player,wrap(download));player.play().catch(()=>{});
 if(audio){
 const speed=btn("1×",()=>{player.playbackRate=player.playbackRate===2?1:player.playbackRate+.5;speed.textContent=player.playbackRate+"×";});
 holder.lastChild.append(speed);
 const canvas=el("canvas",{class:"wave",width:420,height:72});holder.prepend(canvas);
 const ctx=new AudioContext();
 try{const buffer=await ctx.decodeAudioData(await blob.arrayBuffer());const d=buffer.getChannelData(0),g=canvas.getContext("2d");g.fillStyle="#51b6aa";
 for(let i=0;i<60;i++){let peak=0;for(let j=Math.floor(d.length*i/60);j<d.length*(i+1)/60;j+=10)peak=Math.max(peak,Math.abs(d[j]));let h=3+Math.min(66,peak*115);g.fillRect(i*7,36-h/2,4,h);}
 canvas.onclick=e=>{player.currentTime=e.offsetX/canvas.clientWidth*buffer.duration;};}finally{await ctx.close();}
 }
 }catch(e){toast("Не удалось открыть запись");}
 };
 holder.append(btn(audio?"▶ Голосовое сообщение":ex.circle?"◉ Видеокружок":"▶ "+(ex.file||"Видео"),load));return holder;
}
function discardRec(){
 ++captureGeneration;
 if(!recording)return;
 recording.cancelled=true;
 if(recording.rec.state==="recording")recording.rec.stop();
 recording.stream.getTracks().forEach(t=>t.stop());
 clearInterval(recording.timer);recording=null;$("record").classList.remove("recording");cancelCompose();
}
$("record").onclick=async()=>{
 if(recording){recording.rec.stop();return;}
 if(!networkRequired())return;
 if(!permitted(S.text)||S.room||S.joining||compose?.kind==="edit")return toast("Запись доступна в чате вне звонка");
 const channel=S.text, account=auth, generation=++captureGeneration;
 let stream;
 try{
 stream=await navigator.mediaDevices.getUserMedia({audio:microphoneChoice()});
 if(channel!==S.text||recording||S.room||S.joining||!online||account!==auth||generation!==captureGeneration){stream.getTracks().forEach(t=>t.stop());return;}
 const rec=new MediaRecorder(stream,{mimeType:"audio/webm;codecs=opus",audioBitsPerSecond:32000});
 const chunks=[],state=recording={stream,rec};let sec=0;
 rec.ondataavailable=e=>chunks.push(e.data);
 rec.onstop=()=>{
 stream.getTracks().forEach(t=>t.stop());clearInterval(state.timer);
 if(state.cancelled)return;
 recording=null;$("record").classList.remove("recording");cancelCompose();
 if(channel!==S.text)return;
 const b=new Blob(chunks,{type:"audio/webm"});
 const url=URL.createObjectURL(b);
 sheet("Прослушать",el("audio",{src:url,controls:true}),wrap(btn("Удалить",closeModal),btn("Отправить",()=>{closeModal();sendFile(b,false,channel);},"primary")));
 previewUrl=url;
 };
 const counter=el("span",{},"Запись · 0 с");
 $("composeHint").replaceChildren(counter,btn("Стоп",()=>rec.stop()),btn("Отмена",discardRec));$("composeHint").classList.remove("hidden");
 $("record").classList.add("recording");rec.start();
 state.timer=setInterval(()=>{counter.textContent="Запись · "+(++sec)+" с";if(sec>=180)rec.stop();},1000);
 }catch{stream?.getTracks().forEach(t=>t.stop());discardRec();toast("Не удалось включить микрофон");}
};
let previewUrl;


// Isolated preview never connects to a Worker or reads real conversations.
let demoPlans=[];const sampleLog=new Map();
function simulate(m){
 const id=S.me.id;
 if(m.t==="plan"){
   if(m.cancel)demoPlans=demoPlans.filter(x=>x.id!==m.cancel);
   if(m.due){
    const row={...m,id:Date.now(),body:m.text};demoPlans.push(row);
    const tick=()=>{if(!demoPlans.includes(row))return;if(row.due>Date.now())return setTimeout(tick,Math.min(60000,row.due-Date.now()));demoPlans=demoPlans.filter(x=>x!==row);simulate({t:"send",text:row.body,channel:row.channel});showPlan(demoPlans);};
    tick();
   }
   showPlan(demoPlans);return;
 }
 if(m.t==="pins")return showPins({channel:m.channel,rows:(sampleLog.get(m.channel)||[]).filter(r=>meta(r).pin)});
 if(m.t==="history")return onMessage({...m,messages:[...(sampleLog.get(m.channel)||[])],more:false});
 if(m.t==="send"){
  const row={...m,id:Date.now(),user_id:id,ts:Date.now(),extra:JSON.stringify({poll:m.options?{options:m.options,votes:{}}:null,lobby:m.lobby?[id]:null,circle:m.circle,reply:m.reply,sticker:m.sticker,file:m.file,forward:m.forward})};
  const list=sampleLog.get(m.channel)||[];list.push(row);sampleLog.set(m.channel,list);
  onMessage({t:"msg",message:row});return;
 }
 if(m.t==="change"){
  const msg=[...sampleLog.values()].flat().find(x=>x.id===m.id);if(!msg)return;
  const x=meta(msg);
  if(m.action==="vote")x.poll.votes[id]=m.index;
  if(m.action==="attend")x.lobby=x.lobby.includes(id)?x.lobby.filter(k=>k!==id):[...x.lobby,id];
  if(m.action==="edit"){msg.text=m.text;x.edited=true;}
  if(m.action==="react"){x.reactions??={};if(x.reactions[id]===m.value)delete x.reactions[id];else x.reactions[id]=m.value;}
  if(m.action==="pin")x.pin=!x.pin;
  const update={...msg,extra:JSON.stringify(x)};onMessage({t:"changed",message:update});Object.assign(msg,update);return;
 }
 if(m.t==="seen")return onMessage({...m,uid:id});
 if(m.t==="delete_msg"){for(const list of sampleLog.values()){const i=list.findIndex(x=>x.id===m.id);if(i>=0)list.splice(i,1);}return onMessage({t:"msg_deleted",id:m.id});}
 if(m.t==="profile"){
   Object.assign(user(id),{name:m.name,handle:m.handle});
   onMessage({t:"profile",ok:true,me:user(id)});renderAll();return;
 }
 if(m.t==="card"){
   const {t,...card}=m;Object.assign(user(id),card);
   verifyCard();renderAll();return;
 }
 if(m.t==="search")return showSearch({q:m.q,messages:[...sampleLog.values()].flat().filter(x=>x.text?.toLowerCase().includes(m.q.toLowerCase()))});
 if(m.t==="manage"){const g=group(m.channel);if(m.pic)g.pic=m.pic;if(m.add)g.members.push(m.add);if(m.remove)g.members=g.members.filter(x=>x!==m.remove);renderAll();return;}
 if(m.t==="create_group"){const room="g:"+crypto.randomUUID().replaceAll("-","").slice(0,20);S.channels.push({id:room,kind:"group",name:m.name,owner:id,members:[id,...m.members]});openText(room);return;}
 if(!["typing","status","voice","call_event"].includes(m.t))toast("В демо доступны только локальные действия");
}
// Illustration paths are local constants. User data is never parsed as markup.
function portrait(key){
  const art={
    moon:["#322d67",'<circle cx="48" cy="48" r="32" fill="#6860aa"/><path fill="#ffe2a1" d="M56 20A30 30 0 1 0 78 64Q32 69 56 20Z"/><path fill="#faf5ff" d="m66 23 3 10 10 3-10 3-3 10-3-10-10-3 10-3zM28 17l2 5 5 2-5 2-2 5-2-5-5-2 5-2z"/>'],
    hills:["#bce3ed",'<circle cx="66" cy="28" r="16" fill="#fff3ac"/><path fill="#33756e" d="M0 70 36 20l39 50v30H0Z"/><path fill="#eafff6" d="m22 40 14-20 15 20-12-5-7 6-4-5z"/><path fill="#193e4d" d="M0 100 70 40l30 32v28z"/><path fill="#7aceac" d="M0 69q44-22 100 17v14H0z"/>'],
    fox:["#ffc58b",'<path fill="#b33b27" d="M12 17 40 33h20l28-16-4 49H16z"/><path fill="#ff733b" d="M6 57 29 30q21-13 42 0l23 27Q82 83 50 89 18 83 6 57Z"/><path fill="#fff2d6" d="M6 57q30-8 44 14 14-22 44-14Q82 83 50 89 18 83 6 57Z"/><ellipse cx="50" cy="69" rx="7" ry="5" fill="#402734"/><circle cx="33" cy="51" r="4"/><circle cx="67" cy="51" r="4"/>'],
    bird:["#a5e5ea",'<path fill="#285777" d="M20 100V53Q20 9 59 17q29 8 22 49l10 34z"/><path fill="#fff6d8" d="M27 100V56c0-22 20-25 26-11 20-16 22 7 22 17l5 38z"/><path fill="#f3a043" d="m48 62 7-5 7 5-7 7z"/><circle cx="40" cy="53" r="4"/><circle cx="67" cy="53" r="4"/>'],
    cat:["#d5bbf0",'<path fill="#483554" d="M12 17 40 34h20l28-17v43q0 26-38 26T12 60z"/><path fill="#ffd7c7" d="m44 65 6 7 6-7z"/><circle cx="34" cy="54" r="6" fill="#edfc97"/><circle cx="66" cy="54" r="6" fill="#edfc97"/><path stroke="#342435" stroke-width="5" d="M34 49v10m32-10v10"/>'],
    bear:["#f5d98d",'<g fill="#855337"><circle cx="24" cy="29" r="14"/><circle cx="76" cy="29" r="14"/><circle cx="50" cy="53" r="36"/></g><ellipse cx="50" cy="66" rx="19" ry="15" fill="#efd5a2"/><ellipse cx="50" cy="60" rx="8" ry="5"/><circle cx="34" cy="46" r="4"/><circle cx="66" cy="46" r="4"/>'],
    self:["#80dbc2",'<path fill="#17675e" d="M19 97v-40q0-30 30-34t32 32v42l-16-9-15 9-16-9z"/><rect x="28" y="39" width="44" height="27" rx="13" fill="#d8ffec"/><g fill="#123d46"><ellipse cx="41" cy="52" rx="4" ry="7"/><ellipse cx="59" cy="52" rx="4" ry="7"/></g>']
  };
  const [base,shapes]=art[key]||art.self;
  const pic=svg('<rect width="100" height="100" fill="'+base+'"/>'+shapes);
  pic.setAttribute("class","portrait");
  pic.setAttribute("viewBox","0 0 100 100");
  pic.setAttribute("aria-hidden","true");
  return pic;
}
async function rememberDemoProfile(){
  const {name,handle,bio,hidden,color,frame,badge,pic,banner}=user(S.me.id);
  const images={};
  for(const path of [pic,banner]) {
    const blob=demoFiles.get(path);
    if(blob)images[path]="data:"+blob.type+";base64,"+await encode(blob);
  }
  store.set("demoProfile",{name,handle,bio,hidden,color,frame,badge,pic,banner,images});
}
function enterDemo() {
  if(loginPending||auth)return;
  if(!demo){
    demo=true;prefs=loadPreferences();
  }
  online=true;auth=null;S.retryRoom=S.rejoin=null;recovery();
  const users=["Ты","Лиса","Марк","Соня","Лёша"].map((name,i)=>({
    id:String(i+1).repeat(12),name,handle:["demo","fox","mark","sonya","alex"][i],
    portrait:["self","fox","bird","cat","bear"][i],
    color:["#87e6cc","#ffbf82","#75c6ed","#d3a6ff","#ffc56c"][i],rel:i?"friend":"me"
  }));
  const {images={},...saved}=store.get("demoProfile",{});
  Object.assign(users[0],saved);
  for(const [path,data] of Object.entries(images))try{demoFiles.set(path,dataBlob(data));}catch{}
  const ids=users.map(x=>x.id),room="g:"+"A".repeat(20),now=Date.now();
  const groups=[{id:room,kind:"group",members:ids.slice(0,4),owner:ids[0],name:"После девяти",ts:now},
    {id:"g:"+"B".repeat(20),name:"На выходных",kind:"group",owner:ids[0],members:ids,ts:now-120000}];
  sampleLog.set(room,[
    [1,"Ребят, сегодня собираемся?"],
    [2,"Я за! В девять буду дома."],
    [0,"С меня музыка. Кто выбирает игру?"],
    [3,"Давайте в кооп. В прошлый раз так и не прошли финал."],
    [2,"Сохранение у меня. Буду ждать вас в голосе!"],
    [0,"Договорились, тогда в 21:15 ✨"]
  ].map(([i,text],j)=>({channel:room,id:j+1,user_id:ids[i],ts:now-(6-j)*74000,text,
    extra:j===3?JSON.stringify({reactions:{[ids[0]]:"🔥",[ids[1]]:"🔥"}}):j===4?'{"reply":4}':"{}"})));
  prefs.channel=room;
  $("login").classList.add("hidden");$("setup").classList.add("hidden");
  $("updateBadge").classList.add("hidden");
  netStatus("Демо · без сети");
  onMessage({t:"ready",liquid:true,privateChats:true,realtime:false,me:users[0],users,groups,dms:[],presence:{[ids[1]]:{},[ids[2]]:{}}});
}
$("demo").onclick=enterDemo;
function activitySettings(){
 const select=el("select",{onchange:e=>{prefs.camera=e.target.value;savePrefs();}},
   ...[["sd","480p · экономия"],["hd","720p"],["full","1080p"]].map(([value,label])=>el("option",{value,selected:value===(prefs.camera||"sd")},label)));
 sheet("Игры и звонки",toggle("Показывать друзьям запущенную игру","showGame",enabled=>{prefs.showGame=enabled;currentGame="";updateGame();}),
 note("Распознаём поддерживаемые игры на этом ПК. Список процессов никуда не отправляем."),
 toggle("Ищу компанию","looking",v=>{prefs.looking=v;updateGame();}),
 el("label",{},"Камера при следующем включении",select),
 toggle("Приглушать музыку во время звонка","duck",v=>{prefs.duck=v;musicLevel();}),
 note("Работает с плеером в Zareg и выбранными приложениями Windows на стандартном выходе, включая Spotify, AIMP и Apple Music."),
 toggle("Отключить звуки панели","muteFX"),toggle("Экономия трафика · 12 КиБ, видео по нажатию","lowData"),
 btn("Проверить сеть",diagnose),btn("Копия переписки",openLibrary));
}
let currentGame="",lastGame=null;
async function updateGame(setProfileText=false,next){
 if(!online||demo||!S.me?.handle)return false;
 const socket=ws,uid=S.me.id;
 const game=prefs.showGame!==false?await invoke("playing").catch(()=>null):null;
 if(!online||demo||socket!==ws||S.me?.id!==uid)return false;
 currentGame=prefs.showGame===false?"":game||"";
 const profileText=setProfileText?next:prefs.status||"";
 const value=[prefs.looking?"Ищу компанию":"",currentGame?"🎮 "+currentGame:"",profileText].filter(Boolean).join(" · ").slice(0,60).replace(/[\uD800-\uDBFF]$/,"");
 if(lastGame===value&&!setProfileText)return true;
 const message={t:"status",status:value,profileText,setProfileText};
 if(setProfileText&&S.statusReceipt)await submitProfile({...message,ref:crypto.randomUUID()});
 else if(!send(message))return false;
 lastGame=value;
 return true;
}
setInterval(updateGame,25000);
async function diagnose(){
 const noteEl=note("Проверяю…");
 sheet("Диагностика",noteEl);
 if(demo){noteEl.textContent="Деморежим работает локально.";return;}
 const start=performance.now();
 try{
 const r=await fetch(auth.server+"/health",{cache:"no-store",redirect:"error",signal:AbortSignal.timeout(6000)});
 const info=await r.json();if(!info.ok)throw Error();
 noteEl.textContent="HTTPS · "+Math.round(performance.now()-start)+" мс. Сервер "+info.version+". "+$("serverName").textContent+". "+(voice?.route||"Без активного звонка");
 }catch{noteEl.textContent="Сервер не ответил за 6 секунд. Попробуй другую сеть или включи постоянный HTTPS.";}
}
function special(){
 if(!permitted(S.text))return;if(!S.liquid)return $("fileInput").click();if(!networkRequired())return;
 sheet("Добавить в чат",wrap(btn("Файл или GIF",()=>{closeModal();$("fileInput").click();}),btn("Кружочек",recordCircle),
 btn("Опрос",()=>askGroup(false)),btn("Игровое лобби",()=>askGroup(true)),btn("Пригласить в игру",()=>inviteGame()),
 btn("Отложить сообщение",()=>planner()),btn("Стикерпаки",packMenu)),note("Нажми на микрофон для голосовой записи. Кружочек длится до одной минуты."));
}
function inviteGame(){
 const name=el("input",{maxlength:64,value:currentGame,placeholder:"Название игры"});
 sheet("Пригласить в игру",name,...conversations().map(id=>btn(titleOf(id),()=>{
  if(!name.value.trim())return toast("Введи название игры");
  if(online&&permitted(id))send({t:"send",channel:id,text:"🎮 Сыграем в "+name.value.trim()+"?",lobby:true});closeModal();
 })));
}
function askGroup(lobby){
 const question=el("input",{maxlength:160,placeholder:lobby?"Во что играем?":"Вопрос",value:lobby?currentGame:""});
 const opts=el("div",{class:"poll"});
 const add=()=>{if(opts.childElementCount<8)opts.append(el("input",{maxlength:70,placeholder:"Вариант "+(opts.childElementCount+1)}));};
 add();add();
 const when=el("input",{placeholder:"Когда собираемся?",maxlength:80});
 sheet(lobby?"Собрать компанию":"Новый опрос",question,lobby?when:opts,lobby?null:btn("+ Ещё вариант",add),
 btn(lobby?"Открыть лобби":"Отправить",()=>{
 const options=[...opts.children].map(x=>x.value.trim()).filter(Boolean);
 if(!question.value.trim()||(!lobby&&new Set(options).size<2))return toast("Заполни название и варианты");
 post({text:lobby?"🎮 "+question.value+" · "+(when.value||"Сейчас"):question.value,lobby,options:lobby?undefined:[...new Set(options)]});closeModal();
 },"primary"));
}
function interaction(m,x){
 const change=(action,index)=>{if(online)send({t:"change",action,id:m.id,index});};
 if(x.poll){
  const votes=Object.values(x.poll.votes);
  return el("div",{class:"poll"},...x.poll.options.map((o,i)=>btn((x.poll.votes[S.me.id]===i?"✓ ":"")+o+" · "+votes.filter(n=>n===i).length,()=>change("vote",i))),note("Открытый опрос · голосов "+votes.length));
 }
 if(x.lobby)return el("div",{class:"poll"},note("В игре · "+(x.lobby.map(k=>user(k).name).join(", ")||"пока никого")),
  wrap(btn(x.lobby.includes(S.me.id)?"Выйти из лобби":"Я с вами",()=>change("attend")),btn("В голос",()=>joinRoom(m.channel))));
 return null;
}
function planner(){
 const t=new Date(Date.now()+3600000);
 const due=el("input",{type:"datetime-local",value:new Date(t.getTime()-t.getTimezoneOffset()*60000).toISOString().slice(0,16)});
 const text=el("textarea",{maxlength:4000,rows:4,placeholder:"Сообщение"},$("msgInput").value);
 sheet("Отложенные сообщения",text,due,note("Местное время, до 30 дней. "+(demo?"Демо работает только в открытом окне.":"Сервер отправит сообщение даже при выключенном ПК.")),btn("Запланировать",()=>{
 const time=Date.parse(due.value);
 if(!text.value.trim()||!Number.isFinite(time)||time<Date.now()+5000||time>Date.now()+30*86400000)return toast("Проверь время и текст");
 if(!online)return toast("Нет связи");
 send({t:"plan",channel:S.text,text:text.value,due:time});text.value="";
 },"primary"),el("div",{id:"planned"}));
 send({t:"plan"});
}
function showPlan(list){
 $("planned")?.replaceChildren(...list.filter(x=>permitted(x.channel)).map(x=>tile(new Date(x.due).toLocaleString("ru-RU")+" · "+titleOf(x.channel)+" · "+x.body.slice(0,75),btn("Отменить",()=>send({t:"plan",cancel:x.id})))));
}
function pins(){
 if(!permitted(S.text))return;
 send({t:"pins",channel:S.text});
}
function showPins(m){
 if(!permitted(m.channel)||m.channel!==S.text)return;
 sheet("Закреплённые · "+m.rows.length,...m.rows.map(r=>tile(btn(iconText(r).slice(0,130),e=>actions(r,e)),r.image?mediaNode(r):null)),m.rows.length?null:note("Здесь будут важные сообщения чата."));
}
function burst(e){
 if(!e||prefs.lite||!emojis.includes(e))return;
 const n=el("div",{class:"reactionBurst"},e);$("app").append(n);setTimeout(()=>n.remove(),900);
}
function linkCard(text){
 const raw=text?.match(/https?:\/\/[^\s<>]+/i)?.[0];if(!raw)return null;
 try{const u=new URL(raw);if(u.username||u.password)return null;
 return el("div",{class:"linkPreview"},el("strong",{},u.hostname),el("small",{},u.pathname.slice(0,80)),el("small",{},"Ссылка · "+u.protocol.slice(0,-1).toUpperCase()));}catch{return null;}
}
function packMenu(){
 const packs=store.get(localKey()+".packs",[]);
 sheet("Поделиться набором",note("Набор отправляется одним файлом. Друг сможет добавить его к своим стикерам."),
 ...[...new Set(packs.map(x=>x.pack))].map(k=>btn(k,async()=>{
  closeModal();await sendFile(new File([JSON.stringify({name:k,items:packs.filter(x=>x.pack===k).map(x=>x.src)})],"Стикеры.zpack",{type:"application/octet-stream"}));
 })),btn("Мои стикеры",mood));
}
async function importPack(path){
 try{
 const {blob}=await getMedia(path);if(blob.size>2600000)throw Error();
 const data=JSON.parse(await blob.text());
 if(typeof data.name!=="string"||!data.name.trim()||data.name.length>24||!Array.isArray(data.items)||!data.items.length||data.items.length>12||!data.items.every(src=>typeof src==="string"&&src.length<201000&&/^data:image\/(gif|webp);base64,[A-Za-z0-9+/=]+$/.test(src)))throw Error();
 const key=localKey()+".packs",old=store.get(key,[]);
 if(!confirm("Добавить «"+data.name+"» ("+data.items.length+")? В коллекции останутся 12 последних стикеров."))return;
 store.set(key,[...data.items.map(src=>({src,pack:data.name})),...old].slice(0,12));setLocal("pack",data.name);mood();
 }catch{toast("Набор не удалось прочитать");}
}

const miniBus=new BroadcastChannel("zareg-mini");
let miniOpen=false;
function syncMini(){
 if(!S.room){
  if(miniOpen&&T)invoke("mini_call",{open:false}).catch(()=>{});
  miniOpen=false;return;
 }
 if(miniOpen){
   const peers=participants();
   miniBus.postMessage({room:titleOf(S.room),count:peers.length,demo,theme:document.documentElement.dataset.theme,
     light:document.documentElement.classList.contains("light"),people:peers.map(p=>p.id===S.me.id?"Ты":user(p.id).name).join(", "),
     muted:!!(prefs.muted||prefs.deaf),deaf:!!prefs.deaf,ptt:prefs.voice.mode==="ptt"?prefs.pttLabel:""});
 }
}
miniBus.onmessage=({data})=>{
 if(!S.room||!miniOpen)return;
 if(data.action==="exit")leaveRoom();
 else if(["micBtn","deafBtn"].includes(data.action))$(data.action).click();
 syncMini();
};
function previewCall(room){
 if(!permitted(room)||recording||circleStop)return;
 if(voice)leaveRoom(true);
 const v=voice=new Voice({rtc,me:S.me.id});
 v.setMuted(!!prefs.muted);v.setDeaf(!!prefs.deaf);
 Object.assign(v.settings,prefs.voice);
 v.startCamera=async quality=>{
   const height=quality==="full"?1080:quality==="hd"?720:480;
   const stream=await navigator.mediaDevices.getUserMedia({video:{height:{ideal:height,max:height}},audio:false});
   if(voice!==v){stream.getTracks().forEach(t=>t.stop());return;}
   v.camera={stream};
   stream.getVideoTracks()[0].onended=()=>{v.camera=null;videoPanel();};
 };
 v.startScreen=async()=>{
   const stream=await navigator.mediaDevices.getDisplayMedia({video:true,audio:false});
   if(voice!==v){stream.getTracks().forEach(t=>t.stop());return;}
   v.screen={stream};S.watching=S.me.id;$("stageVideo").srcObject=stream;
   $("stageTitle").textContent="Предпросмотр";$("stage").classList.remove("hidden");
   stream.getVideoTracks()[0].onended=()=>{v.screen=null;stopWatching();renderChannels();};
 };
 const stop=v.stopScreen.bind(v);
 v.stopScreen=async()=>{await stop();stopWatching();};
 v.sync=()=>{};
 S.room=room;callSince=Date.now();logCall(room,"Тест");renderAll();
 $("voiceState").textContent="Тест · без передачи";
}
const cams=new Map();
let joinedVideos=false, cameraBusy=false, inkMode=false, lastInk=0;
function videoPanel(){
 const box=$("videoGrid");box.replaceChildren();
 const add=(uid,stream)=>{
  const v=el("video",{muted:true,autoplay:true,playsinline:true});v.srcObject=stream;
  box.append(el("div",{class:"camTile"},v,el("span",{},user(uid).name),
    btn("↗",()=>v.requestPictureInPicture().catch(()=>toast("Не поддерживается")))));
 };
 if(voice?.camera)add(S.me.id,voice.camera.stream);
 if(joinedVideos)for(const [uid,s] of cams)add(uid,s);
 box.classList.toggle("hidden",!box.childElementCount);
 $("camera").replaceChildren(icon("camera"),voice?.camera?"Выключить камеру":"Камера");
  $("viewCams").title=joinedVideos?"Скрыть видео":"Смотреть камеры";
  $("viewCams").setAttribute("aria-label",$("viewCams").title);
}
function callUI(){
 syncMini();
 $("callBoard").classList.toggle("hidden",!S.room);
 if(!S.room){joinedVideos=false;cams.clear();inkMode=false;videoPanel();$("ink").classList.remove("drawing");}
 $("ownScreen").classList.toggle("hidden",!voice?.screen||!!S.watching);
 if(voice?.screen&&!S.watching)$("ownScreen").srcObject=voice.screen.stream;else $("ownScreen").srcObject=null;
}
$("viewCams").onclick=()=>{joinedVideos=!joinedVideos;syncPulls();videoPanel();};
$("camera").onclick=async()=>{
 if(!voice||cameraBusy)return;
 const owner=voice;
 cameraBusy=true;
 try{
  if(owner.camera)await owner.stopCamera();
  else{
   await owner.startCamera(prefs.camera||"sd");
   if(owner!==voice){await owner.stopCamera();return;}
   owner.onCameraEnded=()=>{if(owner===voice){announce();videoPanel();}};
  }
  if(owner===voice){announce();videoPanel();}
 }catch{toast("Не получилось переключить камеру. Проверь доступ к ней в Windows.");}
 finally{cameraBusy=false;}
};
$("floating").onclick=async()=>{
 if(T){miniOpen=true;try{await invoke("mini_call",{open:true});}catch{miniOpen=false;toast("Не удалось открыть окно звонка");}return;}
 if(!documentPictureAvailable())return toast("В этой версии WebView2 доступно только видео в отдельном окне");
 try{
 const w=await window.documentPictureInPicture.requestWindow({width:330,height:180});
 w.document.body.style.cssText="background:#11172a;color:white;font:16px Segoe UI;padding:12px";
 const label=w.document.createElement("p");w.document.body.append(label);
 for(const id of ["micBtn","deafBtn","leaveFloat"]){
  const button=w.document.createElement("button");button.style.cssText="padding:9px;border-radius:20px;margin:2px;cursor:pointer";
  button.textContent=id==="micBtn"?"Микрофон":id==="deafBtn"?"Звук":"Выйти";
  button.onclick=()=>id==="leaveFloat"?leaveRoom():$(id).click();w.document.body.append(button);
 }
 const t=setInterval(()=>{if(!S.room||w.closed){clearInterval(t);w.close();return;}
 label.textContent=titleOf(S.room)+" · "+roomMembers(S.room).length+(prefs.muted||prefs.deaf?" · микрофон выкл.":" · микрофон вкл.");},400);
 }catch{toast("Плавающее окно недоступно");}
};
function documentPictureAvailable(){return !!window.documentPictureInPicture;}
function musicLevel(){
 const duck=!!(S.room&&prefs.duck);
 if(!demo)invoke("duck_music",{active:duck}).catch(()=>{});
 for(const node of document.querySelectorAll(".clipMedia:not(.circleVideo)")){
   if(duck&&!node.dataset.saved){node.dataset.saved=String(node.volume);node.volume*=.28;}
   if(!duck&&node.dataset.saved){node.volume=Number(node.dataset.saved);delete node.dataset.saved;}
 }
}
setInterval(()=>{if(S.room&&prefs.duck)musicLevel();},5500);
addEventListener("pagehide",()=>{if(!demo)invoke("duck_music",{active:false}).catch(()=>{});});
function playFX(m){
 if(!prefs.sounds||prefs.soundVol<=0||prefs.deaf||prefs.muteFX)return;
 if(m.sound&&/^data:audio\/(mpeg|webm|wav|ogg);base64,[A-Za-z0-9+/=]+$/.test(m.sound)){
   const url=URL.createObjectURL(dataBlob(m.sound)),player=new Audio(url);
   player.volume=Math.min(.32,prefs.soundVol*.42);
   const item={stop:()=>{player.pause();URL.revokeObjectURL(url);activeEffects.delete(item);}};
   player.onended=item.stop;activeEffects.add(item);
   if(prefs.voice.outputId&&player.setSinkId)player.setSinkId(prefs.voice.outputId==="default"?"":prefs.voice.outputId).catch(()=>{});
   player.play().catch(item.stop);setTimeout(item.stop,4500);
 }else if(["pop","bell","win"].includes(m.effect))sfx({pop:"msg",bell:"watch",win:"join"}[m.effect]);
}
function soundboard(){
 const clips=store.get("sounds.custom",[]);
 const emit=m=>{if(!S.room)return;playFX(m);send({t:"call_event",...m});};
 sheet("Звуки звонка",note("Нажми звук, чтобы все в звонке его услышали."),wrap(...[["pop","Хлопок"],["bell","Колокольчик"],["win","Победа"]].map(([effect,name])=>btn(name,()=>emit({effect})))),
 ...clips.map(c=>wrap(btn(c.name,()=>emit({sound:c.sound})),btn("×",()=>{store.set("sounds.custom",clips.filter(x=>x!==c));soundboard();}))),
 btn("Добавить короткий звук",()=>picker("audio/mpeg,audio/ogg,audio/webm,audio/wav",async f=>{
 if(!/^audio\/(mpeg|webm|wav|ogg)$/.test(f.type)||f.size>35000)throw Error("Выбери MP3, WAV, OGG или WebM до 35 КБ");
 store.set("sounds.custom",[{name:f.name.slice(0,30),sound:"data:"+f.type+";base64,"+await encode(f)},...clips].slice(0,8));soundboard();
 })),toggle("Отключить звуки панели","muteFX"));
}
$("soundsPanel").onclick=soundboard;
function drawLine(canvas,p){
 const g=canvas.getContext("2d");g.strokeStyle="#ffcc57";g.lineWidth=5;g.lineCap="round";g.lineJoin="round";g.beginPath();
 for(let i=0;i<p.length;i+=2)g.lineTo(p[i]*canvas.width,p[i+1]*canvas.height);
 g.stroke();
}
function resetInk(){
 for(const id of ["ink","ownInk"]){const c=$(id);c.getContext("2d").clearRect(0,0,c.width,c.height);}
}
function callEvent(m){
 if(!S.room||m.room!==S.room)return;
 if(m.effect==="clear"){if(m.target===S.watching||m.target===S.me.id)resetInk();return;}
 if(m.points){
  if(m.target===S.watching)drawLine($("ink"),m.points);
  if(m.target===S.me.id&&voice?.screen)drawLine($("ownInk"),m.points);
 }else playFX(m);
}
$("draw").onclick=()=>{inkMode=!inkMode;$("ink").classList.toggle("drawing",inkMode);$("draw").textContent=inkMode?"Завершить":"Рисовать";};
$("clearInk").onclick=()=>{resetInk();send({t:"call_event",target:S.watching,effect:"clear"});};
let strokes=[];
function penPoint(e){const r=$("ink").getBoundingClientRect();return [(e.clientX-r.left)/r.width,(e.clientY-r.top)/r.height].map(x=>Math.max(0,Math.min(1,x)));}
$("ink").onpointerdown=e=>{if(!inkMode)return;$("ink").setPointerCapture(e.pointerId);strokes=penPoint(e);};
function flushInk(){
 if(strokes.length>=4&&S.watching){send({t:"call_event",target:S.watching,points:strokes});lastInk=Date.now();strokes=strokes.slice(-2);}
}
$("ink").onpointermove=e=>{
 if(!strokes.length)return;strokes.push(...penPoint(e));drawLine($("ink"),strokes.slice(-4));
 if(strokes.length>=158||Date.now()-lastInk>240)flushInk();
};
$("ink").onlostpointercapture=()=>{flushInk();strokes=[];};

let circleStop=null;
async function recordCircle(){
 if(recording||S.room||S.joining||circleStop)return toast("Закончи другую запись или звонок");
 const target=S.text,holder=el("video",{class:"circleVideo",muted:true,playsinline:true,autoplay:true});
 const status=note("Разреши доступ к камере и микрофону.");
 const buttons=wrap();sheet("Кружочек",holder,status,buttons);
 let stream,rec,timer,deadline,aborted=false;
 const stop=()=>{clearInterval(timer);clearTimeout(deadline);stream?.getTracks().forEach(x=>x.stop());};
 circleStop=()=>{aborted=true;if(rec?.state==="recording")rec.stop();stop();circleStop=null;};
 try{
  stream=await navigator.mediaDevices.getUserMedia({video:{width:{ideal:480},height:{ideal:480,max:480},frameRate:{max:24}},audio:microphoneChoice()});
  if(aborted||S.room||S.joining||!online||target!==S.text){stop();return;}
  holder.srcObject=stream;status.textContent="Предпросмотр · запись ещё не идёт.";
  buttons.append(btn("Записать",()=>{
   const chunks=[];let seconds=0;
   try{rec=new MediaRecorder(stream,{mimeType:"video/webm",videoBitsPerSecond:560000,audioBitsPerSecond:32000});}catch{stop();return toast("Запись недоступна");}
   rec.ondataavailable=e=>chunks.push(e.data);
   rec.onstop=()=>{
    stop();if(aborted)return;
    const blob=new Blob(chunks,{type:"video/webm"});
    holder.pause();holder.srcObject=null;holder.autoplay=false;holder.controls=true;holder.muted=false;holder.src=previewUrl=URL.createObjectURL(blob);
    status.textContent="Проверь запись перед отправкой.";
    buttons.replaceChildren(btn("Удалить",closeModal),btn("Отправить",()=>{closeModal();sendFile(blob,false,target,true);},"primary"));
   };
   rec.start(500);deadline=setTimeout(()=>{if(rec.state==="recording")rec.stop();},60000);status.textContent="Идёт запись · 0 / 60 с";
   timer=setInterval(()=>{status.textContent="Идёт запись · "+(++seconds)+" / 60 с";if(seconds>=60&&rec.state==="recording")rec.stop();},1000);
   buttons.replaceChildren(btn("Завершить",()=>{if(rec.state==="recording")rec.stop();}),btn("Отмена",closeModal));
  },"primary"));
 }catch{stop();status.textContent="Камера или микрофон недоступны. Проверь разрешения Windows.";}
}
function microphoneChoice(){
 const v=prefs.voice||{};
 return {deviceId:v.inputId&&v.inputId!=="default"?{ideal:v.inputId}:undefined,noiseSuppression:v.noiseSuppression!==false,echoCancellation:v.echoCancellation!==false};
}
const soundNames={msg:"Сообщение",dm:"Уведомление",join:"Подключение",leave:"Отключение",error:"Ошибка",mute:"Микрофон выключен",unmute:"Микрофон включён",watch:"Просмотр экрана"};
function soundControls(){
  const pref=(key,label)=>el("label",{class:"check"},el("input",{type:"checkbox",checked:prefs[key]!==false && !!prefs[key],onchange:e=>{
    prefs[key]=e.target.checked;
    if(!prefs[key] && (key==="ringtone"||key==="sounds")){
      ringing?.stop?.();sample?.();stopEffects();
    }
    savePrefs();
  }}),label);
  const volume=el("output",{},Math.round(prefs.soundVol*100)+"%");
  return [
    pref("sounds","Включить звуки приложения и звонков"),
    el("label",{},wrap("Громкость звуков",volume),el("input",{type:"range","aria-label":"Громкость звуков",min:0,max:150,value:Math.min(150,Math.round(prefs.soundVol*100)),oninput:e=>{
      prefs.soundVol=+e.target.value/100;volume.textContent=e.target.value+"%";
      if(!prefs.soundVol)stopEffects();
      sample?.setVolume(ringVolume());ringing?.stop?.setVolume(ringVolume());savePrefs();
    }})),
    pref("msgSound","Сигнал сообщения"),pref("pttClick","Щелчок клавиши разговора"),
    demo?note("Уведомления Windows в изолированном демо не отправляются."):toggle("Уведомления Windows","notify"),
    toggle("Игровой режим · без оповещений о сообщениях","game"),
    el("h3",{},"Звонки"),pref("ringtone","Рингтон входящего вызова и гудки"),ringControl(),
    wrap(btn("▶ Входящий",()=>previewChime(true)),btn("▶ Исходящий",()=>previewChime(false)),
      btn("Остановить",()=>{sample?.();stopEffects();})),
    note("Входящий вызов и исходящие гудки из Zareg 1.0."),
    el("h3",{},"Сигналы событий"),
    note("Сигналы Zareg 1.0. В звонке они звучат тише. Можно выбрать свой файл до 150 КБ."),
    ...Object.entries(soundNames).map(([k,label])=>{
      const custom=el("span",{class:"grow"},label+(store.get("tone."+k,null)?" · свой":""));
      const play=btn(icon("play"),()=>{sample?.();stopEffects();sfx(k,true);},"icon");
      play.setAttribute("aria-label","Прослушать · "+label);
      return tile(play,custom,btn("Выбрать",()=>picker("audio/mpeg,audio/ogg,audio/wav,audio/webm",async file=>{
        if(file.size>150000||!/^audio\/(mpeg|ogg|wav|webm)$/.test(file.type))throw Error("Нужен аудиофайл до 150 КБ");
        store.set("tone."+k,"data:"+file.type+";base64,"+await encode(file));
        custom.textContent=label+" · свой";sfx(k,true);
      })),btn("Сброс",()=>{store.set("tone."+k,null);custom.textContent=label;}));
    })
  ];
}
// One local IndexedDB per Windows profile, rows scoped to account and channel.
let archiveDB,cacheTimer,cacheEpoch=0;
function database(){
 return archiveDB??=new Promise((yes,no)=>{
   const r=indexedDB.open("zareg-chat-v1",1);
   r.onupgradeneeded=()=>r.result.createObjectStore("history");
   r.onerror=()=>no(r.error);r.onsuccess=()=>yes(r.result);
 });
}
async function archiveOp(fn){
 const db=await database();
 return new Promise((ok,no)=>{
 const tx=db.transaction("history","readwrite"),r=fn(tx.objectStore("history"));
 tx.oncomplete=()=>ok(r.result);tx.onabort=()=>no(tx.error);
 });
}
function cacheLater(){
 if(!T||demo||!prefs.offline||!S.me||!S.text||!online)return;
 clearTimeout(cacheTimer);
 const channel=S.text,uid=S.me.id,epoch=cacheEpoch;
 cacheTimer=setTimeout(async()=>{
  if(!prefs.offline||!permitted(channel)||uid!==S.me?.id||epoch!==cacheEpoch)return;
  const messages=(S.msgs.get(channel)||[]).filter(m=>!opt("hidden",m.id)).slice(-100).map(m=>[m.ts,user(m.user_id).name,iconText(m)]);
  const raw=JSON.stringify({name:titleOf(channel),messages});
  try{
   const sealed=await invoke("cache_seal",{raw});
   if(prefs.offline&&epoch===cacheEpoch&&uid===S.me?.id)await archiveOp(o=>o.put(sealed,uid+"/"+channel));
  }catch{toast("Не удалось обновить локальную копию");}
 },800);
}
async function wipeArchive(){
 if(demo || !T)return;
 cacheEpoch++;clearTimeout(cacheTimer);try{await archiveOp(o=>o.clear());}catch{}
}
async function openLibrary(){
 if(demo || !T)return sheet("Переписка на этом ПК",note("Локальная история доступна в сетевой сборке Windows. В демо хранятся только настройки и черновики."));
 const list=el("div",{});
 sheet("Переписка на этом ПК",note("До 100 последних текстовых записей на чат. Локальные снимки могут содержать удалённые позже сообщения. Доступ защищён профилем Windows."),
 toggle("Сохранять посещённые чаты","offline",async v=>{if(!v)await wipeArchive();else setTimeout(cacheLater,100);}),
 btn("Очистить снимки",async()=>{await wipeArchive();list.replaceChildren();}),list);
 try{
 const keys=await archiveOp(o=>o.getAllKeys());
 for(const key of keys.filter(k=>k.startsWith((S.me?.id||store.get("archiveUid",""))+"/"))){
  const cipher=await archiveOp(o=>o.get(key));
  const data=JSON.parse(await invoke("cache_open",{cipher}));
  if(!list.isConnected)return;
  list.append(btn(data.name,()=>sheet(data.name,...data.messages.map(([ts,name,t])=>tile(el("strong",{},name),fmtDay(ts),fmtTime(ts),t)))));
 }
 if(!list.childElementCount)list.append(note("Сохранённых чатов пока нет."));
 }catch{list.append(note("Не удалось прочитать локальные данные."));}
}

appearance();
if(previewOnly){
  netStatus("Демо · без сети");
  $("loginForm").querySelector("h1").textContent="Zareg · тестовая версия";
  $("loginForm").querySelector("p").textContent="Посмотри чаты, настрой профиль и попробуй интерфейс звонка. Данные остаются здесь.";
  $("loginForm").querySelector("label").remove();
  $("loginForm").querySelector(".tiny").remove();
  $("loginForm").querySelector("[type=submit]").remove();
  $("loginForm").onsubmit=e=>e.preventDefault();
  $("demo").textContent="Открыть демо";
  $("demo").className="primary";
  $("demo").after(btn("Пройти первую настройку",()=>{
    wizardPreview=true;showSetup();
  }));
  showLogin();
} else {
  invoke("tray_mode",{enabled:!!prefs.tray}).catch(()=>{});
  checkUpdate();setInterval(checkUpdate,3*3600*1000);
  resume();
}