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
  const ctx = {storage:{sql,transactionSync:fn=>fn()}, getWebSockets:()=>[]};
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
test("Only a participant in the same call can subscribe to published tracks",async t=>{
  const {hub,a,ch}=await fixture();
  hub.presence=()=>({other:{room:ch,session:"peer",tracks:[{name:"mic"}]}});
  const http=t.mock.method(globalThis,"fetch",async()=>Response.json({ok:true}));
  const pull=(room,trackName)=>hub.rtc(null,{user:a,room,scope:ch,session:"me"},
    {op:"pull",body:{tracks:[{trackName,location:"remote",sessionId:"peer"}]}});
  assert.ok((await pull("v2","mic")).error);
  assert.ok((await pull(null,"mic")).error);
  assert.ok((await pull(ch,"other")).error);
  assert.equal(http.mock.callCount(),0);
  assert.ok((await pull(ch,"mic")).body.ok);
});

test("Closed conversations, search, attachments, membership and voice", async t=>{
  const {hub,sql,keys,a,b,ch,media}=await fixture();
  keys[id(next)]={name:"Fourth"};
  await hub.keyFile(true);
  const c=await hub.userByKey(three), outsider=await hub.userByKey(next);
  const users=[a,b,c,outsider];
  for(const u of users) {u.handle="p"+u.id;sql.exec("UPDATE users SET handle=? WHERE id=?",u.handle,u.id);}
  const sockets=users.map((user,i)=>{
    let state={user,loginHash:id([one,two,three,next][i]),groups:true,privateMedia:true};
    return {log:[],deserializeAttachment:()=>structuredClone(state),serializeAttachment:s=>{state=structuredClone(s);},send(m){this.log.push(JSON.parse(m));}};
  });
  hub.ctx.getWebSockets=()=>sockets;
  const post=(n,m)=>hub.webSocketMessage(sockets[n],JSON.stringify(m));
  const last=(n,k)=>sockets[n].log.findLast(e=>e.t===k);
  const create=()=>post(0,{t:"create_group",name:"Team",members:[b.id,c.id]});
  await create();assert.equal(hub.groupsFor(a.id).length,0);
  sql.exec("INSERT INTO friends VALUES(?,?,1,0)",a.id,c.id);
  sql.exec("INSERT INTO friends VALUES(?,?,1,0)",a.id,outsider.id);
  await create();
  const room=last(0,"groups")?.open;assert.ok(room);
  assert.equal(hub.groupsFor(c.id)[0].members.length,3);
  assert.equal(hub.groupsFor(outsider.id).length,0);
  sql.exec("INSERT INTO channels VALUES('t1','text','old',0)");
  assert.equal(hub.canUse(a,"t1"),null);
  await post(0,{t:"remove_channel",id:ch});
  assert.equal(sql.exec("SELECT count(*) n FROM messages WHERE channel=?",ch).one().n,1);
  const payload={channel:room,text:"hello group"};
  await post(1,{t:"send",...payload});assert.equal(last(2,"msg").message.text,payload.text);
  assert.equal(last(3,"msg"),undefined);
  await post(3,{t:"send",...payload,text:"x"});
  await post(3,{t:"history",channel:room});assert.equal(last(3,"history"),undefined);
  await post(2,{t:"history",channel:room});assert.equal(last(2,"history").messages.length,1);
  await post(0,{t:"search",q:"hello"});assert.equal(last(0,"search").messages.length,2);
  await post(3,{t:"search",q:"hello"});assert.equal(last(3,"search").messages.length,0);
  const image=img.replaceAll("aaaa","bbbb");
  sql.exec("INSERT INTO messages(channel,user_id,text,image,ts) VALUES(?,?,'img',?,0)",room,a.id,image);
  assert.equal((await media(image,next)).status,404);
  assert.equal((await media(image,three)).status,200);
  let num=0;
  const http=t.mock.method(globalThis,"fetch",async()=>Response.json({sessionId:"s"+(++num)}));
  const session={t:"rtc",op:"session",room};
  await post(3,session);assert.ok(last(3,"rtc").error);assert.equal(http.mock.callCount(),0);
  for(const i of [0,1,2]){
    await post(i,session);
    await post(i,{t:"voice",room,session:last(i,"rtc").body.sessionId,tracks:[{name:"mic"}]});
  }
  assert.equal(last(1,"presence").presence[c.id].session,"s3");
  assert.equal(last(3,"presence").presence[a.id].room,null);
  assert.equal(last(3,"presence").presence[c.id],undefined);
  await post(2,{t:"leave_group",channel:room});
  assert.equal(last(0,"call_ended").room,room);
  assert.equal(hub.canUse(c,room),null);
  assert.equal((await media(image,three)).status,404);
  await post(2,session);assert.ok(last(2,"rtc").error);
  await post(0,{t:"send",channel:room,text:"after"});
  assert.equal(last(2,"msg").message.text,payload.text);
});
import { Relay } from "../../app/ui/relay.js";

