// An accepted WebSocket send can still be lost. Keep uncertain writes in memory only.
// Never replay them: after an interrupted response the server might have committed.
export class PendingWrites {
  entries = new Map();
  constructor(changed, clock=globalThis) {
    this.changed=changed;
    this.clock=clock;
  }
  begin(ref,write) {
    const item={...write,ref,uncertain:false};
    this.entries.set(ref,item);
    item.timer=this.clock.setTimeout(()=>{
      if(this.entries.get(ref)!==item)return;
      item.uncertain=true;
      this.changed();
    },15000);
  }
  finish(ref,notify=true) {
    const item=this.entries.get(ref);
    if(!item)return;
    this.clock.clearTimeout(item.timer);
    this.entries.delete(ref);
    if(item.uncertain&&notify)this.changed();
  }
  // Old servers echo a message but lack per-write acknowledgements. Only
  // match within the current connection and match at most one entry per event.
  echo(type,row) {
    for(const write of this.entries.values()){
      if(write.receipts||write.disconnected||write.uid!==row.user_id||
          write.channel!==row.channel||write.text!==row.text||
          (write.image||null)!==(row.image||null) && type==="msg")continue;
      if(type==="changed" ? write.editId!==row.id : !!write.editId)continue;
      if(type==="msg"){
        let reply;
        try{reply=JSON.parse(row.extra||"{}").reply??null;}catch{continue;}
        if(reply!==(write.context?.m?.id??null))continue;
      }
      this.finish(write.ref);
      break;
    }
  }
  interrupt(){
    if(!this.entries.size)return;
    for(const item of this.entries.values()){
      this.clock.clearTimeout(item.timer);
      item.uncertain=true;
      item.disconnected=true;
    }
    this.changed();
  }
  retain(uid,permitted) {
    let removed=false;
    for(const item of this.entries.values()){
      if(uid&&item.uid===uid&&permitted(item.channel))continue;
      this.finish(item.ref,false);
      removed=true;
    }
    if(removed)this.changed();
  }
  review() {
    return [...this.entries.values()].filter(item=>item.uncertain);
  }
}
