import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";

// Run the actual Hub with a SQLite-backed local implementation of DurableObject.
const source = readFileSync(new URL("../src/index.js", import.meta.url), "utf8")
  .replace('import { DurableObject } from "cloudflare:workers";',
    'class DurableObject { constructor(ctx, env) { Object.assign(this,{ctx,env}); } }');
const { Hub } = await import("data:text/javascript;base64," + Buffer.from(source).toString("base64"));
const id = key => createHash("sha256").update(key).digest("hex");
const [one,two,three,next] = ["1","2","3","4"].map(x=>"bf-"+x.repeat(48));
const img = "/media/" + "a".repeat(24) + ".png";
async function fixture() {
  const db = new DatabaseSync(":memory:");
  const sql = {exec(q,...params) {
    if (q.includes("CREATE TABLE")) { db.exec(q); return; }
    const s = db.prepare(q);
    const rows = s.all(...params);
    return { toArray:()=>rows, one:()=>rows[0], rowsWritten:db.prepare("SELECT changes() n").get().n };
  }};
  const keys = Object.fromEntries([one,two,three].map((k,i)=>[id(k),{name:"Person"+i,admin:i===0}]));
  const env = { KEYS:{ get:async()=>({json:async()=>({keys})}) },
    MEDIA:{get:async()=>({body:"sample",httpMetadata:{contentType:"image/png"}})},
    REALTIME_APP_ID:"test",REALTIME_APP_SECRET:"test" };
  const ctx = {storage:{sql}, getWebSockets:()=>[]};
  const hub = new Hub(ctx,env);
  const a = await hub.userByKey(one), b = await hub.userByKey(two);
  const ch = "dm:"+[a.id,b.id].sort().join(":");
  sql.exec("INSERT INTO friends VALUES (?,?,1,0)",a.id,b.id);
  sql.exec("INSERT INTO messages(channel,user_id,text,image,ts) VALUES(?,?,'hello',?,0)",ch,a.id,img);
  const media = (path,key)=>hub.fetch(new Request("https://example.invalid"+path,
    {headers:key?{authorization:"Bearer "+key}:{}}));
  return {hub,sql,keys,a,b,ch,media};
}

test("private images require membership and stop working after unfriend", async()=>{
  const {media,sql}=await fixture();
  assert.equal((await media(img)).status,404);
  assert.equal((await media(img,three)).status,404);
  const r=await media(img,two);
  assert.equal(r.status,200);
  assert.match(r.headers.get("cache-control"),/no-store/);
  sql.exec("DELETE FROM friends");
  assert.equal((await media(img,two)).status,404);
});
test("old clients receive a scoped temporary image URL", async()=>{
  const {media,sql,hub,b,ch}=await fixture();
  const url=hub.attachment({deserializeAttachment:()=>({user:b})},{image:img,channel:ch}).image;
  assert.equal((await media(url)).status,200);
  assert.equal((await media(url.replace("aa","bb"))).status,404);
  sql.exec("UPDATE media_pass SET expires=0");
  assert.equal((await media(url)).status,404);
});
test("key rotation preserves the profile and friendships", async()=>{
  const {hub,keys,a,b}=await fixture();
  keys[id(one)].revoked=true;
  keys[id(next)]={name:"New",original_hash:id(one),admin:true};
  await hub.keyFile(true);
  assert.equal(await hub.userByKey(one),null);
  const rotated=await hub.userByKey(next);
  assert.equal(rotated.id,a.id);
  assert.equal(rotated.owner,1);
  assert.ok(hub.isFriend(rotated.id,b.id));
});
test("only advertised tracks in the same room can be pulled",async t=>{
  const {hub}=await fixture();
  hub.presence=()=>({other:{room:"v1",session:"peer",tracks:[{name:"mic"}]}});
  const http=t.mock.method(globalThis,"fetch",async()=>Response.json({ok:true}));
  const pull=(room,trackName)=>hub.rtc(null,{room,session:"me"},
    {op:"pull",body:{tracks:[{trackName,location:"remote",sessionId:"peer"}]}});
  assert.ok((await pull("v2","mic")).error);
  assert.ok((await pull(null,"mic")).error);
  assert.ok((await pull("v1","other")).error);
  assert.equal(http.mock.callCount(),0);
  assert.ok((await pull("v1","mic")).body.ok);
});
