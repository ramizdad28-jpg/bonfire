// Coordinates are in original image pixels, independent of display DPI and window size.
export function cropRect(width, height, zoom, cx = width / 2, cy = height / 2) {
  const size = Math.min(width, height) / Math.max(1, zoom);
  const x = Math.max(0, Math.min(width - size, cx - size / 2));
  const y = Math.max(0, Math.min(height - size, cy - size / 2));
  return {x, y, size};
}

const maxBytes = 512 * 1024;
function renderFrame(image, rect, size) {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext("2d");
  ctx.imageSmoothingQuality = "high";
  // Never send pixels from outside the indicated circle, even in a full-size view.
  ctx.beginPath();
  ctx.arc(size/2, size/2, size/2, 0, Math.PI*2);
  ctx.clip();
  ctx.drawImage(image, rect.x, rect.y, rect.size, rect.size, 0, 0, size, size);
  return new Promise((resolve, reject) => canvas.toBlob(
    blob => blob ? resolve(blob) : reject(Error("Не удалось сохранить фото")), "image/webp", .9));
}

// Animated WebP uses full, non-blended frames here. The browser handles decoding
// and compression. Only copy image chunks, without source metadata.
const le32 = n => new Uint8Array([n, n >>> 8, n >>> 16, n >>> 24]);
const le24 = n => le32(n).slice(0, 3);
function chunk(tag, parts) {
  const data = new Blob(parts);
  return new Blob([tag, le32(data.size), data, new Uint8Array(data.size % 2)]);
}
function pictureChunks(buffer) {
  const view = new DataView(buffer);
  const parts = [];
  for (let i=12; i+8 <= buffer.byteLength;) {
    const tag = String.fromCharCode(...new Uint8Array(buffer, i, 4));
    const length = view.getUint32(i+4, true);
    const end = i + 8 + length + length%2;
    if (["ALPH","VP8 ","VP8L"].includes(tag)) parts.push(buffer.slice(i,end));
    i = end;
  }
  if (!parts.length) throw Error("Нет кадров");
  return parts;
}
async function animatedCrop(file, rect, signal) {
  const decoder = new ImageDecoder({data: await file.arrayBuffer(), type:file.type, preferAnimation:true});
  try {
    await decoder.tracks.ready;
    const track = decoder.tracks.selectedTrack;
    if (!track?.animated || track.frameCount < 2) return null;
    if (track.frameCount > 160) throw Error("Слишком много кадров");
    const size = 160;
    const dim = le24(size - 1);
    const loop = Number.isFinite(track.repetitionCount) ? track.repetitionCount + 1 : 0;
    const chunks = [
      chunk("VP8X", [new Uint8Array([0x12,0,0,0]),dim,dim]),
      chunk("ANIM", [le32(0),le32(loop).slice(0,2)])
    ];
    let bytes = 12 + chunks[0].size + chunks[1].size;
    for (let i=0; i<track.frameCount; i++) {
      signal.throwIfAborted();
      const {image} = await decoder.decode({frameIndex:i});
      try {
        const duration = Math.min(0xffffff, Math.round((image.duration || 100000)/1000));
        const frame = await renderFrame(image, rect, size);
        const data = chunk("ANMF", [new Uint8Array(6),dim,dim,le24(duration),new Uint8Array([2]),
          ...pictureChunks(await frame.arrayBuffer())]);
        bytes += data.size;
        if (bytes > maxBytes) throw Error("Слишком большой файл");
        chunks.push(data);
      } finally { image.close(); }
    }
    return new Blob(["RIFF", le32(bytes-8), "WEBP", ...chunks], {type:"image/webp"});
  } finally { decoder.close(); }
}
async function hasAnimation(file) {
  if (file.type === "image/gif" || file.type === "image/apng") return true;
  if (file.type !== "image/webp") return false;
  const header = new Uint8Array(await file.slice(0,21).arrayBuffer());
  return String.fromCharCode(...header.slice(12,16)) === "VP8X" && (header[20] & 2) !== 0;
}

