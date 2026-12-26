import {test} from "node:test";
import assert from "node:assert/strict";
import {PendingWrites} from "../app/ui/delivery.js";

function fixture(){
  const timers=new Map();
  let n=0,refresh=0;
  const clock={setTimeout(fn,ms){assert.equal(ms,15000);timers.set(++n,fn);return n;},clearTimeout(i){timers.delete(i);}};
  const out=new PendingWrites(()=>refresh++,clock);
  return {out,timers,refresh:()=>refresh};
}
const base={uid:"a",channel:"dm",text:"один",receipts:true};
test("uncertain writes are not replayed or matched by text when a server receipt is required",()=>{
  const {out,timers,refresh}=fixture();
  out.begin("r1",base);out.begin("r2",base);
  out.echo("msg",{channel:"dm",user_id:"a",text:"один"});
  assert.equal(out.entries.size,2);
  out.finish("r2");assert.equal(timers.size,1);
  timers.get(1)();
  assert.equal(out.review()[0].ref,"r1");
  out.finish("r1");assert.deepEqual(out.review(),[]);assert.equal(refresh(),2);
});
test("loss marks every queued send; logout, access revocation and account switch remove copies",()=>{
  const {out,timers}=fixture();
  out.begin("a",base);out.begin("b",{...base,text:"два",channel:"group"});
  out.interrupt();
  assert.deepEqual(out.review().map(x=>x.text),["один","два"]);
  assert.equal(timers.size,0);
  out.retain("a",ch=>ch==="group");assert.equal(out.review().length,1);
  out.retain("b",()=>true);assert.equal(out.entries.size,0);
  out.begin("c",base);out.retain(null);assert.equal(out.entries.size,0);assert.equal(timers.size,0);
});
test("v1 echoes apply to the right account, channel and edit on the current connection",()=>{
  const {out}=fixture();
  const legacy={...base,receipts:false},row={user_id:"a",channel:"dm",text:"один",id:12};
  out.begin("a",legacy);out.begin("b",legacy);out.begin("c",{...legacy,editId:12});
  out.echo("msg",{...row,user_id:"b"});out.echo("msg",{...row,channel:"wrong"});
  out.echo("changed",{...row,id:13});assert.equal(out.entries.size,3);
  out.echo("changed",row);out.echo("msg",row);
  assert.deepEqual([...out.entries.keys()],["b"]);
  out.interrupt();out.echo("msg",row);
  assert.equal(out.review().length,1);
});

test("legacy messages with identical text cannot acknowledge another reply target",()=>{
  const {out}=fixture();
  const msg={user_id:"a",channel:"dm",text:"один",id:12};
  out.begin("a",{...base,receipts:false,context:{kind:"reply",m:{id:5}}});
  for(const reply of [null,6])out.echo("msg",{...msg,extra:JSON.stringify({reply})});
  assert.equal(out.entries.size,1);
  out.echo("msg",{...msg,extra:'{"reply":5}'});
  assert.equal(out.entries.size,0);
});
