// Zareg call cues. The app and the WAV previews render the same original score.
// Notes are [start in beats, MIDI key, level, decay time in seconds, stereo pan].
const incoming = [
  [0,50,.42,.49,-.1], [0,57,.22,.46,.2], [0,69,.85,.25,-.2],
  [.5,76,.76,.24,.14], [.83,78,.78,.29,.26], [1.5,73,.74,.36,-.16],
  [2,55,.4,.52,.12], [2,62,.27,.39,-.2], [2,71,.75,.22,-.23],
  [2.5,74,.81,.29,.12], [3,69,.64,.36,.25], [3.25,66,.42,.36,-.12],
  [4,50,.4,.58,0], [4,61,.19,.52,.15], [4,64,.24,.53,-.2],
  [4,69,.77,.34,-.16], [4.5,76,.62,.27,.05], [4.83,78,.61,.27,.24],
  [5.5,74,.77,.52,-.04]
];
const outgoing = [
  [0,50,.33,.41,-.09], [0,57,.47,.34,.12], [0,64,.68,.26,-.16],
  [.74,66,.66,.33,.18], [.74,57,.35,.3,-.08], [1.5,62,.32,.4,.04]
];
export const rate = 24000;
const cache = new Map();
export function callCue(isIncoming) {
  if (cache.has(isIncoming)) return cache.get(isIncoming);
  const duration=isIncoming ? 4.8 : 3.6;
  const length=Math.round(duration*rate);
  const left=new Float32Array(length), right=new Float32Array(length);
  const beat=isIncoming ? .4 : .54;
  const tau=Math.PI*2;
  for (const [at,key,level,decay,pan] of (isIncoming ? incoming : outgoing)) {
    const freq=440*2**((key-69)/12);
    const start=Math.round(at*beat*rate);
    const end=Math.min(length,start+Math.ceil(decay*6*rate));
    for (let i=start;i<end;i++) {
      const t=(i-start)/rate;
      const phase=tau*freq*(t+.00034*(1-Math.exp(-t*48)));
      const attack=1-Math.exp(-t*(isIncoming?150:74));
      const body=Math.sin(phase)+.23*Math.sin(phase*1.003);
      const bell=.32*Math.sin(phase*2.005)+.16*Math.sin(phase*3.012)+.09*Math.sin(phase*4.18);
      const signal=level*attack*Math.exp(-t/decay)*
        (body+(isIncoming?1:.5)*bell*Math.exp(-t*9));
      left[i]+=signal*(1-pan);
      right[i]+=signal*(1+pan);
    }
  }
  // Short stereo reflections, then a silent gap between phrases.
  let peak=0;
  for(let i=0;i<length;i++){
    if(i>3168)left[i]+=.145*right[i-3168];
    if(i>4080)right[i]+=.155*left[i-4080];
    const fade=Math.min(1,(length-i-1)/(.3*rate));
    left[i]*=fade; right[i]*=fade;
    peak=Math.max(peak,Math.abs(left[i]),Math.abs(right[i]));
  }
  const scale=(isIncoming ? .55 : .36)/peak;
  for(let i=0;i<length;i++){left[i]*=scale;right[i]*=scale;}
  const cue={duration,left,right};
  cache.set(isIncoming,cue);
  return cue;
}