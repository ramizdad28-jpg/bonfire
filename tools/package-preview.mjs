// Build only from this checkout. Do not copy login keys or the Windows profile.
import { cp, mkdir, readFile, writeFile, readdir, copyFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
const root=fileURLToPath(new URL("../",import.meta.url));
const ui=path.join(root,"app/ui");
const read=name=>readFile(path.join(ui,name),"utf8");
const out=path.join(root,"target/preview11");
await mkdir(out,{recursive:true});
const index=(await read("index.html")).replace('<html lang="ru">','<html lang="ru" data-preview>');
if(!index.includes("data-preview"))throw Error("Preview marker missing");
if(process.argv[2]==="windows"){
  const stage=path.join(out,"app");
  await cp(ui,path.join(stage,"ui"),{recursive:true});
  await writeFile(path.join(stage,"ui/index.html"),index);
  const tauri=path.join(stage,"src-tauri");
  await cp(path.join(root,"app/src-tauri"),tauri,{recursive:true,filter:file=>path.basename(file)!=="target"});
  const cfg=path.join(tauri,"tauri.conf.json");
  const config=JSON.parse(await readFile(cfg,"utf8"));
  config.productName="Zareg Preview";
  config.identifier="com.ramveric.zareg.preview11";
  config.version="1.1.0";
  config.app.windows[0].title="Zareg Preview";
  config.app.security.csp="default-src 'self'; connect-src 'self' ipc: http://ipc.localhost; img-src 'self' data: blob:; media-src 'self' blob: mediastream:; style-src 'self' 'unsafe-inline'; script-src 'self'";
  config.bundle.active=false;
  await writeFile(cfg,JSON.stringify(config,null,2));
  await writeFile(path.join(tauri,"server.txt"),"");
  await copyFile(path.join(root,"tools/windows-preview.rs"),path.join(tauri,"src/main.rs"));
} else if(process.argv[2]==="html") {
  const { build }=await import("esbuild");
  const code=(await build({entryPoints:[path.join(ui,"app.js")],platform:"browser",target:"chrome120",
    bundle:true,format:"esm",minify:false,write:false})).outputFiles[0].text;
  const css=await Promise.all(["app.css","glass.css","workspace.css"].map(read));
  const encode=async(file,mime)=>"data:"+mime+";base64,"+(await readFile(path.join(ui,file))).toString("base64");
  const audio={};
  for(const name of ["incoming.wav","incoming-winter.wav","outgoing.wav",...(await readdir(path.join(ui,"cues"))).map(n=>"cues/"+n)]){
    if(name.endsWith(".wav"))audio[name]=await encode(name,"audio/wav");
  }
  const script="globalThis.zaregWav="+JSON.stringify(audio)+";\n"+code;
  const html=index.replace(/<link rel="stylesheet"[^>]+>/g,"")
    .replace("</head>",()=>'<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data: blob:; style-src \'unsafe-inline\'; script-src \'unsafe-inline\'; media-src blob: mediastream:; connect-src \'none\'"><style>'+css.join("\n")+"</style></head>")
    .replaceAll("zareg.png",await encode("zareg.png","image/png"))
    .replace('<script type="module" src="app.js"></script>',()=>'<script type="module">'+script.replace(/<\/script/gi,"<\\/script")+"</script>");
  await writeFile(path.join(out,"Zareg-Preview.html"),html);
} else throw Error("Specify windows or html");
