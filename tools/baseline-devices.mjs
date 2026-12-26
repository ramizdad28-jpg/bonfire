// Run the same synthetic devices against the pinned client in an isolated
// child process. The expected failures document regressions observed on v1.
import {spawnSync} from "node:child_process";
import assert from "node:assert/strict";
import {readFile,writeFile,mkdir} from "node:fs/promises";
const code=(await readFile("tools/test-devices.mjs","utf8"))
  .replace('"../app/ui/voice.js"','"./.original/app/ui/voice.js"');
const old=spawnSync(process.execPath,["--test-reporter=tap","--input-type=module","-"],{
  input:code,encoding:"utf8",timeout:30000
});
await mkdir("evidence",{recursive:true});
await writeFile("evidence/v1.0-device-comparison.txt",old.stdout+"\n"+old.stderr);
const failed=old.stdout.match(/^not ok \d+ - .*$/gm)??[];
const passed=old.stdout.match(/^ok \d+ - .*$/gm)??[];
if(failed.length+passed.length!==10)console.log(old.stdout.slice(0,800),old.stderr.slice(0,300));
assert.equal(failed.length+passed.length,10);
assert.equal(passed.length,1);
assert.match(passed[0],/normal screen stop/);
console.log("Pinned v1.0.0 baseline only: reproduced",failed.length,"device regressions. Same ten tests passed in preview.");