test("HTTPS relay: authenticated long poll, fragmentation, revocation and cleanup",async()=>{
  const {hub,sql,a,keys}=await fixture();
  hub.ctx.storage.getAlarm=async()=>123;
  sql.exec("UPDATE users SET handle=? WHERE id=?","u"+a.id,a.id);
  const post=async(token,body)=>hub.fetch(new Request("https://example.invalid/api/relay",{
    method:"POST",headers:{authorization:"Bearer "+token},body:JSON.stringify(body)
  }));
  assert.equal((await post("unknown",{op:"poll"})).status,410);
  assert.equal((await post("bad",{op:"open"})).status,401);
  let count=0,max=0;
  const invoke=async(cmd,{token,payload})=>{
    const r=await post(token,JSON.parse(payload));
    if(!r.ok)throw String(r.status);
    const data=await r.text();
    max=Math.max(max,Buffer.byteLength(data));count++;
    return data;
  };
  const msg="Привет 👋".repeat(4500);
  const client=new Relay(invoke,"test");
  const done=new Promise((resolve,reject)=>{
    client.onopen=()=>client.send(JSON.stringify({t:"hello",key:one}));
    client.onclose=({code})=>code===4003?resolve():reject(Error(String(code)));
    client.onmessage=({data})=>{
      const m=JSON.parse(data);
      if(m.t==="ready"){
        assert.equal(m.me.id,a.id);
        hub.send([...hub.polls.values()][0],{t:"sample",msg});
      }else if(m.t==="sample"){
        assert.equal(m.msg,msg);
        client.send(JSON.stringify({t:"history",channel:"dm:not:mine"}));
        hub.send([...hub.polls.values()][0],{t:"revoke"});
      }else if(m.t==="revoke"){
        keys[id(one)].revoked=true;hub.keysAt=0;
      }else if(m.t==="history")reject(Error("private history leaked"));
    };
  });
  await done;
  assert.ok(count>=9&&max<=12288);
  assert.equal(hub.polls.size,0);
});

