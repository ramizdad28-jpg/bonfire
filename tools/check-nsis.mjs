// Tauri temporarily sets its three-byte bundle identifier while running makensis.
// Compare read-only buffers. No executable, signature or archive is modified.
// https://docs.rs/tauri-utils/latest/src/tauri_utils/platform.rs.html
import {readFileSync} from "node:fs";
import {createHash} from "node:crypto";
import {pathToFileURL} from "node:url";

export function checkBundle(raw,unpacked,installed){
  if(unpacked.length!==installed.length || unpacked.some((v,i)=>installed[i]!==v))
    throw Error("Installed bonfire.exe differs from the NSIS payload");
  if(raw.length!==unpacked.length)throw Error("Unexpected PE length change");
  const prefix="__TAURI_BUNDLE_TYPE_VAR_";
  const first=raw.findIndex((v,i)=>v!==unpacked[i]);
  if(first<0)return {identical:true};
  const match=(data,at,value)=>at>=0 && Array.from(value).every((c,i)=>data[at+i]===c.charCodeAt(0));
  const start=first-prefix.length;
  if(!match(raw,start,prefix+"UNK") || !match(unpacked,start,prefix+"NSS"))
    throw Error("Not the Tauri NSIS identifier at offset "+first);
  for(let i=first+3;i<raw.length;i++){
    if(raw[i]!==unpacked[i])throw Error("Unexpected change outside the Tauri bundle identifier at "+i);
  }
  return {identical:false,offset:first,marker:"UNK -> NSS"};
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  const files=process.argv.slice(2).map(p=>readFileSync(p));
  if(files.length!==3)throw Error("Three executable paths required");
  const info=checkBundle(...files);
  const digest=b=>createHash("sha256").update(b).digest("hex");
  console.log("PASS Tauri raw to packaged byte comparison",info);
  console.log("PASS NSIS payload and installed executable byte-identical",digest(files[1]),digest(files[2]));
}
