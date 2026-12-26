import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";

// Run the actual Hub with a SQLite-backed local implementation of DurableObject.
async function hubClass(legacy) {
  const path=legacy?"../.original/worker/src/index.js":"../worker/src/index.js";
  const source=readFileSync(new URL(path,import.meta.url),"utf8")
    .replace('import { DurableObject } from "cloudflare:workers";',
      'const fetch=(...args)=>globalThis.zaregTestSFU(...args); class DurableObject { constructor(ctx, env) { Object.assign(this,{ctx,env}); } }');
  const {Hub}=await import("data:text/javascript;base64,"+Buffer.from(source).toString("base64"));
  return Hub;
}
const id = key => createHash("sha256").update(key).digest("hex");
export const [one,two,three] = ["1","2","3"].map(x=>"bf-"+x.repeat(48));
export async function fixture({legacy=false}={}) {
  const Hub=await hubClass(legacy);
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
  const ctx = {storage:{sql,transactionSync:fn=>fn(),getAlarm:async()=>null,setAlarm:async()=>{}}, getWebSockets:()=>[]};
  const hub = new Hub(ctx,env);
  const a = await hub.userByKey(one), b = await hub.userByKey(two);
  const ch = "dm:"+[a.id,b.id].sort().join(":");
  sql.exec("INSERT INTO friends VALUES (?,?,1,0)",a.id,b.id);
  return {hub,sql,keys,a,b,ch,db};
}