test("TURN is optional, cached and limited to Cloudflare URLs",async()=>{
  const {hub}=await fixture();
  assert.deepEqual(await hub.turnFor("a"),[]);
  hub.env.TURN_CONFIG=JSON.stringify({id:"test",secret:"test"});
  const original=globalThis.fetch;
  let calls=0;
  try {
    globalThis.fetch=async()=>{calls++;return Response.json({iceServers:[{urls:["turns:turn.cloudflare.com:443?transport=tcp","turn:other.invalid:80"],username:"temporary",credential:"test"}]});};
    const ice=await hub.turnFor("a");
    assert.deepEqual(ice[0].urls,["turns:turn.cloudflare.com:443?transport=tcp"]);
    await hub.turnFor("a");assert.equal(calls,1);
    globalThis.fetch=async()=>{throw Error("offline");};
    assert.deepEqual(await hub.turnFor("b"),[]);
  }finally{globalThis.fetch=original;}
});
test("Liquid mutations, owner roles, read receipts and revocation",async()=>{
 const {hub,sql,a,b,ch}=await fixture(),other=await hub.userByKey(three);
 const sockets=[a,b,other].map((u,i)=>{
   u.handle="u"+i;
   sql.exec("UPDATE users SET handle=? WHERE id=?",u.handle,u.id);
   let state={user:u,loginHash:id([one,two,three][i]),groups:true,privateMedia:true};
   return {log:[],deserializeAttachment:()=>structuredClone(state),serializeAttachment:s=>{state=structuredClone(s)},send(raw){this.log.push(JSON.parse(raw));}};
 });
 hub.ctx.getWebSockets=()=>sockets;
 const post=(i,m)=>hub.webSocketMessage(sockets[i],JSON.stringify(m));
 const last=(i,t)=>sockets[i].log.findLast(e=>e.t===t);
 await post(0,{t:"send",channel:ch,text:"hello",reply:1});
 const msg=last(1,"msg").message;
 assert.equal(JSON.parse(msg.extra).reply,1);
 await post(1,{t:"change",action:"edit",id:msg.id,text:"bad"});
 await post(2,{t:"change",action:"react",id:msg.id,value:"🔥"});
 assert.equal(last(0,"changed"),undefined);
 await post(0,{t:"change",action:"edit",id:msg.id,text:"edited"});
 await post(1,{t:"change",action:"pin",id:msg.id});
 await post(1,{t:"change",action:"react",id:msg.id,value:"🔥"});
 await post(1,{t:"seen",channel:ch,id:msg.id});
 await post(0,{t:"history",channel:ch});
 const history=last(0,"history");
 assert.equal(history.messages.at(-1).text,"edited");
 assert.equal(JSON.parse(history.messages.at(-1).extra).reactions[b.id],"🔥");
 assert.equal(history.seen[0].seen,msg.id);
 assert.equal(last(2,"changed"),undefined);
 await post(0,{t:"card",color:"#123456",hidden:true,bio:"test"});
 assert.equal(hub.presenceFor(b.id)[a.id],undefined);
 sql.exec("INSERT INTO friends VALUES(?,?,1,0)",a.id,other.id);
 await post(0,{t:"create_group",name:"test",members:[b.id,other.id]});
 const room=hub.groupsFor(a.id)[0];
 assert.equal(room.owner,a.id);
 await post(1,{t:"manage",channel:room.id,remove:other.id});assert.ok(hub.canUse(other,room.id));
 await post(0,{t:"manage",channel:room.id,remove:other.id});assert.equal(hub.canUse(other,room.id),null);
});

