// HTTPS and WebSocket on loopback only. No Cloudflare credentials or persistent data.
import { createServer } from "node:https";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { once } from "node:events";
import { WebSocketServer } from "ws";
import { fixture } from "./hub-fixture.mjs";

export async function serverFixture(options){
  const data=await fixture(options),{hub}=data;
  const root=new URL("../app/ui/",import.meta.url);
  // One temporary certificate kept in memory inside the disposable test process.
  const pem=execFileSync("openssl",["req","-x509","-newkey","ec","-pkeyopt","ec_paramgen_curve:prime256v1",
    "-noenc","-days","1","-subj","/CN=127.0.0.1","-addext","subjectAltName=IP:127.0.0.1",
    "-keyout","-","-out","-"],{encoding:"utf8"});
  const [key]=pem.match(/-----BEGIN PRIVATE KEY-----[\s\S]*?-----END PRIVATE KEY-----/);
  const [cert]=pem.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/);
  const mime={js:"text/javascript",html:"text/html; charset=utf-8",png:"image/png",css:"text/css",wav:"audio/wav"};
  const http=createServer({key,cert},async(req,res)=>{
    try{
      if(req.headers.host!==new URL(origin).host) {res.writeHead(400);res.end();return;}
      if(req.url==="/api/relay" && req.method==="POST"){
        if(req.headers.origin!==origin) {res.writeHead(403);res.end();return;}
        const bytes=[];
        for await(const part of req)bytes.push(part);
        const reply=await hub.relay(new Request(origin+req.url,{method:"POST",
          headers:{authorization:req.headers.authorization},body:Buffer.concat(bytes)}));
        res.writeHead(reply.status,{"Cache-Control":"no-store","Content-Type":"application/json"});
        res.end(await reply.text());
        return;
      }
      const path=req.url==="/"?"index.html":req.url.slice(1);
      const type=mime[path.split(".").at(-1)];
      if(!type || !/^(?:cues\/)?[A-Za-z0-9_-]+\.(js|html|png|css|wav)$/.test(path)){
        res.writeHead(404);res.end();return;
      }
      const raw=await readFile(new URL(path,root));
      res.writeHead(200,{"Cache-Control":"no-store","Content-Type":type});res.end(raw);
    }catch{res.writeHead(500);res.end();}
  });
  const wss=new WebSocketServer({server:http,path:"/api/ws",maxPayload:200000,verifyClient:info=>info.origin===origin});
  hub.ctx.getWebSockets=()=>Array.from(wss.clients);
  wss.on("connection",ws=>{
    let attachment={},queue=Promise.resolve();
    ws.serializeAttachment=a=>attachment=structuredClone(a);
    ws.deserializeAttachment=()=>structuredClone(attachment);
    ws.on("message",raw=>{
      queue=queue.then(()=>hub.webSocketMessage(ws,raw.toString())).catch(e=>{console.error("Hub dispatch",e.message);ws.close(1011);});
    });
    ws.on("close",()=>hub.webSocketClose(ws));
    ws.on("error",()=>hub.webSocketError(ws));
  });
  http.listen(0,"127.0.0.1");
  await once(http,"listening");
  const origin="https://127.0.0.1:"+http.address().port;
  return {...data,origin,async stop(){
    for(const ws of [...hub.polls.values()])ws.close(1000);
    for(const ws of wss.clients)ws.terminate();
    await new Promise(resolve=>wss.close(resolve));
    http.closeAllConnections();
    await new Promise(resolve=>http.close(resolve));
    data.db.close();
  }};
}
