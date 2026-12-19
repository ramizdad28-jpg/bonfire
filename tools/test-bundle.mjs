import assert from "node:assert/strict";
import { bundledOffer } from "../app/ui/voice.js";

const audio = "urn:ietf:params:rtp-hdrext:ssrc-audio-level";
const video = "urn:3gpp:video-orientation";
const mid = "urn:ietf:params:rtp-hdrext:sdes:mid";
const previous = { sdp: "a=extmap:2 " + audio + "\r\n" };
const offer = { type: "offer", sdp: [
  "a=group:BUNDLE 0 1", "m=video 9 UDP/TLS/RTP/SAVPF 96",
  "a=extmap:2/sendonly " + video + " attr", "a=extmap:1 " + mid,
  "m=audio 9 UDP/TLS/RTP/SAVPF 111", "a=extmap:2 " + audio, "a=extmap:4 " + mid, ""
].join("\r\n") };
const fixed = bundledOffer(offer, previous);
assert.equal(fixed.sdp, offer.sdp.replace("2/sendonly", "3/sendonly").replace("extmap:4 ", "extmap:1 "));
assert.equal(bundledOffer(fixed, previous), fixed);
assert.equal(bundledOffer(fixed, null), fixed);
