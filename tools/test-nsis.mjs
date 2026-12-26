import test from "node:test";
import assert from "node:assert/strict";
import {checkBundle} from "./check-nsis.mjs";

test("installed bytes must match the package; only an exact Tauri NSIS marker may differ from raw",()=>{
  const plain=Buffer.from("source__TAURI_BUNDLE_TYPE_VAR_UNKsuffix");
  const packaged=Buffer.from("source__TAURI_BUNDLE_TYPE_VAR_NSSsuffix");
  assert.equal(checkBundle(plain,packaged,packaged).marker,"UNK -> NSS");
  assert.equal(checkBundle(packaged,packaged,packaged).identical,true);
  for(let i=0;i<packaged.length;i++){
    const wrong=Buffer.from(packaged);
    wrong[i]^=1;
    assert.throws(()=>checkBundle(plain,packaged,wrong));
    assert.throws(()=>checkBundle(plain,wrong,wrong));
  }
  assert.throws(()=>checkBundle(plain,packaged,packaged.subarray(1)));
  assert.throws(()=>checkBundle(plain.subarray(1),packaged,packaged));
});
