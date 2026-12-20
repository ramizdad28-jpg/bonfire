import test from "node:test";
import assert from "node:assert/strict";
import { cropRect } from "../app/ui/avatar.js";
import { callCue, rate } from "../app/ui/call-cues.js";

test("the avatar starts centered and clamps at each edge", () => {
  assert.deepEqual(cropRect(840,480,1), {x:180,y:0,size:480});
  assert.deepEqual(cropRect(480,840,1), {x:0,y:180,size:480});
  assert.deepEqual(cropRect(480,480,2,-300,990), {x:0,y:240,size:240});
  assert.deepEqual(cropRect(480,480,5,990,-100), {x:384,y:0,size:96});
});

test("zoom keeps the selected point when the source has room", () => {
  for (const zoom of [1.5,2,3,4,5]) {
    const {x,y,size}=cropRect(1800,1200,zoom,820,650);
    assert.equal(x+size/2,820);
    assert.equal(y+size/2,650);
  }
});

test("call cues loop from silence and outgoing is quieter", () => {
  const levels = [];
  for (const incoming of [true,false]) {
    const {left,right,duration}=callCue(incoming);
    assert.equal(left.length,duration*rate);
    assert.equal(right.length,left.length);
    let sum=0;
    for (const samples of [left,right]) {
      assert.equal(samples[0],0);
      assert.equal(Math.abs(samples.at(-1)),0);
      for (const value of samples) {
        assert.ok(Math.abs(value)<1);
        sum+=value*value;
      }
    }
    levels.push(Math.sqrt(sum/(2*left.length)));
  }
  assert.ok(levels[0]>levels[1] && levels[1]>.01);
});