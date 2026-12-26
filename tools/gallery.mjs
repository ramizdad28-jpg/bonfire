// Contact sheets made only from the screenshots of both checked-out clients.
import {chromium} from "playwright";
import { readFile } from "node:fs/promises";
const browser=await chromium.launch({channel:"chrome"});
const page=await browser.newPage({viewport:{width:1440,height:800}});
const screens={chat:"Чаты и каналы",call:"Звонок",profile:"Профиль",settings:"Настройки",login:"Вход"};
const themes=["Graphite","Ocean","Forest","Sunset","Rose","Lavender"];
const image=async name=>"data:image/png;base64,"+(await readFile("evidence/"+name+".png")).toString("base64");
async function panel(name,title,cards){
  const blocks=await Promise.all(cards.map(async([file,label])=>
    '<figure><figcaption>'+label+'</figcaption><img alt="" src="'+await image(file)+'"></figure>'));
  await page.setContent('<!doctype html><meta charset="utf-8"><style>'+
    'body{margin:0;padding:30px;background:#111720;color:#edf4fc;font:24px Arial,sans-serif}h1{font-size:30px;margin:0 0 24px}'+
    'main{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:26px 22px}figure{margin:0}img{border-radius:8px;display:block;width:100%}figcaption{margin-bottom:10px;font-weight:600;color:#deebfc}'+
    '</style><h1>'+title+'</h1><main>'+blocks.join("")+'</main>');
  await page.evaluate(()=>Promise.all(Array.from(document.images,img=>img.decode())));
  const jpg=await page.screenshot({fullPage:true,type:"jpeg",quality:86,path:"evidence/"+name+".jpg"});
  if(name==="options")for(const part of jpg.toString("base64").match(/.{1,8000}/g))console.log("SHOT "+name+" "+part);
}
try{
  const pair=key=>[["before-"+key,screens[key]+" · 1.0.0"],["after-"+key,screens[key]+" · Preview"]];
  await panel("compare","Zareg   /   Чаты и звонки",[...pair("chat"),...pair("call")]);
  await panel("options","Zareg   /   Профиль и настройки",[...pair("profile"),...pair("settings")]);
  await panel("six-themes","Zareg   /   Шесть новых тем",themes.map(t=>["theme-"+t.toLowerCase(),t]));
}finally{await browser.close();}
