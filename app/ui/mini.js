const bus=new BroadcastChannel("zareg-mini");
bus.onmessage=({data})=>{
 if(!data.room)return;
 document.querySelector("#room").textContent=data.room;
 document.querySelector("#micBtn").textContent=data.muted?"Микр. выкл.":"Микр. вкл.";
 document.querySelector("#deafBtn").textContent=data.deaf?"Звук выкл.":"Звук вкл.";
};
document.querySelectorAll("button").forEach(b=>b.onclick=()=>bus.postMessage({action:b.id}));
bus.postMessage({action:"sync"});