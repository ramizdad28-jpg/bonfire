// Bonfire: сервер голосового чата для своей компании.
// Worker принимает запросы и передаёт их в один Durable Object «Hub», где живут
// пользователи, каналы, история сообщений, кто в сети и кто в какой голосовой комнате.
// Голос и экран идут через Cloudflare Realtime (SFU); Hub только проксирует вызовы его API,
// чтобы секрет приложения не попадал в клиент.
// Вход только по личным ключам. Ключи выдаёт владелец в меню fotw-publish (пункт 8),
// они лежат в бакете игры как SHA-256 в _admin/bonfire-keys.json. Открытой регистрации нет.
// При первом входе человек сам выбирает имя и @ник. Видны друг другу только друзья:
// дружба по заявке через поиск по точному @нику. Текст и голос доступны только участникам беседы.

import { DurableObject } from "cloudflare:workers";

const RTC = "https://rtc.live.cloudflare.com/v1/apps";
const KEYS_FILE = "_admin/bonfire-keys.json";
const profileId = (hash, entry) => (entry.original_hash || hash).slice(0, 12);
const KEYS_TTL = 30_000;
const MAX_IMAGE = 25 * 1024 * 1024;
const IMAGE_TYPES = { "audio/webm":"opus","video/webm":"webm","video/mp4":"mp4","application/octet-stream":"bin", "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" };
const COLORS = ["#8FB8E8", "#C9A2E6", "#E6C27A", "#9AD0B0", "#F0A07A", "#E89AB8", "#A8C66C", "#7FC8D6"];
const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "access-control-allow-origin": "*" },
  });

async function sha256(text) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function randomToken(len) {
  const abc = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(len));
  return [...bytes].map((b) => abc[b % abc.length]).join("");
}

function bearer(request) {
  const h = request.headers.get("authorization") || "";
  return h.startsWith("Bearer ") ? h.slice(7).trim() : "";
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") {
      return new Response(null, {
        headers: {
          "access-control-allow-origin": "*",
          "access-control-allow-methods": "GET, POST, PUT, OPTIONS",
          "access-control-allow-headers": "authorization, content-type, range",
        },
      });
    }
    if (url.pathname.startsWith("/media/") && request.method === "GET") {
      return env.HUB.get(env.HUB.idFromName("main")).fetch(request);
    }
    if (url.pathname === "/" || url.pathname === "/health") {
      return json({ app: "bonfire", version:"1.0.0",relay:1, privateChats:true, ok: true, realtime: env.REALTIME_APP_ID !== "CHANGE-ME" && !!env.REALTIME_APP_SECRET });
    }
    if (url.pathname.startsWith("/api/")) {
      const hub = env.HUB.get(env.HUB.idFromName("main"));
      return hub.fetch(request);
    }
    return new Response("not found", { status: 404 });
  },
};