test("Liquid R2: hash, range bounds, membership and budget",async()=>{
 const {hub,sql,ch,a}=await fixture();
 const data=new Uint8Array(30000).fill(33);let obj;
 hub.env.MEDIA={put:async(k,b,o)=>{obj=o;},get:async(k,o)=>({...obj,size:data.length,body:data.slice(o.range.offset,o.range.offset+o.range.length)})};
 const put=()=>hub.fetch(new Request("https://example.invalid/api/upload",{method:"POST",headers:{authorization:"Bearer "+one,"content-type":"audio/webm"},body:data}));
 const result=await put();assert.equal(result.status,200);
 const path=(await result.json()).url;
 const get=(token,start,end)=>hub.fetch(new Request("https://example.invalid"+path,{headers:{authorization:"Bearer "+token,range:"bytes="+start+"-"+end}}));
 assert.equal((await get(two,0,9)).status,404);
 sql.exec("INSERT INTO messages(channel,user_id,text,image,ts) VALUES(?,?,'',?,0)",ch,a.id,path);
 assert.equal((await get(three,0,9)).status,404);
 assert.equal((await get(two,0,12288)).status,404);
 const res=await get(two,12288,24575);
 assert.equal(res.status,206);assert.equal((await res.arrayBuffer()).byteLength,12288);
 assert.equal(res.headers.get("x-sha256"),createHash("sha256").update(data).digest("hex"));
 sql.exec("UPDATE files SET size=1900000000");
 assert.equal((await put()).status,413);
});
async function versionOne(){
  const data=await fixture(),{hub,a,b,sql}=data;
  const sockets=[a,b].map((u,i)=>{
    u.handle="u"+i;
    sql.exec("UPDATE users SET handle=? WHERE id=?",u.handle,u.id);
    let state={user:u,loginHash:id([one,two][i]),groups:true,privateMedia:true};
    return {log:[],deserializeAttachment:()=>structuredClone(state),serializeAttachment:s=>{state=structuredClone(s);},send(m){this.log.push(JSON.parse(m));}};
  });
  hub.ctx.getWebSockets=()=>sockets;
  let alarm=null;
  hub.ctx.storage.getAlarm=async()=>alarm;
  hub.ctx.storage.setAlarm=async n=>{alarm=n;};
  return {...data,sockets,post:(n,m)=>hub.webSocketMessage(sockets[n],JSON.stringify(m))};
}
test("scheduled messages survive disconnect and fire only once",async()=>{
 const {hub,sql,ch,post}=await versionOne();
 await post(0,{t:"plan",channel:ch,due:Date.now()+60000,text:"later"});
 assert.equal(sql.exec("SELECT count(*) n FROM scheduled").one().n,1);
 hub.ctx.getWebSockets=()=>[];
 sql.exec("UPDATE scheduled SET due=1");
 await hub.alarm();await hub.alarm();
 assert.equal(sql.exec("SELECT count(*) n FROM messages WHERE text='later'").one().n,1);
});
test("scheduled sends honour membership, cancellation and revoked keys",async()=>{
 for(const why of ["cancel","unfriend","revoked"]){
 const {hub,sql,keys,ch,post}=await versionOne();
 await post(0,{t:"plan",channel:ch,due:Date.now()+60000,text:"private"});
 if(why==="cancel")await post(0,{t:"plan",cancel:1});
 if(why==="unfriend")sql.exec("DELETE FROM friends");
 if(why==="revoked")keys[id(one)].revoked=true;
 hub.ctx.getWebSockets=()=>[];sql.exec("UPDATE scheduled SET due=1");
 await hub.alarm();
 assert.equal(sql.exec("SELECT count(*) n FROM messages WHERE text='private'").one().n,0);
 assert.equal(sql.exec("SELECT count(*) n FROM scheduled").one().n,0);
 }
});
test("poll, change vote, pin list and lobby membership",async()=>{
 const {post,ch,sockets,b}=await versionOne();
 const last=t=>sockets[1].log.findLast(e=>e.t===t);
 await post(0,{t:"send",text:"When?",options:["Today","Tomorrow"],channel:ch});
 const mid=last("msg").message.id;
 for(const index of [0,1])await post(1,{t:"change",action:"vote",index,id:mid});
 await post(0,{t:"change",action:"pin",id:mid});await post(1,{t:"pins",channel:ch});
 assert.deepEqual(JSON.parse(last("pins").rows[0].extra).poll.votes,{[b.id]:1});
 await post(0,{t:"send",channel:ch,lobby:true,text:"Play"});
 await post(1,{t:"change",action:"attend",id:last("msg").message.id});
 assert.ok(JSON.parse(last("changed").message.extra).lobby.includes(b.id));
});
test("soundboard and shared annotations stay in the call",async()=>{
 const {ch,post,sockets}=await versionOne();
 const assign=(s,r)=>s.serializeAttachment({...s.deserializeAttachment(),room:r});
 assign(sockets[0],ch);
 await post(0,{t:"call_event",effect:"bell"});
 assert.equal(sockets[1].log.length,0);
 assign(sockets[1],ch);
 await post(0,{t:"call_event",points:[0,.5,.5,1]});
 assert.equal(sockets[1].log.at(-1).t,"call_event");
});
test("client-initiated close is acknowledged before login and still cleans up a signed-in user",async()=>{
  const {hub,a,sql}=await fixture();
  let state={user:null}, closes=0;
  const ws={deserializeAttachment:()=>state,serializeAttachment:s=>{state=s;},
    close(code){assert.equal(code,1000);closes++;}};
  await hub.webSocketClose(ws);assert.equal(closes,1);
  state={user:a};
  ws.close=()=>{throw Error("close already sent");};
  await hub.webSocketClose(ws);
  assert.equal(state.user,null);
  assert.ok(sql.exec("SELECT last_seen FROM users WHERE id=?",a.id).one().last_seen>0);
});
test("concurrent bio edit cannot restore presence hidden in another session",async()=>{
  const {hub,sql,a,b,sockets,post}=await versionOne();
  const baseline={color:a.color,hidden:false,bio:"",badge:"",frame:""};
  const stale={...baseline,bio:"changed elsewhere",expected:baseline};
  // Two windows opened with the same profile revision.
  let other=sockets[0].deserializeAttachment();
  const second={log:[],deserializeAttachment:()=>structuredClone(other),
    serializeAttachment:v=>{other=structuredClone(v);},send(raw){this.log.push(JSON.parse(raw));}};
  sockets.push(second);
  await post(0,{t:"card",...baseline,hidden:true,expected:baseline});
  await post(2,{t:"card",...stale});
  assert.equal(sql.exec("SELECT hidden FROM cards WHERE uid=?",a.id).one().hidden,1);
  assert.equal(hub.presenceFor(b.id)[a.id],undefined);
  assert.ok(second.log.some(m=>m.t==="card_conflict"));
  const updated=second.log.findLast(m=>m.t==="users").users.find(u=>u.id===a.id);
  assert.equal(updated.hidden,1);
  await post(2,{t:"card",...stale,expected:{...baseline,hidden:true},hidden:true});
  assert.equal(sql.exec("SELECT bio FROM cards WHERE uid=?",a.id).one().bio,"changed elsewhere");
  assert.equal(hub.presenceFor(b.id)[a.id],undefined);
  await post(2,{t:"card",...baseline,expected:{...baseline,hidden:true,bio:"changed elsewhere"},hidden:false});
  assert.ok(hub.presenceFor(b.id)[a.id]);
  await post(2,{t:"status",status:"💬".repeat(29)+"x🌙"});
  assert.equal(hub.presenceFor(b.id)[a.id].status,"💬".repeat(29)+"x");
});
test("write receipt returns only to the sender after commit, never to the other member",async()=>{
  const {sockets,post,ch,sql}=await versionOne();
  await post(0,{t:"send",ref:"a-123",channel:ch,text:"hello again"});
  const receipt=sockets[0].log.find(e=>e.t==="written");
  assert.equal(receipt.ref,"a-123");
  assert.equal(sql.exec("SELECT text FROM messages WHERE id=?",receipt.id).one().text,"hello again");
  assert.equal(JSON.stringify(sockets[1].log).includes("a-123"),false);
  await post(0,{t:"change",action:"edit",id:receipt.id,ref:"a-124",text:"success"});
  assert.equal(sockets[0].log.findLast(e=>e.t==="written").ref,"a-124");
  await post(1,{t:"change",action:"edit",id:receipt.id,ref:"b-125",text:"forbidden"});
  assert.equal(sockets[1].log.some(e=>e.t==="written"),false);
});

