import vm from "node:vm";
import { readFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
const app=readFileSync(new URL("../app/ui/app.js",import.meta.url),"utf8");
const requests=app.slice(app.indexOf("function endHistory("),app.indexOf("function checkHistory("));
const receive='function receive(m){switch(m.t){'+app.slice(app.indexOf('case "history":'),app.indexOf('case "msg":'))+'}}';
for(const historyReceipt of [false,true])test("a late page cannot confirm the review after timeout, identifiers="+historyReceipt,()=>{
  const S={historyReceipt,more:new Map(),text:"dm",msgs:new Map([["dm",[{id:20,text:"old"}]]])};
  let timer=0,notices=[],sent=[];
  const h=new Map(),timeouts=new Map();
  const c=vm.createContext({crypto,histories:h,S,online:true,permitted:()=>true,renderMessages(){},renderChannels(){},receipts(){},
    toast:t=>notices.push(t),setTimeout:cb=>{timeouts.set(++timer,cb);return timer;},clearTimeout:id=>timeouts.delete(id),
    send:m=>{sent.push(m);return true;}});
  vm.runInContext(requests+receive,c);
  c.requestHistory("dm",false,20);
  timeouts.get(1)();
  c.requestHistory("dm",true);
  const post=(n,id,text)=>c.receive({t:"history",channel:"dm",ref:historyReceipt?sent[n].ref:undefined,messages:[{id,text}]});
  post(0,14,"page");
  assert.ok(h.get("dm")?.pending);
  assert.equal(notices.length,0);
  post(1,20,"edited");
  assert.equal(h.has("dm"),false);
  assert.equal(notices.length,1);
  assert.equal(S.msgs.get("dm").at(-1).text,"edited");
});
