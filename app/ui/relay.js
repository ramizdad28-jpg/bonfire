// WebSocket-compatible subset for the chat and SFU signaling channel.
export class Relay {
  readyState = 0;
  pending = Promise.resolve();
  constructor(invoke,client){
    this.invoke=invoke;
    this.client=client;
    queueMicrotask(()=>{
      if(this.readyState===0){this.readyState=1;this.onopen?.();}
    });
  }
  async request(body,token=this.sid){
    const json=await this.invoke("relay",{token,payload:JSON.stringify(body)});
    return JSON.parse(json);
  }
  send(raw){
    if(this.readyState!==1)return;
    const m=JSON.parse(raw);
    if(m.t==="hello"){this.start(m.key,m.epoch);return;}
    if(!this.sid || m.t==="typing" || m.t==="ping")return;
    // Serialize writes independently of the outstanding long poll. Do not
    // replay unacknowledged writes, as the server might have committed them.
    this.pending=this.pending.then(async()=>{
      if(this.readyState===1)await this.request({op:"send",raw});
    }).catch(e=>this.fail(e));
  }
  async start(key,epoch){
    try{
      const {sid}=await this.request({op:"open",client:this.client,epoch},key);
      if(!sid)throw Error("session");
      this.sid=sid;
      if(this.readyState!==1){this.release();return;}
      let parts=[],size=0;
      while(this.readyState===1){
        const {part,more}=await this.request({op:"poll"});
        if(this.readyState!==1)return;
        if(!part)continue;
        const bytes=Uint8Array.from(atob(part),c=>c.charCodeAt(0));
        size+=bytes.length;
        if(size>1500000)throw Error("size");
        parts.push(bytes);
        if(more)continue;
        const all=new Uint8Array(size);
        let offset=0;
        for(const bytes of parts){all.set(bytes,offset);offset+=bytes.length;}
        parts=[];size=0;
        this.onmessage?.({data:new TextDecoder("utf-8",{fatal:true}).decode(all)});
      }
    }catch(e){this.fail(e);}
  }
  release(){
    if(this.sid)this.request({op:"close"}).catch(()=>{});
  }
  close(code=1000){
    if(this.readyState===3)return;
    this.readyState=3;this.release();this.onclose?.({code});
  }
  fail(e){this.close(String(e)==="401"?4003:1006);}
}