test("reconnect retires a delayed WebSocket before HTTPS publishes the new microphone",async()=>{
  const {hub,sockets,a,b,ch,post}=await versionOne();
  const client="test-window";
  const old=sockets[0];
  old.serializeAttachment({...old.deserializeAttachment(),client,epoch:1,scope:ch,room:ch,session:"stale",muted:false,tracks:[{name:"old"}]});
  let closed=0;
  old.close=code=>{closed=code;}; // No webSocketClose callback yet.
  sockets[1].serializeAttachment({...sockets[1].deserializeAttachment(),client,epoch:1,scope:ch,room:ch,session:"peer"});
  const parallel=structuredClone(old.deserializeAttachment());
  parallel.client="other-window";parallel.room=null;
  sockets.push({deserializeAttachment:()=>structuredClone(parallel),send(){}});
  assert.equal(hub.presenceFor(b.id)[a.id].session,"stale");
  const open=epoch=>hub.relay(new Request("https://example.invalid/api/relay",{
    method:"POST",headers:{authorization:"Bearer "+one},body:JSON.stringify({op:"open",client,epoch})
  }));
  const r=await open(2);assert.equal(r.status,200);
  const current=hub.polls.get((await r.json()).sid);
  assert.equal(closed,4000);assert.equal(old.deserializeAttachment().user,null);
  assert.ok(sockets[1].deserializeAttachment().user);assert.ok(sockets[2].deserializeAttachment().user);
  current.serializeAttachment({...current.deserializeAttachment(),scope:ch,session:"fresh"});
  await hub.webSocketMessage(current,JSON.stringify({t:"voice",room:ch,session:"fresh",muted:true,tracks:[{name:"current"}]}));
  const present=hub.presenceFor(b.id)[a.id];
  assert.equal(present.session,"fresh");assert.equal(present.muted,true);assert.equal(present.tracks[0].name,"current");
  assert.equal((await open(1)).status,410);
  await hub.webSocketClose(old);
  assert.equal(hub.presenceFor(b.id)[a.id].session,"fresh");
  current.close(1000);
  assert.equal((await open(1)).status,410);
});
test("a legacy full-card update cannot silently reveal presence",async()=>{
  const {a,b,hub,sockets,post}=await versionOne();
  await post(0,{t:"card",color:a.color,hidden:true});
  await post(0,{t:"card",color:a.color,hidden:false,bio:"legacy edit"});
  assert.equal(hub.presenceFor(b.id)[a.id],undefined);
  assert.match(sockets[0].log.findLast(m=>m.t==="error").error,/Видимость/);
});
test("closing the window where a status was cleared cannot restore the old text",async()=>{
  const {a,b,hub,sockets,post}=await versionOne();
  let other=sockets[0].deserializeAttachment();
  sockets.push({deserializeAttachment:()=>structuredClone(other),serializeAttachment:v=>{other=structuredClone(v);},send(){}});
  await post(0,{t:"status",status:"прежний"});
  await post(2,{t:"status",status:""});
  hub.left(sockets[2]);
  assert.equal(hub.presenceFor(b.id)[a.id].status,"");
});

