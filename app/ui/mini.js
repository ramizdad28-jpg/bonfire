import {icon,themeTokens} from "./workspace.js";
const bus=new BroadcastChannel("zareg-mini");
const node=id=>document.getElementById(id);
function toggle(id,label,enabled,action){
  const button=node(id);
  button.setAttribute("aria-pressed",String(enabled));
  button.setAttribute("aria-label",action);
  button.title=action;
  button.replaceChildren(icon(id==="micBtn"?enabled?"mic":"muted":"wave"),label);
}
bus.onmessage=({data})=>{
  if(!data?.room)return;
  for(const [name,value] of Object.entries(themeTokens(data.theme)||themeTokens(data.light?"lavender":"graphite"))){
    document.documentElement.style.setProperty("--"+name,value);
  }
  node("room").textContent=node("room").title=data.room;
  node("count").textContent="Участников · "+data.count;
  node("people").textContent=node("people").title=data.people;
  node("status").classList.toggle("off",data.muted);
  node("status").textContent=(data.demo?"Демо · ":"")+
    (data.deaf?"Звук и микрофон выключены":data.muted?"Микрофон выключен":data.ptt?"Нажми и говори · "+data.ptt:"Микрофон включён");
  toggle("micBtn","Микрофон",!data.muted,data.deaf?"Сначала включи звук":data.muted?"Включить микрофон":"Выключить микрофон");
  toggle("deafBtn","Звук",!data.deaf,data.deaf?"Включить звук":"Выключить звук и микрофон");
  node("micBtn").disabled=!!data.deaf;
  node("deafBtn").disabled=node("exit").disabled=false;
};
node("exit").prepend(icon("end"));
for(const b of document.querySelectorAll("button"))b.onclick=()=>bus.postMessage({action:b.id});
bus.postMessage({action:"sync"});
