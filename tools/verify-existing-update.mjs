// Verify the published 1.0.0 installer before using it as an upgrade fixture.
// No private key, release write permission, or signing operation.
import {createHash,createPublicKey,verify} from "node:crypto";
import {readFile,mkdir,writeFile} from "node:fs/promises";
import assert from "node:assert/strict";
if(process.env.RUNNER_ENVIRONMENT!=="github-hosted"||process.platform!=="win32")throw Error("Hosted Windows only");
const base="https://github.com/ramizdad28-jpg/bonfire/releases/download/v1.0.0/";
const setup="Bonfire-Setup.exe";
async function get(name,hash){
  const res=await fetch(base+name,{signal:AbortSignal.timeout(60000)});
  assert.equal(res.status,200);
  const bytes=Buffer.from(await res.arrayBuffer());
  assert.equal(createHash("sha256").update(bytes).digest("hex"),hash);
  return bytes;
}
const file=await get(setup,"d4260cc21626f519e01c7ea4478ec2c4497b2a4dfb4ab62957f95c02d7a6d6b6");
const sig=await get(setup+".sig","8879a14cd0504ca1c11af353e052e0a223ec2bf1231baca1b102d117d6896fbb");
const raw=Buffer.from((await readFile("app/src-tauri/update.pub","utf8")).trim(),"base64");
const key=createPublicKey({key:{kty:"OKP",crv:"Ed25519",x:raw.toString("base64url")},format:"jwk"});
const payload=Buffer.concat([Buffer.from(setup+"\n1.0.0\n"),file]);
assert.equal(verify(null,payload,key,Buffer.from(sig.toString("ascii").trim(),"base64")),true);
await mkdir("target/upgrade/base",{recursive:true});
await writeFile("target/upgrade/base/"+setup,file,{flag:"wx"});
console.log("PASS published v1.0.0 setup, pinned SHA-256 and Ed25519 signature accepted by the existing update key");