test("an automatic status resend cannot restore the text cleared on another device",async()=>{
  const {a,b,hub,sockets,post}=await versionOne();
  let other=sockets[0].deserializeAttachment();
  sockets.push({log:[],deserializeAttachment:()=>structuredClone(other),serializeAttachment:v=>{other=structuredClone(v);},
    send(raw){this.log.push(JSON.parse(raw));}});
  await post(0,{t:"status",profileText:"Прежний",status:"Прежний",setProfileText:true});
  await post(2,{t:"status",profileText:"",status:"",setProfileText:true});
  assert.equal(sockets[0].log.findLast(e=>e.t==="own_status").profileText,"");
  assert.ok(!sockets[1].log.some(e=>e.t==="own_status"));
  hub.left(sockets[0]);
  await post(0,{t:"hello",key:one,groups:true,client:"test",epoch:2});
  assert.equal(sockets[0].log.findLast(e=>e.t==="ready").profileText,"");
  await post(0,{t:"status",profileText:"Прежний",status:"Прежний"});
  assert.equal(hub.presenceFor(b.id)[a.id].status,"");
  assert.equal(sockets[0].log.at(-1).t,"own_status");
  await post(0,{t:"status",profileText:"Новый",status:"Новый",setProfileText:true});
  assert.equal(hub.presenceFor(b.id)[a.id].status,"Новый");
});
