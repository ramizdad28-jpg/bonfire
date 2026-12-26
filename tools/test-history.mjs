import vm from "node:vm";
import { readFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
const app=readFileSync(new URL("../app/ui/app.js",import.meta.url),"utf8");
const requests=app.slice(app.indexOf("function endHistory("),app.indexOf("function checkHistory("));
const receive='function receive(m){switch(m.t){'+app.slice(app.indexOf('case "history":'),app.indexOf('case "msg":'))+'}}';
for(const historyReceipt of [false,true])for(const page of ["older","latest"])
test("a late "+page+" page cannot confirm the review after timeout, identifiers="+historyReceipt,()=>{
  const S={historyReceipt,more:new Map(),text:"dm",msgs:new Map([["dm",[{id:20,text:"old"}]]])};
  let timer=0,notices=[],sent=[];
  const h=new Map(),timeouts=new Map();
  const c=vm.createContext({crypto,histories:h,S,online:true,permitted:()=>true,renderMessages(){},renderChannels(){},receipts(){},
    toast:t=>notices.push(t),setTimeout:cb=>{timeouts.set(++timer,cb);return timer;},clearTimeout:id=>timeouts.delete(id),
    send:m=>{sent.push(m);return true;}});
  vm.runInContext(requests+receive,c);
  c.requestHistory("dm",page==="latest",page==="latest"?undefined:20);
  timeouts.get(1)();
  notices.length=0;
  c.requestHistory("dm",true);
  c.requestHistory("dm",true);
  assert.equal(sent.length,historyReceipt?2:1);
  const post=(n,id,text)=>c.receive({t:"history",channel:"dm",ref:historyReceipt?sent[n].ref:undefined,messages:[{id,text}]});
  post(0,page==="latest"?20:14,"stale");
  assert.equal(sent.length,2);
  assert.equal(S.msgs.get("dm").at(-1).text,"old");
  assert.ok(h.get("dm")?.pending);
  assert.equal(notices.length,0);
  post(1,20,"edited");
  if(historyReceipt)post(0,20,"late-again");
  assert.equal(h.has("dm"),false);
  assert.equal(notices.length,1);
  assert.equal(S.msgs.get("dm").at(-1).text,"edited");
  if(!historyReceipt && page==="older")assert.equal(S.msgs.get("dm")[0]?.id,14);
});

for(const historyReceipt of [false,true])test("a single slow review merges edits without resurrecting deleted rows, identifiers="+historyReceipt,()=>{
  const S={historyReceipt,more:new Map(),text:"dm",msgs:new Map([["dm",[{id:20,text:"old"},{id:21,text:"old"},{id:22,text:"old"}]]])};
  let timer,sent;
  const h=new Map(),notices=[];
  const c=vm.createContext({crypto,histories:h,S,online:true,permitted:()=>true,renderMessages(){},renderChannels(){},receipts(){},
    writes:{echo(){}},clearMedia(){},burst(){},meta:()=>({}),toast:t=>notices.push(t),
    setTimeout:cb=>{timer=cb;return 1;},clearTimeout(){},send:m=>{sent=m;return true;}});
  const changes=app.slice(app.indexOf('case "changed":'),app.indexOf('case "seen":'));
  const deletions=app.slice(app.indexOf('case "msg_deleted":'),app.indexOf('case "typing":'));
  vm.runInContext(requests+receive+'function event(m){switch(m.t){'+changes+deletions+'}}',c);
  c.requestHistory("dm",true);
  timer();
  notices.length=0;
  c.event({t:"changed",message:{id:21,text:"live",channel:"dm"}});
  c.event({t:"msg_deleted",id:22});
  c.receive({t:"history",channel:"dm",ref:historyReceipt?sent.ref:undefined,
    messages:[{id:20,text:"delayed"},{id:21,text:"stale"},{id:22,text:"deleted"}]});
  assert.equal(notices.length,1);
  assert.equal(h.size,0);
  assert.deepEqual(Array.from(S.msgs.get("dm"),row=>row.text),["delayed","live"]);
});