export class Hub extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.polls = new Map();
    this.latestConnections = new Map();
    this.turnCache = new Map();
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, name TEXT NOT NULL, key_hash TEXT UNIQUE NOT NULL,
        color TEXT NOT NULL, owner INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL, last_seen INTEGER);
      CREATE TABLE IF NOT EXISTS scheduled(id INTEGER PRIMARY KEY AUTOINCREMENT,uid TEXT,login TEXT,channel TEXT,body TEXT,due INTEGER);
      CREATE INDEX IF NOT EXISTS due_schedule ON scheduled(due);
      CREATE TABLE IF NOT EXISTS flair(uid TEXT PRIMARY KEY,frame TEXT,badge TEXT);
      CREATE TABLE IF NOT EXISTS pinned(channel TEXT,mid INTEGER PRIMARY KEY);
      CREATE INDEX IF NOT EXISTS channel_pins ON pinned(channel,mid);
      CREATE TABLE IF NOT EXISTS cards (uid TEXT PRIMARY KEY, bio TEXT, pic TEXT, banner TEXT, hidden INTEGER);
      CREATE TABLE IF NOT EXISTS receipts (channel TEXT, uid TEXT, seen INTEGER, PRIMARY KEY(channel,uid));
      CREATE TABLE IF NOT EXISTS files (path TEXT PRIMARY KEY, uid TEXT, size INTEGER, digest TEXT);
      CREATE TABLE IF NOT EXISTS budget (day INTEGER PRIMARY KEY, units INTEGER);
      CREATE TABLE IF NOT EXISTS group_info (room TEXT PRIMARY KEY, owner TEXT,pic TEXT);
      CREATE TABLE IF NOT EXISTS chat_groups (id TEXT PRIMARY KEY, title TEXT NOT NULL, created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS participants (room TEXT NOT NULL, uid TEXT NOT NULL, PRIMARY KEY(room,uid));
      CREATE INDEX IF NOT EXISTS by_user ON participants(uid,room);
      CREATE TABLE IF NOT EXISTS channels (id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, pos INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, channel TEXT NOT NULL,
        user_id TEXT NOT NULL, text TEXT NOT NULL, image TEXT, ts INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS messages_media ON messages(image) WHERE image IS NOT NULL;
      CREATE TABLE IF NOT EXISTS media_pass(ticket TEXT PRIMARY KEY, viewer TEXT NOT NULL, image TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS media_expiry ON media_pass(expires);
      CREATE INDEX IF NOT EXISTS messages_channel ON messages(channel, id);
      CREATE TABLE IF NOT EXISTS friends (a TEXT NOT NULL, b TEXT NOT NULL, ok INTEGER NOT NULL DEFAULT 0, ts INTEGER NOT NULL,
        PRIMARY KEY (a, b));
    `);
    if(!this.sql.exec("PRAGMA table_info(messages)").toArray().some(r=>r.name==="extra"))
      this.sql.exec("ALTER TABLE messages ADD COLUMN extra TEXT");
    // 0.2: свои имя и @ник (name из файла ключей остаётся подписью для админа)
    for (const col of ["handle TEXT", "display TEXT"]) { try { this.sql.exec(`ALTER TABLE users ADD COLUMN ${col}`); } catch {} }
    this.sql.exec("CREATE UNIQUE INDEX IF NOT EXISTS users_handle ON users(handle)");

  }

  // ---------- HTTP ----------

  async fetch(request) {
    const url = new URL(request.url);
    try {
      if (url.pathname.startsWith("/media/") && request.method === "GET") return await this.media(request, url);
      if (url.pathname === "/api/relay" && request.method === "POST") return await this.relay(request);
      if (url.pathname === "/api/ws") {
        if (request.headers.get("upgrade") !== "websocket") return json({ error: "нужен WebSocket" }, 426);
        const pair = new WebSocketPair();
        this.ctx.acceptWebSocket(pair[1]);
        pair[1].serializeAttachment({ user: null });
        return new Response(null, { status: 101, webSocket: pair[0] });
      }
      if (url.pathname === "/api/upload" && request.method === "POST") return await this.upload(request);
      return json({ error: "не найдено" }, 404);
    } catch (e) {
      return json({ error: String(e?.message || e) }, 500);
    }
  }

  // Действующие ключи из бакета; файл перечитывается не чаще раза в 30 секунд.
  async keyFile(force) {
    if (!force && this.keys && Date.now() - this.keysAt < KEYS_TTL) return this.keys;
    const obj = await this.env.KEYS.get(KEYS_FILE);
    const data = obj ? await obj.json() : { keys: {} };
    const keys = new Map();
    for (const [hash, k] of Object.entries(data.keys || {})) if (!k.revoked) keys.set(hash, k);
    const active = new Set();
    for (const [hash, entry] of keys) {
      if (entry.original_hash && (!/^[a-f0-9]{64}$/.test(entry.original_hash) || !data.keys[entry.original_hash]?.revoked)) throw new Error("invalid key rotation");
      const id = profileId(hash, entry);
      if (active.has(id)) throw new Error("duplicate profile");
      active.add(id);
    }
    this.keys = keys;
    this.keysAt = Date.now();
    // Drop stale sockets before broadcasting changes, including after a key rotation.
    for(const ws of this.sockets()){
      const a=ws.deserializeAttachment();
      if(a.loginHash && !keys.has(a.loginHash)){
        if(a.room) this.endCalls(a.room);
        ws.serializeAttachment({user:null});
        ws.close(4003,"revoked");
      }
    }
    this.syncUsers(keys);
    return keys;
  }

  // Таблица users повторяет файл ключей: имя, админ, цвет и когда был в сети.
  syncUsers(keys) {
    const known = new Set(this.sql.exec("SELECT key_hash FROM users").toArray().map((r) => r.key_hash));
    let changed = false;
    for (const [hash, k] of keys) {
      const name = String(k.name).slice(0, 24);
      if (k.original_hash && !known.has(hash)) {
        const id = profileId(hash,k);
        const old = this.sql.exec("SELECT key_hash FROM users WHERE id=?", id).toArray()[0];
        if (old) {
          this.sql.exec("UPDATE users SET key_hash=? WHERE id=?", hash, id);
          this.sql.exec("DELETE FROM media_pass WHERE viewer=?", id);
          known.add(hash);
          changed = true;
        }
      }
      if (!known.has(hash)) {
        const n = this.sql.exec("SELECT COUNT(*) AS n FROM users").one().n;
        this.sql.exec("INSERT INTO users (id, name, key_hash, color, owner, created) VALUES (?, ?, ?, ?, ?, ?)",
          profileId(hash,k), name, hash, COLORS[n % COLORS.length], k.admin ? 1 : 0, Date.now());
        changed = true;
      } else {
        const r = this.sql.exec("UPDATE users SET name = ?, owner = ? WHERE key_hash = ? AND (name != ? OR owner != ?)",
          name, k.admin ? 1 : 0, hash, name, k.admin ? 1 : 0);
        if (r.rowsWritten) changed = true;
      }
    }
    // Отозванных не удаляем: их старые сообщения остаются подписанными. В списке друзей их не видно.
    if (this.lastKeys && [...this.lastKeys.keys()].some((h) => !keys.has(h))) changed = true;
    this.lastKeys = keys;
    if (changed && this.sockets().length) this.broadcastUsers();
  }

  async userByKey(key) {
    if (!key || !/^bf-[0-9a-f]{48}$/.test(key)) return null;
    const hash = await sha256(key);
    let keys = await this.keyFile();
    if (!keys.has(hash)) keys = await this.keyFile(true); // ключ могли выдать только что
    if (!keys.has(hash)) return null;
    return this.sql.exec("SELECT id, COALESCE(display, name) AS name, handle, color, owner FROM users WHERE key_hash = ?", hash).toArray()[0] || null;
  }

  // Раз в минуту, пока кто-то в сети: отключаем тех, чей ключ отозвали.
  async alarm() {
    this.expirePolls();
    const sockets = this.sockets();
    const nextDue=()=>this.sql.exec("SELECT MIN(due) AS due FROM scheduled").one().due;
    if(!sockets.length && !nextDue())return;
    const keys=await this.keyFile(true);
    for(const job of this.sql.exec("SELECT * FROM scheduled WHERE due<=? ORDER BY due LIMIT 50",Date.now()).toArray()){
      const ch=keys.has(job.login)&&profileId(job.login,keys.get(job.login))===job.uid&&this.canUse({id:job.uid},job.channel);
      const ts=Date.now();
      let id;
      this.ctx.storage.transactionSync(()=>{
        this.sql.exec("DELETE FROM scheduled WHERE id=?",job.id);
        if(ch)id=this.sql.exec("INSERT INTO messages(channel,user_id,text,ts) VALUES(?,?,?,?) RETURNING id",job.channel,job.uid,job.body,ts).one().id;
      });
      if(ch)this.deliver(ch,{t:"msg",message:{id,channel:ch.id,user_id:job.uid,text:job.body,ts}});
    }
    const ids = new Set([...keys].map(([h,k]) => profileId(h,k)));
    for (const ws of sockets) {
      const a = ws.deserializeAttachment();
      if (!a.user) continue;
      if (!ids.has(a.user.id) || (a.loginHash && !keys.has(a.loginHash))) {
        this.send(ws, { t: "error", fatal: true, error: "ключ отозван" });
        ws.serializeAttachment({ user: null });
        ws.close(4003, "revoked");
      }
    }
    this.broadcastPresence();
    const next=nextDue();
    if(sockets.length||next)await this.ctx.storage.setAlarm(Math.max(Date.now()+1000,Math.min(next||Infinity,sockets.length?Date.now()+60000:Infinity)));
  }

  // Older WebViews use <img> without Authorization. Give each viewer a short-lived,
  // image-specific capability. Never put a login key into a URL.
  attachment(ws, row) {
    if (!row.image) return row;
    const a = ws.deserializeAttachment();
    if (!this.canUse(a.user, row.channel)) return { ...row, image: null };
    if (a.privateMedia) return row;
    const ticket = randomToken(32);
    this.sql.exec("DELETE FROM media_pass WHERE expires <= ?", Date.now());
    this.sql.exec("INSERT INTO media_pass VALUES (?, ?, ?, ?)", ticket, a.user.id, row.image, Date.now() + 3600000);
    return { ...row, image: row.image + "?pass=" + ticket };
  }

  async media(request, url) {
    const deny = () => new Response("not found", { status: 404, headers: { "cache-control": "no-store" } });
    const path = url.pathname;
    if (!/^\/media\/[A-Za-z0-9]{24}\.(png|jpg|webp|gif|opus|webm|mp4|bin)$/.test(path)) return deny();
    let user;
    if (request.headers.has("authorization")) {
      user = await this.userByKey(bearer(request));
    } else {
      const pass = url.searchParams.get("pass");
      if (!/^[A-Za-z0-9]{32}$/.test(pass || "")) return deny();
      const p = this.sql.exec("SELECT viewer FROM media_pass WHERE ticket=? AND image=? AND expires>?", pass, path, Date.now()).toArray()[0];
      if (!p) return deny();
      const keys = await this.keyFile();
      if ([...keys].some(([h,k]) => profileId(h,k) === p.viewer)) user = { id: p.viewer };
    }
    if (!user)return deny();
    const card=this.sql.exec("SELECT uid FROM cards WHERE pic=? OR banner=?",path,path).toArray()[0];
    const visible=card && this.usersList(user.id).some(u=>u.id===card.uid);
    if (!visible && !this.sql.exec("SELECT room AS channel FROM group_info WHERE pic=? UNION SELECT channel FROM messages WHERE image=?",path,path)
        .toArray().some(row=>this.canUse(user,row.channel)))return deny();
    const range=request.headers.get("range");
    const span=range?.match(/^bytes=(\d{1,9})-(\d{1,9})$/);
    const offset=Number(span?.[1]),length=Number(span?.[2])-offset+1;
    if(range&&(!span||length<1||length>12288))return deny();
    if(!this.reserve("media",25000))return new Response(null,{status:429});
    const obj = await this.env.MEDIA.get(path.slice(7),span?{range:{offset,length}}:{});
    if (!obj || !Object.hasOwn(IMAGE_TYPES, obj.httpMetadata?.contentType)) return deny();
    const info=this.sql.exec("SELECT digest FROM files WHERE path=?",path).toArray()[0];
    return new Response(obj.body,{status:span?206:200,headers:{
      ...(span?{"content-range":"bytes "+offset+"-"+Math.min(offset+length-1,obj.size-1)+"/"+obj.size}:{}),
      "x-sha256":info?.digest||"", "access-control-expose-headers":"content-range,x-sha256",
      "content-type": obj.httpMetadata.contentType, "cache-control": "private, no-store",
      "access-control-allow-origin": "*", "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox", "referrer-policy": "no-referrer"
    } });
  }

  // Reserve blocks to limit SQL writes. A restart forfeits unused credits.
  reserve(kind,limit){
    const day=Math.floor(Date.now()/86400000)*10+({media:1,upload:2,relay:3}[kind]);
    this.credits??={};
    if(this.credits[kind]?.day!==day)this.credits[kind]={day,n:0};
    const c=this.credits[kind];
    if(!c.n){
      const step=kind==="upload"?1:50;
      if(!this.sql.exec("INSERT INTO budget VALUES(?,?) ON CONFLICT(day) DO UPDATE SET units=units+excluded.units WHERE units+excluded.units<=? RETURNING units",day,step,limit).toArray().length)return false;
      c.n=step;
    }
    c.n--;return true;
  }

  async upload(request) {
    const user = await this.userByKey(bearer(request));
    if (!user) return json({ error: "нет доступа" }, 401);
    const type = (request.headers.get("content-type") || "").split(";")[0];
    const ext = Object.hasOwn(IMAGE_TYPES, type) && IMAGE_TYPES[type];
    if (!ext) return json({ error: "формат не поддерживается" }, 415);
    const len = Number(request.headers.get("content-length") || 0);
    if (len > MAX_IMAGE) return json({ error: "файл больше 25 МБ" }, 413);
    const body = await request.arrayBuffer();
    if (body.byteLength > MAX_IMAGE) return json({ error: "файл больше 25 МБ" }, 413);
    if(!body.byteLength)return json({error:"Файл пуст"},400);
    const digest=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",body)),x=>x.toString(16).padStart(2,"0")).join("");
    const name=randomToken(24)+"."+ext;
    if(!this.reserve("upload",400))return json({error:"Пауза до завтра"},429);
    const used=this.sql.exec("SELECT COALESCE(SUM(size),0) AS n FROM files").one().n;
    if(used+body.byteLength>1900000000)return json({error:"Достигнут лимит вложений Zareg"},413);
    this.sql.exec("INSERT INTO files VALUES (?,?,?,?)","/media/"+name,user.id,body.byteLength,digest);
    try{await this.env.MEDIA.put(name, body, { httpMetadata: { contentType: type }, customMetadata: { by: user.id } });}catch(e){this.sql.exec("DELETE FROM files WHERE path=?","/media/"+name);throw e;}
    return json({ url: `/media/${name}` });
  }

  // ---------- WebSocket ----------

  // Можно ли этому человеку читать и писать в канал: группа или личный чат.
  canUse(user, channel) {
    const ch = String(channel || "");
    const dm = ch.match(/^dm:([0-9a-f]{12}):([0-9a-f]{12})$/);
    if (dm) {
      if (dm[1] >= dm[2] || (dm[1] !== user.id && dm[2] !== user.id)) return null;
      const other = dm[1] === user.id ? dm[2] : dm[1];
      if (!this.isFriend(user.id, other)) return null;
      return { id: ch, recipients: [dm[1], dm[2]] };
    }
    if (!/^g:[a-zA-Z0-9]{20}$/.test(ch)) return null;
    const members = this.members(ch);
    return members.includes(user.id) ? {id: ch, recipients: members} : null;
  }

  members(room) {
    return this.sql.exec("SELECT uid FROM participants WHERE room=?",room).toArray().map(r=>r.uid);
  }

  groupInfo(room){
    return this.sql.exec("SELECT owner,pic FROM group_info WHERE room=?",room).toArray()[0]||
      {owner:this.sql.exec("SELECT uid FROM participants WHERE room=? ORDER BY rowid LIMIT 1",room).toArray()[0]?.uid};
  }
  ownsPic(uid,path){
    return !path||(/^\/media\/[a-zA-Z0-9]{24}\.(webp|jpg|png|gif)$/.test(path)&&
      !!this.sql.exec("SELECT 1 FROM files WHERE uid=? AND path=? AND size<=524288",uid,path).toArray().length);
  }

  groupsFor(uid) {
    return this.sql.exec("SELECT g.id, g.title AS name, COALESCE((SELECT MAX(ts) FROM messages WHERE channel=g.id),g.created) AS ts FROM chat_groups g JOIN participants p ON p.room=g.id WHERE p.uid=? ORDER BY ts DESC",uid)
      .toArray().map(row=>({...row,kind:"group",members:this.members(row.id),...this.groupInfo(row.id)}));
  }

  refreshGroups(ids, creator, opened) {
    for (const id of ids) this.sendTo(id,()=>({t:"groups",groups:this.groupsFor(id),open:id===creator?opened:null}));
    this.broadcastUsers();
    this.broadcastPresence();
  }

  createGroup(user,m) {
    const title = String(m.name || "").replace(/\s+/g," ").trim();
    if (!title || title.length>48 || !Array.isArray(m.members) || m.members.length>15)
      throw Error("Укажи название и выбери до 15 друзей");
    const peers = [...new Set(m.members)];
    if (peers.length<2 || peers.some(id=>typeof id!=="string" || id===user.id || !this.isFriend(user.id,id) ||
      !this.sql.exec("SELECT key_hash FROM users WHERE id=?",id).toArray().some(r=>this.keys.has(r.key_hash))))
      throw Error("Выбери от 2 до 15 действующих друзей");
    const ids=[user.id,...peers], room="g:"+randomToken(20);
    this.ctx.storage.transactionSync(()=>{
      this.sql.exec("INSERT INTO chat_groups VALUES (?,?,?)",room,title,Date.now());
      this.sql.exec("INSERT INTO group_info VALUES(?,?,NULL)",room,user.id);
      for (const id of ids) this.sql.exec("INSERT INTO participants VALUES (?,?)",room,id);
    });
    this.refreshGroups(ids,user.id,room);
  }

  leaveGroup(user,room) {
    if (typeof room !== "string" || !room.startsWith("g:")) return;
    const ids=this.members(room);
    if (!ids.includes(user.id)) return;
    const info=this.groupInfo(room);
    this.sql.exec("DELETE FROM participants WHERE room=? AND uid=?",room,user.id);
    if(info.owner===user.id)this.sql.exec("UPDATE group_info SET owner=? WHERE room=?",ids.find(x=>x!==user.id)||"",room);
    this.endCalls(room);
    this.refreshGroups(ids);
  }

  endCalls(room) {
    for (const ws of this.sockets()) {
      const a=ws.deserializeAttachment();
      if (a.room!==room && a.scope!==room) continue;
      ws.serializeAttachment({...a,room:null,scope:null,session:null,tracks:[]});
      this.send(ws,{t:"call_ended",room});
    }
  }

  confirmWrite(ws,m,id) {
    // Reply only to this connection. The reference is never stored or broadcast.
    if(typeof m.ref==="string" && /^[a-z0-9-]{1,48}$/i.test(m.ref))this.send(ws,{t:"written",ref:m.ref,id});
  }

  deliver(ch,msg,except) {
    for (const ws of this.sockets()) {
      const a=ws.deserializeAttachment();
      if(ws===except || !ch.recipients.includes(a.user.id) || (ch.id.startsWith("g:") && !a.groups)) continue;
      this.send(ws,msg.message?.image ? {...msg,message:this.attachment(ws,msg.message)} : msg);
    }
  }

  myDms(userId) {
    return this.sql.exec(
      "SELECT channel, MAX(ts) AS ts FROM messages WHERE channel LIKE 'dm:%' AND instr(channel, ?) > 0 GROUP BY channel ORDER BY ts DESC",
      userId).toArray();
  }

  sockets() {
    return [...this.ctx.getWebSockets(), ...this.polls.values()].filter((ws) => ws.deserializeAttachment()?.user);
  }

  send(ws, msg) {
    try { ws.send(JSON.stringify(msg)); } catch {}
  }

  broadcast(msg, except) {
    const s = JSON.stringify(msg);
    for (const ws of this.sockets()) if (ws !== except) { try { ws.send(s); } catch {} }
  }

  // Связи человека: друзья (ok), входящие (in) и исходящие (out) заявки.
  relations(id) {
    const rel = new Map();
    for (const r of this.sql.exec("SELECT a, b, ok FROM friends WHERE a = ? OR b = ?", id, id).toArray()) {
      rel.set(r.a === id ? r.b : r.a, r.ok ? "friend" : r.a === id ? "out" : "in");
    }
    return rel;
  }

  isFriend(x, y) {
    return !!this.sql.exec("SELECT 1 FROM friends WHERE ok = 1 AND ((a = ? AND b = ?) OR (a = ? AND b = ?))", x, y, y, x).toArray()[0];
  }

  // Имена видны только контактам и участникам общих групп, поиск по точному нику.
  // но «в сети/не в сети», статус и личку — только у друзей. rel показывает дружбу.
  usersList(viewer) {
    const rel = viewer ? this.relations(viewer) : new Map();
    return this.sql.exec("SELECT id, COALESCE(display, name) AS name, handle, color, owner, last_seen, key_hash FROM users WHERE handle IS NOT NULL OR id = ? ORDER BY created", viewer || "").toArray()
      .filter(u=>u.id===viewer || rel.has(u.id) || this.sql.exec("SELECT 1 FROM participants p JOIN participants q ON p.room=q.room WHERE p.uid=? AND q.uid=? LIMIT 1",viewer,u.id).toArray().length)
      .map(({ key_hash, last_seen, ...u }) => {
        const r = u.id === viewer ? "me" : rel.get(u.id) || null;
        const card=this.sql.exec("SELECT bio,pic,banner,hidden FROM cards WHERE uid=?",u.id).toArray()[0];
        if(card?.hidden&&r!=="me")last_seen=null;
        return { ...u,...this.sql.exec("SELECT frame,badge FROM flair WHERE uid=?",u.id).toArray()[0],bio:card?.bio,pic:card?.pic,banner:card?.banner,hidden:r==="me"?card?.hidden:undefined, owner: !!u.owner, rel: r, last_seen: r === "friend" || r === "me" ? last_seen : null,
          gone: !!this.keys && !this.keys.has(key_hash) };
      });
  }

  broadcastUsers() {
    for (const ws of this.sockets()) this.send(ws, { t: "users", users: this.usersList(ws.deserializeAttachment().user.id) });
  }

  // Не-друзьям видно только то, что нужно для голосовой комнаты.
  presenceFor(viewer, all = this.presence()) {
    const rel = this.relations(viewer);
    const out = {};
    for (let [id, p] of Object.entries(all)) {
      const friend=id===viewer || rel.get(id)==="friend";
      const visible=p.room && this.canUse({id:viewer},p.room);
      if(!visible) {
        if(friend && (id===viewer||!this.sql.exec("SELECT hidden FROM cards WHERE uid=?",id).toArray()[0]?.hidden)) out[id]={room:null,session:null,tracks:[],status:p.status};
        continue;
      }
      out[id]={...p,status:friend?p.status:""};
      if(all[viewer]?.room!==p.room) {out[id].session=null; out[id].tracks=[];}
    }
    return out;
  }

  broadcastPresence(except) {
    const all = this.presence();
    for (const ws of this.sockets()) if (ws !== except) this.send(ws, { t: "presence", presence: this.presenceFor(ws.deserializeAttachment().user.id, all) });
  }

  sendTo(userId, build) {
    for (const ws of this.sockets()) if (ws.deserializeAttachment().user.id === userId) this.send(ws, build());
  }



  // Кто в сети, во что играет, в какой голосовой комнате и с какими дорожками.
  presence() {
    const map = {},statusByUser=new Map();
    for (const ws of this.sockets()) {
      const a = ws.deserializeAttachment();
      const prev = map[a.user.id];
      const status=statusByUser.get(a.user.id);
      if(!status || (a.statusAt||0)>=(status.statusAt||0))statusByUser.set(a.user.id,a);
      // У одного человека может быть два окна; голос берём из того, где он в комнате.
      if (!prev || (!prev.room && a.room)) {
        map[a.user.id] = { room: a.room || null, session: a.room ? a.session : null, tracks: a.room ? a.tracks || [] : [],
          muted: !!a.muted, deaf: !!a.deaf, screen: !!a.screen, status: a.status || "" };
      }
    }
    for(const [id,a] of statusByUser)map[id].status=a.status||"";
    return map;
  }

  expirePolls() {
    for(const ws of this.polls.values())if(Date.now()-ws.last>65000)ws.close(1001);
  }

  // Ephemeral socket adapter. No durable queues or credentials.
  async relay(request) {
    const reply=(data,status=200)=>Response.json(data,{status,headers:{"cache-control":"no-store"}});
    if(Number(request.headers.get("content-length"))>100000)return reply({},413);
    const raw=await request.text();
    if(raw.length>100000)return reply({},413);
    let req;
    try{req=JSON.parse(raw);}catch{return reply({},400);}
    if(!this.reserve("relay",45000))return reply({},429);
    this.expirePolls();
    if(req?.op==="open"){
      const key=bearer(request);
      if(!key||key.length>256)return reply({},401);
      if(this.polls.size>=100)return reply({},503);
      const sid=crypto.randomUUID()+crypto.randomUUID();
      const ws={
        last:Date.now(),data:{},queue:[],queued:0,
        deserializeAttachment(){return structuredClone(this.data);},
        serializeAttachment(a){this.data=structuredClone(a);},
        send(text){
          if(this.closed)return;
          const bytes=new TextEncoder().encode(text);
          if(this.queued+bytes.length>1500000||this.queue.length>500)return this.close(1013);
          // Base64 plus framing fits in 12 KiB, even for Cyrillic and emoji.
          for(let i=0;i<bytes.length;i+=9000){
            const piece=bytes.subarray(i,i+9000);
            this.queue.push({part:btoa(String.fromCharCode(...piece)),more:i+9000<bytes.length});
          }
          this.queued+=bytes.length;
          this.wake?.();
        },
        close:code=>{
          if(ws.closed)return;
          ws.closed=code;this.polls.delete(sid);ws.wake?.();this.left(ws);
        }
      };
      // Register before the asynchronous handshake so two overlapping opens
      // can see each other's authenticated session. Unauthenticated entries
      // are always filtered by sockets().
      this.polls.set(sid,ws);
      try {
        await this.webSocketMessage(ws,JSON.stringify({t:"hello",key,client:req.client,epoch:req.epoch,groups:true,privateMedia:true}));
      } catch(e) { ws.close(1011);throw e; }
      if(!ws.data.user||ws.closed){
        ws.close(1001);
        return reply({},ws.closed===4003?401:410);
      }
      return reply({sid});
    }
    const ws=this.polls.get(bearer(request));
    if(!ws)return reply({},410);
    if(req?.op==="close"){ws.close(1000);return reply({});}
    ws.last=Date.now();
    const keys=await this.keyFile();
    if(!keys.has(ws.data.loginHash)){ws.close(4003);return reply({},401);}
    if(req?.op==="send"&&typeof req.raw==="string"){
      await this.webSocketMessage(ws,req.raw);
      return reply({},ws.closed?410:200);
    }
    if(req?.op!=="poll"||ws.wake)return reply({},409);
    if(!ws.queue.length)await new Promise(resolve=>{
      const timer=setTimeout(()=>ws.wake?.(),21000);
      ws.wake=()=>{clearTimeout(timer);ws.wake=null;resolve();};
    });
    if(ws.closed)return reply({},ws.closed===4003?401:410);
    const packet=ws.queue.shift();
    if(packet)ws.queued-=atob(packet.part).length;
    return reply(packet||{});
  }

  async turnFor(uid) {
    if(!this.env.TURN_CONFIG)return [];
    const cached=this.turnCache.get(uid);
    if(cached?.until>Date.now())return cached.servers;
    this.turnCache.set(uid,{until:Date.now()+30000,servers:[]});
    try{
      const {id,secret}=JSON.parse(this.env.TURN_CONFIG);
      const r=await fetch("https://rtc.live.cloudflare.com/v1/turn/keys/"+id+"/credentials/generate-ice-servers",{
        method:"POST",headers:{Authorization:"Bearer "+secret,"Content-Type":"application/json"},
        body:JSON.stringify({ttl:14400}),signal:AbortSignal.timeout(4500)
      });
      if(!r.ok)return [];
      const data=await r.json();
      const servers=[].concat(data.iceServers||[]).flatMap(s=>{
        if(!s.username||!s.credential)return [];
        const urls=[].concat(s.urls||[]).filter(u=>/^turns?:turn\.cloudflare\.com:(443|5349|3478|80)(\?transport=(tcp|udp))?$/.test(u));
        return urls.length?[{urls,username:s.username,credential:s.credential}]:[];
      });
      if(servers.length)this.turnCache.set(uid,{until:Date.now()+600000,servers});
      return servers;
    }catch{return [];}
  }

  async webSocketMessage(ws, raw) {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    const a = ws.deserializeAttachment() || {};
    if (!a.user) {
      if (m.t !== "hello" || a.replaced) return ws.close(4001, "auth");
      const user = await this.userByKey(m.key);
      if (!user) { this.send(ws, { t: "error", fatal: true, error: "ключ не подходит" }); return ws.close(4003, "bad key"); }
      user.owner = !!user.owner;
      const loginHash=await sha256(m.key);
      // The editable text is not the game name or other device activity.
      // Keep it only on live sessions of its owner.
      const ownerSession=this.sockets().map(s=>s.deserializeAttachment())
        .find(s=>s.user.id===user.id && typeof s.profileText==="string");
      const profileText=ownerSession?.profileText;
      const client=typeof m.client==="string"&&/^[A-Za-z0-9_-]{1,64}$/.test(m.client)?m.client:null;
      const epoch=Number.isSafeInteger(m.epoch)&&m.epoch>0?m.epoch:0;
      // Retire only a previous transport of this window. A separate window
      // has its own random client ID, even when signed into the same account.
      if(client){
        const id=user.id+"/"+client, now=Date.now();
        // Keep only transient high-water marks. A delayed HTTPS open may
        // finish after the replacement has already closed.
        for(const [k,v] of this.latestConnections)if(v.until<=now)this.latestConnections.delete(k);
        if(epoch && this.latestConnections.get(id)?.epoch>=epoch){
          ws.serializeAttachment({user:null,replaced:true});
          return ws.close(4000,"outdated connection");
        }
        const stale=[];
        for(const old of this.sockets()){
          const prev=old.deserializeAttachment();
          if(old===ws||prev.user.id!==user.id||prev.client!==client)continue;
          if(epoch && prev.epoch>=epoch){
            ws.serializeAttachment({user:null,replaced:true});
            return ws.close(4000,"outdated connection");
          }
          stale.push(old);
        }
        if(epoch){
          if(this.latestConnections.size>=1024)this.latestConnections.delete(this.latestConnections.keys().next().value);
          this.latestConnections.set(id,{epoch,until:now+120000});
        }
        for(const old of stale){
          old.serializeAttachment({user:null,replaced:true});
          try{old.close(4000,"reconnected");}catch{}
        }
      }
      ws.serializeAttachment({ user, client, epoch, profileText, groups:m.groups===true, loginHash, privateMedia: m.privateMedia === true, room: null, session: null, tracks: [], status: "" });
      this.sql.exec("UPDATE users SET last_seen = ? WHERE id = ?", Date.now(), user.id);
      this.send(ws, { t: "ready", one:true, liquid:true, cardGuard:true, writeReceipt:true, statusReceipt:true, historyReceipt:true, profileText, me: user, users: this.usersList(user.id), channels: [], privateChats:true, groups:m.groups===true ? this.groupsFor(user.id) : [],
        presence: this.presenceFor(user.id), dms: this.myDms(user.id).filter((d) => this.isFriend(user.id, d.channel.split(":").find((x) => x !== "dm" && x !== user.id))), realtime: !!this.env.REALTIME_APP_SECRET && this.env.REALTIME_APP_ID !== "CHANGE-ME" });
      this.broadcastPresence(ws);
      if ((await this.ctx.storage.getAlarm()||Infinity)>Date.now()+60000) await this.ctx.storage.setAlarm(Date.now()+60000);
      return;
    }
    let user = a.user;
    try {
      const keys = await this.keyFile();
      Object.assign(a,ws.deserializeAttachment());
      if(!a.user)return;
      user=a.user;
      const entry = a.loginHash ? keys.get(a.loginHash) : [...keys].find(([h,k]) => !k.original_hash && h.slice(0,12) === user.id)?.[1];
      if (!entry) { ws.serializeAttachment({user:null}); return ws.close(4003, "revoked"); }
      user.owner = !!entry.admin;
      if (m.t === "ping") return this.send(ws, { t: "pong" });
      if (m.t === "profile") return this.profile(ws, a, m);
      if (!user.handle) return; // сначала имя и @ник
      switch (m.t) {
        case "create_group": if(a.groups) this.createGroup(user,m); return;
        case "leave_group": if(a.groups) this.leaveGroup(user,m.channel); return;
        case "find": {
          const h = String(m.handle || "").trim().replace(/^@/, "").toLowerCase();
          const u = this.sql.exec("SELECT id, COALESCE(display, name) AS name, handle, color FROM users WHERE handle = ?", h).toArray()[0];
          return this.send(ws, { t: "found", handle: h, user: u && u.id !== user.id ? u : null, self: u?.id === user.id });
        }
        case "friend": return this.friend(user, String(m.id || ""), m.action);
        case "plan": {
          if(m.cancel)this.sql.exec("DELETE FROM scheduled WHERE uid=? AND id=?",user.id,Number(m.cancel));
          if(m.due){
            if(!this.canUse(user,m.channel)||!Number.isSafeInteger(m.due)||m.due<Date.now()+5000||m.due>Date.now()+30*86400000||typeof m.text!=="string"||!m.text.trim()||m.text.length>4000)throw Error("Проверь чат, текст и дату в ближайшие 30 дней");
            if(this.sql.exec("SELECT count(*) n FROM scheduled WHERE uid=?",user.id).one().n>=20)throw Error("Уже запланировано 20 сообщений");
            this.sql.exec("INSERT INTO scheduled(uid,login,channel,body,due) VALUES(?,?,?,?,?)",user.id,a.loginHash,m.channel,m.text,m.due);
            const alarm=await this.ctx.storage.getAlarm();
            if(!alarm||alarm>m.due)await this.ctx.storage.setAlarm(m.due);
          }
          return this.send(ws,{t:"plan",list:this.sql.exec("SELECT id,channel,body,due FROM scheduled WHERE uid=? ORDER BY due",user.id).toArray()});
        }
        case "pins":{
          if(!this.canUse(user,m.channel))return;
          const rows=this.sql.exec("SELECT messages.* FROM pinned JOIN messages ON messages.id=pinned.mid WHERE pinned.channel=? AND messages.channel=? ORDER BY mid DESC LIMIT 100",m.channel,m.channel).toArray();
          return this.send(ws,{t:"pins",channel:m.channel,rows:rows.map(r=>this.attachment(ws,r))});
        }
        case "call_event":{
          if(!a.room||!this.canUse(user,a.room))return;
          const points=m.points;
          const ink=Array.isArray(points)&&points.length>=4&&points.length<=160&&points.length%2===0&&points.every(v=>Number.isFinite(v)&&v>=0&&v<=1);
          const sound=typeof m.sound==="string"&&/^data:audio\/(mpeg|webm|wav|ogg);base64,[A-Za-z0-9+/=]+$/.test(m.sound)&&m.sound.length<48000;
          if(!ink&&!sound&&!["pop","bell","win","clear"].includes(m.effect))return;
          this.fxTimes??=new Map();
          const key=user.id+(ink?"ink":"sound"),now=Date.now();
          if(now-(this.fxTimes.get(key)||0)<(ink?130:2200))return;
          this.fxTimes.set(key,now);
          for(const peer of this.sockets()){
            const other=peer.deserializeAttachment();
            if(ws!==peer&&other.room===a.room&&this.canUse(other.user,a.room))
              this.send(peer,{t:"call_event",room:a.room,from:user.id,target:String(m.target||"").slice(0,12),points:ink?points:null,sound:sound?m.sound:null,effect:String(m.effect||"").slice(0,10)});
          }
          return;
        }
        case "card":{
          // A card edit must not restore stale privacy or artwork from another window.
          // Read/compare/write synchronously in this Durable Object, with no RPC in between.
          if(!m.expected && !m.hidden && this.sql.exec("SELECT hidden FROM cards WHERE uid=?",user.id).toArray()[0]?.hidden){
            // A legacy full-card update cannot prove an intent to unhide.
            this.send(ws,{t:"error",error:"Видимость не изменена. Обнови клиент и открой профиль заново."});
            return this.send(ws,{t:"users",users:this.usersList(user.id)});
          }
          if(m.expected){
            const current=this.sql.exec(`SELECT u.color,c.bio,c.pic,c.banner,c.hidden,f.frame,f.badge
              FROM users u LEFT JOIN cards c ON c.uid=u.id LEFT JOIN flair f ON f.uid=u.id
              WHERE u.id=?`,user.id).toArray()[0];
            const changed=!current || !!current.hidden!==!!m.expected.hidden ||
              String(current.color).toLowerCase()!==String(m.expected.color).toLowerCase() ||
              ["bio","pic","banner","frame","badge"].some(k=>(current[k]||"")!==(m.expected[k]||""));
            if(changed){
              this.send(ws,{t:"card_conflict"});
              return this.send(ws,{t:"users",users:this.usersList(user.id)});
            }
          }
          if(!this.ownsPic(user.id,m.pic)||!this.ownsPic(user.id,m.banner)||!/^#[0-9a-f]{6}$/i.test(m.color))return;
          this.sql.exec("INSERT OR REPLACE INTO cards VALUES(?,?,?,?,?)",user.id,String(m.bio||"").slice(0,160),m.pic||null,m.banner||null,+!!m.hidden);
          this.sql.exec("UPDATE users SET color=? WHERE id=?",m.color,user.id);
          this.sql.exec("INSERT OR REPLACE INTO flair VALUES(?,?,?)",user.id,["glow","orbit","ice"].includes(m.frame)?m.frame:"",["🎧","🎮","✨","🌙","🔥","🐾"].includes(m.badge)?m.badge:"");
          this.broadcastUsers();return this.broadcastPresence();
        }
        case "manage":{
          const room=m.channel;
          if(!room?.startsWith("g:")||!this.canUse(user,room)||this.groupInfo(room).owner!==user.id)return;
          const ids=this.members(room);
          if(m.add && ids.length<16 && !ids.includes(m.add)&&this.isFriend(user.id,m.add)){
            this.sql.exec("INSERT INTO participants VALUES (?,?)",room,m.add);ids.push(m.add);
          }else if(m.remove && m.remove!==user.id && ids.includes(m.remove)){
            this.sql.exec("DELETE FROM participants WHERE room=? AND uid=?",room,m.remove);this.endCalls(room);
          }else if(m.pic && this.ownsPic(user.id,m.pic)){
            this.sql.exec("INSERT OR REPLACE INTO group_info VALUES(?,?,?)",room,user.id,m.pic);
          }else return;
          return this.refreshGroups(ids);
        }
        case "seen":{
          const ch=this.canUse(user,m.channel);
          if(!ch||!Number.isSafeInteger(m.id)||!this.sql.exec("SELECT 1 FROM messages WHERE channel=? AND id=?",ch.id,m.id).toArray().length)return;
          if(this.sql.exec("INSERT INTO receipts VALUES(?,?,?) ON CONFLICT(channel,uid) DO UPDATE SET seen=excluded.seen WHERE seen<excluded.seen RETURNING seen",ch.id,user.id,m.id).toArray().length)
            this.deliver(ch,{t:"seen",channel:ch.id,id:m.id,uid:user.id});
          return;
        }
        case "change":{
          if(!Number.isSafeInteger(m.id))return;
          const row=this.sql.exec("SELECT * FROM messages WHERE id=?",m.id).toArray()[0];
          const ch=row&&this.canUse(user,row.channel);
          if(!ch)return;
          const extra=JSON.parse(row.extra||"{}");
          if(m.action==="edit" && row.user_id===user.id && typeof m.text==="string"&&m.text.trim()){
            row.text=m.text.slice(0,4000);extra.edited=true;
          }else if(m.action==="pin"){
            extra.pin=!extra.pin;
            if(extra.pin)this.sql.exec("INSERT OR REPLACE INTO pinned VALUES(?,?)",row.channel,row.id);
            else this.sql.exec("DELETE FROM pinned WHERE mid=?",row.id);
          }else if(m.action==="vote"&&extra.poll&&Number.isInteger(m.index)&&extra.poll.options[m.index]){
            extra.poll.votes[user.id]=m.index;
          }else if(m.action==="attend"&&extra.lobby){
            const set=new Set(extra.lobby);if(set.has(user.id))set.delete(user.id);else set.add(user.id);
            extra.lobby=[...set];
          }
          else if(m.action==="react"&&["❤️","😂","👍","🔥","😮","😢","👏","💯"].includes(m.value)){
            extra.reactions??={};
            if(extra.reactions[user.id]===m.value)delete extra.reactions[user.id];else extra.reactions[user.id]=m.value;
          }else return;
          row.extra=JSON.stringify(extra);
          this.sql.exec("UPDATE messages SET text=?,extra=? WHERE id=?",row.text,row.extra,row.id);
          this.deliver(ch,{t:"changed",message:row});
          if(m.action==="edit")this.confirmWrite(ws,m,row.id);
          return;
        }
        case "history": {
          if (!this.canUse(user, m.channel)) return;
          const before = Number(m.before) || Number.MAX_SAFE_INTEGER;
          const rows = this.sql.exec(
            "SELECT id, channel, user_id, text, image, ts, extra FROM messages WHERE channel = ? AND id < ? ORDER BY id DESC LIMIT 50",
            String(m.channel), before).toArray().reverse();
          return this.send(ws, { t: "history", channel: m.channel, ref:typeof m.ref==="string"?m.ref.slice(0,48):undefined, seen:this.sql.exec("SELECT uid,seen FROM receipts WHERE channel=?",m.channel).toArray(), messages: rows.map(row => this.attachment(ws, row)), more: rows.length === 50 });
        }
        case "search": {
          const q = String(m.q || "").trim().slice(0, 64);
          if (!q) return;
          const rows = this.sql.exec(
            "SELECT id, channel, user_id, text, image, ts, extra FROM messages WHERE text LIKE ? ESCAPE '\\' AND ((channel LIKE 'dm:%' AND instr(channel, ?) > 0 AND EXISTS (SELECT 1 FROM friends WHERE ok=1 AND channel = 'dm:' || min(a,b) || ':' || max(a,b))) OR channel IN (SELECT room FROM participants WHERE uid=?)) ORDER BY id DESC LIMIT 50",
            "%" + q.replace(/[\\%_]/g, (c) => "\\" + c) + "%", user.id,user.id).toArray();
          return this.send(ws, { t: "search", q, messages: rows.filter(row => this.canUse(user, row.channel)).map(row => this.attachment(ws, row)) });
        }
        case "send": {
          let ch = this.canUse(user, m.channel);
          if (!ch) return;
          const text = String(m.text || "").slice(0, 4000);
          const image = typeof m.image === "string" && /^\/media\/[A-Za-z0-9]{24}\.(png|jpg|webp|gif|opus|webm|mp4|bin)$/.test(m.image) ? m.image : null;
          if (!text.trim() && !image) return;
          if (image) {
            const meta = await this.env.MEDIA.head(image.slice(7));
            if (meta?.customMetadata?.by !== user.id || !(ch=this.canUse(user, ch.id))) return;
          }
          const ts = Date.now();
          const reply=Number.isSafeInteger(m.reply)&&this.sql.exec("SELECT 1 FROM messages WHERE channel=? AND id=?",ch.id,m.reply).toArray().length?m.reply:null;
          const poll=Array.isArray(m.options)&&m.options.length>=2&&m.options.length<=8&&m.options.every(t=>typeof t==="string"&&t.trim()&&t.length<=70)?{options:m.options,votes:{}}:null;
          const extra=JSON.stringify({poll,lobby:m.lobby?[user.id]:null,circle:!!m.circle&&!!image?.endsWith(".webm"),reply,sticker:!!m.sticker,file:image?String(m.file||"").slice(0,100):"",forward:!!m.forward});
          const id=this.sql.exec("INSERT INTO messages (channel,user_id,text,image,ts,extra) VALUES(?,?,?,?,?,?) RETURNING id",ch.id,user.id,text,image,ts,extra).one().id;
          this.deliver(ch, { t: "msg", message: { id, channel: ch.id, user_id: user.id, text, image, ts, extra } });
          this.confirmWrite(ws,m,id);
          return;
        }
        case "delete_msg": {
          const row = this.sql.exec("SELECT user_id, channel FROM messages WHERE id = ?", Number(m.id)).toArray()[0];
          if (!row) return;
          const ch = this.canUse(user, row.channel);
          if (!ch || row.user_id !== user.id) return;
          this.sql.exec("DELETE FROM pinned WHERE mid=?",Number(m.id));
          this.sql.exec("DELETE FROM messages WHERE id = ?", Number(m.id));
          return this.deliver(ch, { t: "msg_deleted", id: Number(m.id) });
        }
        case "typing": {
          const ch = this.canUse(user, m.channel);
          return ch && this.deliver(ch, { t: "typing", user: user.id, channel: ch.id }, ws);
        }
        case "status": {
          const clean=s=>String(s||"").slice(0,60).replace(/[\uD800-\uDBFF]$/,"");
          const text=typeof m.profileText==="string"?clean(m.profileText):undefined;
          if(text!==undefined && a.profileText!==undefined && a.profileText!==text && m.setProfileText!==true){
            return this.send(ws,{t:"own_status",profileText:a.profileText});
          }
          a.status=clean(m.status);
          a.statusAt=Date.now();
          for(const other of this.sockets()){
            const current=other.deserializeAttachment();
            if(current.user.id!==user.id)continue;
            other.serializeAttachment({...current,status:a.status,statusAt:a.statusAt,profileText:text??current.profileText});
            if(other!==ws && text!==undefined && current.profileText!==text)
              this.send(other,{t:"own_status",profileText:text});
          }
          if(m.setProfileText===true && typeof m.ref==="string" && /^[A-Za-z0-9-]{1,48}$/.test(m.ref)){
            this.send(ws,{t:"status_written",ref:m.ref});
          }
          return this.broadcastPresence();
        }
        case "voice": {
          // Состояние голоса: комната, сессия SFU, опубликованные дорожки, микрофон, экран.
          const room = m.room ? String(m.room) : null;
          if (room && (!this.canUse(user,room) || a.scope!==room)) return this.send(ws,{t:"call_ended",room});
          if (room && (!a.session || m.session !== a.session)) {
            return this.send(ws, { t: "error", error: "сессия голоса не совпадает" });
          }
          if (room && a.room && room !== a.room) return;
          if (!room) {a.session = null; a.scope=null;}
          a.room = room;
          a.tracks = room && Array.isArray(m.tracks)
            ? m.tracks.slice(0, 6).map((t) => ({ name: String(t.name).slice(0, 64), kind: t.kind === "video" ? "video" : "audio", role: String(t.role || "mic").slice(0, 12) }))
            : [];
          a.muted = !!m.muted; a.deaf = !!m.deaf; a.screen = !!m.screen;
          ws.serializeAttachment(a);
          return this.broadcastPresence();
        }
        case "rtc":
          return this.send(ws, { t: "rtc", id: m.id, ...(await this.rtc(ws, a, m)) });
      }
    } catch (e) {
      this.send(ws, { t: "error", error: String(e?.message || e) });
    }
  }

  // Имя и @ник: выбираются при первом входе, потом меняются в настройках.
  profile(ws, a, m) {
    const name = String(m.name || "").replace(/\s+/g, " ").trim().slice(0, 24);
    const handle = String(m.handle || "").trim().replace(/^@/, "").toLowerCase();
    const fail = (error) => this.send(ws, { t: "profile", ok: false, error });
    if (name.length < 2) return fail("Имя слишком короткое");
    if (!/^[a-z0-9_.]{3,20}$/.test(handle)) return fail("Ник: 3–20 знаков, латиница, цифры, _ или точка");
    const taken = this.sql.exec("SELECT id FROM users WHERE handle = ? AND id != ?", handle, a.user.id).toArray()[0];
    if (taken) return fail("Этот ник уже занят");
    this.sql.exec("UPDATE users SET display = ?, handle = ? WHERE id = ?", name, handle, a.user.id);
    for (const s of this.sockets()) {
      const x = s.deserializeAttachment();
      if (x.user.id === a.user.id) { x.user.name = name; x.user.handle = handle; s.serializeAttachment(x); }
    }
    this.send(ws, { t: "profile", ok: true, me: { ...a.user, name, handle } });
    this.broadcastUsers();
    this.broadcastPresence();
  }

  // Заявки в друзья: add (заявка или принять встречную), accept, remove (отменить, отклонить, удалить).
  friend(user, other, action) {
    if (other === user.id || !this.sql.exec("SELECT 1 FROM users WHERE id = ? AND handle IS NOT NULL", other).toArray()[0]) return;
    const row = this.sql.exec("SELECT a, b, ok FROM friends WHERE (a = ? AND b = ?) OR (a = ? AND b = ?)", user.id, other, other, user.id).toArray()[0];
    if (action === "add" || action === "accept") {
      if (!row) {
        if (action === "accept") return;
        this.sql.exec("INSERT INTO friends (a, b, ok, ts) VALUES (?, ?, 0, ?)", user.id, other, Date.now());
      } else if (!row.ok && row.b === user.id) {
        this.sql.exec("UPDATE friends SET ok = 1, ts = ? WHERE a = ? AND b = ?", Date.now(), row.a, row.b);
      } else return;
    } else if (action === "remove") {
      if (!row) return;
      this.sql.exec("DELETE FROM friends WHERE a = ? AND b = ?", row.a, row.b);
      if(row.ok) this.endCalls("dm:"+[user.id,other].sort().join(":"));
    } else return;
    const all = this.presence();
    for (const id of [user.id, other]) {
      this.sendTo(id, () => ({ t: "users", users: this.usersList(id) }));
      this.sendTo(id, () => ({ t: "presence", presence: this.presenceFor(id, all) }));
    }
    if (action === "add" && !row) this.sendTo(other, () => ({ t: "friend_request", from: user.id }));
  }

  // Прокси к Realtime SFU. Клиент работает только со своей сессией.
  async rtc(ws, a, m) {
    if (!this.env.REALTIME_APP_SECRET || this.env.REALTIME_APP_ID === "CHANGE-ME") return { error: "голос ещё не настроен на сервере" };
    const base = `${RTC}/${this.env.REALTIME_APP_ID}`;
    const call = async (method, path, body) => {
      const r = await fetch(base + path, {
        method,
        headers: { authorization: `Bearer ${this.env.REALTIME_APP_SECRET}`, "content-type": "application/json" },
        body: body ? JSON.stringify(body) : undefined,
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok || data.errorCode) return { error: data.errorDescription || data.errorCode || `SFU ${r.status}` };
      return { body: data };
    };
    if (m.op === "session") {
      if (typeof m.room!=="string" || !this.canUse(a.user,m.room) || a.room) return {error:"Нет доступа к звонку"};
      const [res,servers] = await Promise.all([call("POST", "/sessions/new"),m.body?.turn===true?this.turnFor(a.user.id):[]]);
      if(res.body && m.body?.turn===true)res.body.iceServers=servers;
      const current=ws.deserializeAttachment();
      if(!current?.user || current.user.id!==a.user.id || !this.canUse(a.user,m.room)) return {error:"Звонок завершён"};
      a={...current,scope:m.room};
      if (res.body) { a.room = null; a.tracks = []; a.session = res.body.sessionId; ws.serializeAttachment(a); }
      return res;
    }
    if (!a.session || !a.scope || !this.canUse(a.user,a.scope)) return { error: "нет сессии" };
    const s = `/sessions/${a.session}`;
    const body = m.body || {};
    switch (m.op) {
      case "push": // свои дорожки: только location local
        if (!Array.isArray(body.tracks) || body.tracks.some((t) => t.location !== "local")) return { error: "плохой запрос" };
        return call("POST", `${s}/tracks/new`, { sessionDescription: body.sessionDescription, tracks: body.tracks });
      case "pull": { // чужие дорожки: только из сессий тех, кто сейчас в голосе
        const live = Object.values(this.presence()).filter(p => a.room && a.room===a.scope && p.room === a.room && p.session && p.session !== a.session);
        if (!Array.isArray(body.tracks) || body.tracks.some((t) => t.location !== "remote" || !live.some(p => p.session === t.sessionId && p.tracks.some(tr => tr.name === t.trackName)))) return { error: "дорожка недоступна" };
        return call("POST", `${s}/tracks/new`, { tracks: body.tracks });
      }
      case "renegotiate":
        return call("PUT", `${s}/renegotiate`, { sessionDescription: body.sessionDescription });
      case "close":
        return call("PUT", `${s}/tracks/close`, { tracks: body.tracks, sessionDescription: body.sessionDescription, force: !!body.force });
    }
    return { error: "неизвестная операция" };
  }

  async webSocketClose(ws) {
    // Acknowledge a client close even when it happens before authentication.
    // The runtime may already have sent the reply.
    try { ws.close(1000, ""); } catch {}
    this.left(ws);
  }

  async webSocketError(ws) {
    this.left(ws);
  }

  left(ws) {
    const a = ws.deserializeAttachment();
    if (!a?.user) return;
    ws.serializeAttachment({ user: null });
    this.sql.exec("UPDATE users SET last_seen = ? WHERE id = ?", Date.now(), a.user.id);
    this.broadcastPresence();
  }
}