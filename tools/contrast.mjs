// Read the actual computed foreground and composite backgrounds, including hover/selection.
import assert from "node:assert/strict";
export async function inspectContrast(page, theme, screen, selectors, rows) {
  const values=await page.evaluate(({theme,screen,selectors})=>{
    const over=(p,q)=>p.slice(0,3).map((v,i)=>v*p[3]+q[i]*(1-p[3])).concat(1);
    const rgb=value=>{
      const c=document.createElement("canvas");
      c.width=c.height=1;
      const ctx=c.getContext("2d");
      ctx.fillStyle=value;ctx.fillRect(0,0,1,1);
      const [r,g,b,a]=ctx.getImageData(0,0,1,1).data;
      return [r,g,b,a/255];
    };
    const lum=rgb=>[.2126,.7152,.0722].reduce((sum,k,i)=>{
      const v=rgb[i]/255;
      return sum+k*(v<=.04045?v/12.92:((v+.055)/1.055)**2.4);
    },0);
    const sample=selector=>{
      const sel=selector.replace("::placeholder","");
      const node=[...document.querySelectorAll(sel)].find(n=>n.getClientRects().length);
      if(!node)throw Error(theme+"/"+screen+" missing visible "+sel);
      const path=[];
      for(let n=node;n;n=n.parentElement) {
        const s=getComputedStyle(n);
        const bg=rgb(s.backgroundColor);
        path.unshift({bg,opacity:Number(s.opacity)});
        if(bg[3]===1)break;
      }
      if(path[0].bg[3]!==1)throw Error("Non-solid background "+selector);
      const bg=path.reduce((b,x)=>over(x.bg,b),[255,255,255,1]);
      const style=getComputedStyle(node,sel===selector?null:"::placeholder");
      const ink=rgb(style.color);
      ink[3]*=path.reduce((v,s)=>v*s.opacity,1);
      const fg=over(ink,bg);
      const a=lum(fg),b=lum(bg);
      const ratio=(Math.max(a,b)+.05)/(Math.min(a,b)+.05);
      return {theme,screen,selector,ink:style.color,background:bg.slice(0,3).map(Math.round),ratio:Math.floor(100*ratio)/100};
    };
    return selectors.map(sample);
  },{theme,screen,selectors});
  rows.push(...values);
}
export function checkContrast(rows){
  const themes=new Set(rows.map(r=>r.theme));
  assert.equal(themes.size,6);
  for(const name of themes){
    const group=rows.filter(r=>r.theme===name);
    assert.deepEqual([...new Set(group.map(row=>row.screen))],["chat","call","profile","settings","error"]);
    console.log("Contrast",name,group.length,"samples; lowest",Math.min(...group.map(r=>r.ratio)));
  }
  assert.deepEqual(rows.filter(v=>v.ratio<4.5),[]);
}