export async function cropAvatar(file) {
  if (file.size > 25*1024*1024) throw Error("Выбери фото до 25 МБ");
  const $ = id => document.getElementById(id);
  const dialog = $("avatarCrop"), stage = $("cropStage"), slider = $("cropZoom");
  const apply = $("cropApply"), notice = $("cropNotice");
  if (dialog.open) return null;
  const url = URL.createObjectURL(file);
  const source = new Image();
  source.src = url;
  try {
    try { await source.decode(); } catch { throw Error("Не получилось открыть фото. Попробуй другое."); }
    if (dialog.open) return null;
    const w = source.naturalWidth, h = source.naturalHeight;
    if (!w || !h || w*h > 64000000) throw Error("Уменьши разрешение фото");
    const animated = await hasAnimation(file);
    const controller = new AbortController();
    const {signal} = controller;
    const on = (target, type, fn) => target.addEventListener(type, fn, {signal});
    const images = dialog.querySelectorAll("img");
    images.forEach(img => img.src = url);
    let rect, drag, result = null, busy = false, still = false;
    function draw(next) {
      rect = next;
      images.forEach(img => {
        const main = stage.contains(img);
        const fraction = main ? .84 : 1, inset = (1 - fraction)/2;
        const ratio = fraction / rect.size;
        img.style.width = w * ratio * 100 + "%";
        img.style.height = h * ratio * 100 + "%";
        img.style.left = (inset - rect.x*ratio) * 100 + "%";
        img.style.top = (inset - rect.y*ratio) * 100 + "%";
      });
      slider.value = Math.round(Math.min(w,h) / rect.size * 100);
      $("cropPercent").textContent = slider.value + "%";
    }
    const scale = () => rect.size / (.84 * stage.getBoundingClientRect().width);
    function zoom(value) {
      if (busy) return;
      draw(cropRect(w,h,Math.max(100,Math.min(500,value))/100,rect.x+rect.size/2,rect.y+rect.size/2));
    }
    function move(start, dx, dy) {
      if (busy) return;
      draw(cropRect(w,h,Math.min(w,h)/start.size,
        start.x+start.size/2-dx*scale(), start.y+start.size/2-dy*scale()));
    }
    on(stage, "pointerdown", e => {
      if (busy || e.button !== 0 || !e.isPrimary) return;
      stage.setPointerCapture(e.pointerId);
      drag = {id:e.pointerId,x:e.clientX,y:e.clientY,rect};
    });
    on(stage, "pointermove", e => {
      if (drag?.id === e.pointerId) move(drag.rect,e.clientX-drag.x,e.clientY-drag.y);
    });
    on(stage, "lostpointercapture", () => {drag = null;});
    on(stage, "wheel", e => {
      e.preventDefault();
      zoom(+slider.value - Math.sign(e.deltaY)*10);
    });
    on(stage, "keydown", e => {
      const d = e.shiftKey ? 10 : 1;
      const delta = {ArrowLeft:[-d,0],ArrowRight:[d,0],ArrowUp:[0,-d],ArrowDown:[0,d]}[e.key];
      if (delta) { e.preventDefault(); move(rect,...delta); }
    });
    on(dialog, "keydown", e => e.stopPropagation());
    on(slider,"input",()=>zoom(+slider.value));
    on($("cropLess"),"click",()=>zoom(+slider.value-10));
    on($("cropMore"),"click",()=>zoom(+slider.value+10));
    on($("cropReset"),"click",()=>{if (!busy) draw(cropRect(w,h,1));});
    on($("cropCancel"),"click",()=>dialog.close());
    on(apply,"click",async()=>{
      if (busy) return;
      apply.disabled = slider.disabled = busy = true;
      notice.textContent = "Готовлю аватар…";
      try {
        let blob;
        if (animated && !still) {
          try { blob = await animatedCrop(file,rect,signal); }
          catch {
            if (signal.aborted) return;
            still = true;
            notice.textContent = "Не удалось уместить анимацию в 512 КБ или прочитать её. Можно взять первый кадр.";
            apply.textContent = "Взять первый кадр";
            return;
          }
        }
        blob ??= await renderFrame(source,rect,320);
        if (blob.size > maxBytes) throw Error();
        if (signal.aborted || !dialog.open) return;
        result = blob;
        dialog.close();
      } catch {
        if (!signal.aborted) notice.textContent = "Не получилось сохранить этот кадр. Попробуй другое фото.";
      } finally {
        if (!signal.aborted) apply.disabled = slider.disabled = busy = false;
      }
    });
    notice.textContent = "";
    apply.textContent = "Применить";
    apply.disabled = slider.disabled = false;
    draw(cropRect(w,h,1));
    try {
      dialog.showModal();
      stage.focus({preventScroll:true});
      await new Promise(resolve => on(dialog,"close",resolve));
      return result;
    } finally {
      controller.abort();
      images.forEach(img => img.removeAttribute("src"));
    }
  } finally { URL.revokeObjectURL(url); }
}