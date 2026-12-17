// Bonfire: сервер голосового чата для своей компании.
// Worker принимает запросы и передаёт их в один Durable Object «Hub», где живут
// пользователи, каналы, история сообщений, кто в сети и кто в какой голосовой комнате.
// Голос и экран идут через Cloudflare Realtime (SFU); Hub только проксирует вызовы его API,
// чтобы секрет приложения не попадал в клиент.
// Вход только по личным ключам. Ключи выдаёт владелец в меню fotw-publish (пункт 8),
// они лежат в бакете игры как SHA-256 в _admin/bonfire-keys.json. Открытой регистрации нет.

import { DurableObject } from "cloudflare:workers";

const RTC = "https://rtc.live.cloudflare.com/v1/apps";
const KEYS_FILE = "_admin/bonfire-keys.json";
const KEYS_TTL = 30_000;
const MAX_IMAGE = 8 * 1024 * 1024;
const IMAGE_TYPES = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" };
const COLORS = ["#8FB8E8", "#C9A2E6", "#E6C27A", "#9AD0B0", "#F0A07A", "#E89AB8", "#A8C66C", "#7FC8D6"];
const DEFAULT_TEXT = ["общий", "скрины-и-клипы", "во-что-играем"];
const DEFAULT_VOICE = ["У костра", "Тихая палатка", "Рейд / игра"];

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
          "access-control-allow-headers": "authorization, content-type",
        },
      });
    }
    // Картинки отдаются по длинному случайному имени, чтобы их можно было показать в <img>.
    if (url.pathname.startsWith("/media/") && request.method === "GET") {
      const name = url.pathname.slice(7);
      if (!/^[A-Za-z0-9]{24}\.(png|jpg|webp|gif)$/.test(name)) return new Response("not found", { status: 404 });
      const obj = await env.MEDIA.get(name);
      if (!obj) return new Response("not found", { status: 404 });
      return new Response(obj.body, {
        headers: {
          "content-type": obj.httpMetadata?.contentType || "application/octet-stream",
          "cache-control": "public, max-age=31536000, immutable",
          "access-control-allow-origin": "*",
        },
      });
    }
    if (url.pathname === "/" || url.pathname === "/health") {
      return json({ app: "bonfire", ok: true, realtime: env.REALTIME_APP_ID !== "CHANGE-ME" && !!env.REALTIME_APP_SECRET });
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
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, name TEXT NOT NULL, key_hash TEXT UNIQUE NOT NULL,
        color TEXT NOT NULL, owner INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL, last_seen INTEGER);
      CREATE TABLE IF NOT EXISTS channels (id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, pos INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, channel TEXT NOT NULL,
        user_id TEXT NOT NULL, text TEXT NOT NULL, image TEXT, ts INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS messages_channel ON messages(channel, id);
    `);
    if (this.sql.exec("SELECT COUNT(*) AS n FROM channels").one().n === 0) {
      DEFAULT_TEXT.forEach((n, i) => this.sql.exec("INSERT INTO channels VALUES (?, 'text', ?, ?)", `t${i + 1}`, n, i));
      DEFAULT_VOICE.forEach((n, i) => this.sql.exec("INSERT INTO channels VALUES (?, 'voice', ?, ?)", `v${i + 1}`, n, i));
    }
  }

  // ---------- HTTP ----------

  async fetch(request) {
    const url = new URL(request.url);
    try {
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
    this.keys = keys;
    this.keysAt = Date.now();
    this.syncUsers(keys);
    return keys;
  }

  // Таблица users повторяет файл ключей: имя, админ, цвет и когда был в сети.
  syncUsers(keys) {
    const known = new Set(this.sql.exec("SELECT key_hash FROM users").toArray().map((r) => r.key_hash));
    let changed = false;
    for (const [hash, k] of keys) {
      const name = String(k.name).slice(0, 24);
      if (!known.has(hash)) {
        const n = this.sql.exec("SELECT COUNT(*) AS n FROM users").one().n;
        this.sql.exec("INSERT INTO users (id, name, key_hash, color, owner, created) VALUES (?, ?, ?, ?, ?, ?)",
          hash.slice(0, 12), name, hash, COLORS[n % COLORS.length], k.admin ? 1 : 0, Date.now());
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
    if (changed && this.ctx.getWebSockets().length) this.broadcast({ t: "users", users: this.usersList() });
  }

  async userByKey(key) {
    if (!key || !/^bf-[0-9a-f]{48}$/.test(key)) return null;
    const hash = await sha256(key);
    let keys = await this.keyFile();
    if (!keys.has(hash)) keys = await this.keyFile(true); // ключ могли выдать только что
    if (!keys.has(hash)) return null;
    return this.sql.exec("SELECT id, name, color, owner FROM users WHERE key_hash = ?", hash).toArray()[0] || null;
  }

  // Раз в минуту, пока кто-то в сети: отключаем тех, чей ключ отозвали.
  async alarm() {
    const sockets = this.sockets();
    if (!sockets.length) return;
    const keys = await this.keyFile(true);
    const ids = new Set([...keys.keys()].map((h) => h.slice(0, 12)));
    for (const ws of sockets) {
      const a = ws.deserializeAttachment();
      if (!ids.has(a.user.id)) {
        this.send(ws, { t: "error", fatal: true, error: "ключ отозван" });
        ws.serializeAttachment({ user: null });
        ws.close(4003, "revoked");
      }
    }
    this.broadcast({ t: "presence", presence: this.presence() });
    await this.ctx.storage.setAlarm(Date.now() + 60_000);
  }

  async upload(request) {
    const user = await this.userByKey(bearer(request));
    if (!user) return json({ error: "нет доступа" }, 401);
    const type = (request.headers.get("content-type") || "").split(";")[0];
    const ext = IMAGE_TYPES[type];
    if (!ext) return json({ error: "можно только png, jpg, webp или gif" }, 415);
    const len = Number(request.headers.get("content-length") || 0);
    if (len > MAX_IMAGE) return json({ error: "картинка больше 8 МБ" }, 413);
    const body = await request.arrayBuffer();
    if (body.byteLength > MAX_IMAGE) return json({ error: "картинка больше 8 МБ" }, 413);
    const name = `${randomToken(24)}.${ext}`;
    await this.env.MEDIA.put(name, body, { httpMetadata: { contentType: type }, customMetadata: { by: user.id } });
    return json({ url: `/media/${name}` });
  }

  // ---------- WebSocket ----------

  // Можно ли этому человеку читать и писать в канал: общий текстовый или свой личный чат.
  canUse(user, channel) {
    const ch = String(channel || "");
    const dm = ch.match(/^dm:([0-9a-f]{12}):([0-9a-f]{12})$/);
    if (dm) {
      if (dm[1] >= dm[2] || (dm[1] !== user.id && dm[2] !== user.id)) return null;
      const other = dm[1] === user.id ? dm[2] : dm[1];
      if (!this.sql.exec("SELECT id FROM users WHERE id = ?", other).toArray()[0]) return null;
      return { id: ch, dm: [dm[1], dm[2]] };
    }
    const row = this.sql.exec("SELECT id FROM channels WHERE id = ? AND kind = 'text'", ch).toArray()[0];
    return row ? { id: row.id, dm: null } : null;
  }

  // Сообщение личного чата получают только двое.
  deliver(ch, msg, except) {
    if (!ch.dm) return this.broadcast(msg, except);
    const s = JSON.stringify(msg);
    for (const ws of this.sockets()) {
      if (ws !== except && ch.dm.includes(ws.deserializeAttachment().user.id)) { try { ws.send(s); } catch {} }
    }
  }

  myDms(userId) {
    return this.sql.exec(
      "SELECT channel, MAX(ts) AS ts FROM messages WHERE channel LIKE 'dm:%' AND instr(channel, ?) > 0 GROUP BY channel ORDER BY ts DESC",
      userId).toArray();
  }

  sockets() {
    return this.ctx.getWebSockets().filter((ws) => ws.deserializeAttachment()?.user);
  }

  send(ws, msg) {
    try { ws.send(JSON.stringify(msg)); } catch {}
  }

  broadcast(msg, except) {
    const s = JSON.stringify(msg);
    for (const ws of this.sockets()) if (ws !== except) { try { ws.send(s); } catch {} }
  }

  usersList() {
    return this.sql.exec("SELECT id, name, color, owner, last_seen, key_hash FROM users ORDER BY created").toArray()
      .map(({ key_hash, ...u }) => ({ ...u, owner: !!u.owner, gone: !!this.keys && !this.keys.has(key_hash) }));
  }

  channelsList() {
    return this.sql.exec("SELECT id, kind, name FROM channels ORDER BY kind, pos").toArray();
  }

  // Кто в сети, во что играет, в какой голосовой комнате и с какими дорожками.
  presence() {
    const map = {};
    for (const ws of this.sockets()) {
      const a = ws.deserializeAttachment();
      const prev = map[a.user.id];
      // У одного человека может быть два окна; голос берём из того, где он в комнате.
      if (!prev || (!prev.room && a.room)) {
        map[a.user.id] = { room: a.room || null, session: a.room ? a.session : null, tracks: a.room ? a.tracks || [] : [],
          muted: !!a.muted, deaf: !!a.deaf, screen: !!a.screen, status: a.status || "" };
      }
    }
    return map;
  }

  async webSocketMessage(ws, raw) {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    const a = ws.deserializeAttachment() || {};
    if (!a.user) {
      if (m.t !== "hello") return ws.close(4001, "auth");
      const user = await this.userByKey(m.key);
      if (!user) { this.send(ws, { t: "error", fatal: true, error: "ключ не подходит" }); return ws.close(4003, "bad key"); }
      user.owner = !!user.owner;
      ws.serializeAttachment({ user, room: null, session: null, tracks: [], status: "" });
      this.sql.exec("UPDATE users SET last_seen = ? WHERE id = ?", Date.now(), user.id);
      this.send(ws, { t: "ready", me: user, users: this.usersList(), channels: this.channelsList(),
        presence: this.presence(), dms: this.myDms(user.id), realtime: !!this.env.REALTIME_APP_SECRET && this.env.REALTIME_APP_ID !== "CHANGE-ME" });
      this.broadcast({ t: "presence", presence: this.presence() }, ws);
      if (!(await this.ctx.storage.getAlarm())) await this.ctx.storage.setAlarm(Date.now() + 60_000);
      return;
    }
    const user = a.user;
    try {
      switch (m.t) {
        case "ping": return this.send(ws, { t: "pong" });
        case "history": {
          if (!this.canUse(user, m.channel)) return;
          const before = Number(m.before) || Number.MAX_SAFE_INTEGER;
          const rows = this.sql.exec(
            "SELECT id, channel, user_id, text, image, ts FROM messages WHERE channel = ? AND id < ? ORDER BY id DESC LIMIT 50",
            String(m.channel), before).toArray().reverse();
          return this.send(ws, { t: "history", channel: m.channel, messages: rows, more: rows.length === 50 });
        }
        case "search": {
          const q = String(m.q || "").trim().slice(0, 64);
          if (!q) return;
          const rows = this.sql.exec(
            "SELECT id, channel, user_id, text, image, ts FROM messages WHERE text LIKE ? ESCAPE '\\' AND (channel NOT LIKE 'dm:%' OR instr(channel, ?) > 0) ORDER BY id DESC LIMIT 50",
            "%" + q.replace(/[\\%_]/g, (c) => "\\" + c) + "%", user.id).toArray();
          return this.send(ws, { t: "search", q, messages: rows });
        }
        case "send": {
          const ch = this.canUse(user, m.channel);
          if (!ch) return;
          const text = String(m.text || "").slice(0, 4000);
          const image = typeof m.image === "string" && /^\/media\/[A-Za-z0-9]{24}\.(png|jpg|webp|gif)$/.test(m.image) ? m.image : null;
          if (!text.trim() && !image) return;
          const ts = Date.now();
          const id = this.sql.exec("INSERT INTO messages (channel, user_id, text, image, ts) VALUES (?, ?, ?, ?, ?) RETURNING id",
            ch.id, user.id, text, image, ts).one().id;
          return this.deliver(ch, { t: "msg", message: { id, channel: ch.id, user_id: user.id, text, image, ts } });
        }
        case "delete_msg": {
          const row = this.sql.exec("SELECT user_id, channel FROM messages WHERE id = ?", Number(m.id)).toArray()[0];
          if (!row) return;
          const ch = this.canUse(user, row.channel);
          // Чужое в общих каналах может удалить админ; в личном чате каждый удаляет только своё.
          if (!ch || (row.user_id !== user.id && (!user.owner || ch.dm))) return;
          this.sql.exec("DELETE FROM messages WHERE id = ?", Number(m.id));
          return this.deliver(ch, { t: "msg_deleted", id: Number(m.id) });
        }
        case "typing": {
          const ch = this.canUse(user, m.channel);
          return ch && this.deliver(ch, { t: "typing", user: user.id, channel: ch.id }, ws);
        }
        case "status":
          a.status = String(m.status || "").slice(0, 60);
          ws.serializeAttachment(a);
          return this.broadcast({ t: "presence", presence: this.presence() });
        case "voice": {
          // Состояние голоса: комната, сессия SFU, опубликованные дорожки, микрофон, экран.
          const room = m.room ? String(m.room) : null;
          if (room && !this.sql.exec("SELECT id FROM channels WHERE id = ? AND kind = 'voice'", room).toArray()[0]) return;
          if (room && (!a.session || m.session !== a.session)) {
            return this.send(ws, { t: "error", error: "сессия голоса не совпадает" });
          }
          a.room = room;
          a.tracks = room && Array.isArray(m.tracks)
            ? m.tracks.slice(0, 6).map((t) => ({ name: String(t.name).slice(0, 64), kind: t.kind === "video" ? "video" : "audio", role: String(t.role || "mic").slice(0, 12) }))
            : [];
          a.muted = !!m.muted; a.deaf = !!m.deaf; a.screen = !!m.screen;
          ws.serializeAttachment(a);
          return this.broadcast({ t: "presence", presence: this.presence() });
        }
        case "rtc":
          return this.send(ws, { t: "rtc", id: m.id, ...(await this.rtc(ws, a, m)) });
        case "add_channel": {
          if (!user.owner) return;
          const kind = m.kind === "voice" ? "voice" : "text";
          const name = String(m.name || "").trim().slice(0, 32);
          if (!name) return;
          const pos = this.sql.exec("SELECT COALESCE(MAX(pos), -1) + 1 AS p FROM channels WHERE kind = ?", kind).one().p;
          this.sql.exec("INSERT INTO channels VALUES (?, ?, ?, ?)", (kind === "voice" ? "v" : "t") + randomToken(6), kind, name, pos);
          return this.broadcast({ t: "channels", channels: this.channelsList() });
        }
        case "remove_channel": {
          if (!user.owner) return;
          if (this.sql.exec("SELECT COUNT(*) AS n FROM channels").one().n <= 2) return;
          this.sql.exec("DELETE FROM channels WHERE id = ?", String(m.id));
          this.sql.exec("DELETE FROM messages WHERE channel = ?", String(m.id));
          return this.broadcast({ t: "channels", channels: this.channelsList() });
        }
      }
    } catch (e) {
      this.send(ws, { t: "error", error: String(e?.message || e) });
    }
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
      const res = await call("POST", "/sessions/new");
      if (res.body) { a.session = res.body.sessionId; ws.serializeAttachment(a); }
      return res;
    }
    if (!a.session) return { error: "нет сессии" };
    const s = `/sessions/${a.session}`;
    const body = m.body || {};
    switch (m.op) {
      case "push": // свои дорожки: только location local
        if (!Array.isArray(body.tracks) || body.tracks.some((t) => t.location !== "local")) return { error: "плохой запрос" };
        return call("POST", `${s}/tracks/new`, { sessionDescription: body.sessionDescription, tracks: body.tracks });
      case "pull": { // чужие дорожки: только из сессий тех, кто сейчас в голосе
        const live = new Set(Object.values(this.presence()).map((p) => p.session).filter(Boolean));
        if (!Array.isArray(body.tracks) || body.tracks.some((t) => t.location !== "remote" || !live.has(t.sessionId))) return { error: "дорожка недоступна" };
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
    this.broadcast({ t: "presence", presence: this.presence() });
  }
}
