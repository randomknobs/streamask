// Доводка слоя маски перед композитом в режиме видеофайла: яркость под лицо в
// кадре и мягкие края. На CPU и без ctx.filter, которого нет в Safari; работает
// только с областью вокруг лица. Чистые функции, без DOM.

const BLUR_K = 1/100;         // sigma размытия краёв в долях размера лица
const BLUR_MAX = 0.6;         // потолок sigma в px: крупное лицо должно оставаться резким
const LUMA_BOX = 0.4;         // полусторона области замера яркости, доли размера лица
const GAIN_STRENGTH = 0.8;    // 1 — полностью сравнять яркость с лицом
const GAIN_MIN = 0.35, GAIN_MAX = 1.6;
const GAIN_SMOOTH_S = 0.3;    // иначе яркость мерцала бы вместе с узором

const blurSigma = size => Math.min(BLUR_MAX, size*BLUR_K);
const luma = (r, g, b) => 0.2126*r + 0.7152*g + 0.0722*b;

function clipRect(cx, cy, half, W, H){
  const x = Math.max(0, Math.floor(cx - half)), y = Math.max(0, Math.floor(cy - half));
  return { x, y, w: Math.min(W, Math.ceil(cx + half)) - x, h: Math.min(H, Math.ceil(cy + half)) - y };
}

// Область кадра, куда может попасть маска. null — лицо целиком за кадром.
export function maskRegion({ cx, cy, size }, maxRadius, W, H){
  const r = clipRect(cx, cy, size*maxRadius + 4*blurSigma(size) + 2, W, H);
  return r.w > 0 && r.h > 0 ? r : null;
}

// Где мерить яркость лица. null — середина лица уже за краем кадра.
export function faceRegion({ cx, cy, size }, W, H){
  const r = clipRect(cx, cy, size*LUMA_BOX, W, H);
  return r.w > 0 && r.h > 0 ? r : null;
}

// Средняя яркость непрозрачного RGBA (0..255)
export function meanLuma(rgba){
  let s = 0;
  for (let i=0; i<rgba.length; i+=4) s += luma(rgba[i], rgba[i+1], rgba[i+2]);
  return s / (rgba.length/4);
}

// Одномерный box blur с дробным радиусом. Три прохода почти неотличимы от
// гауссова размытия, цена не зависит от радиуса.
function boxLine(src, dst, start, stride, n, r, a){
  const norm = 1 / (2*r + 1 + 2*a);
  const at = i => i < 0 || i >= n ? 0 : src[start + i*stride];
  let sum = 0;
  for (let i=-r; i<=r; i++) sum += at(i);
  for (let i=0; i<n; i++){
    dst[start + i*stride] = (sum + a*(at(i-r-1) + at(i+r+1))) * norm;
    sum += at(i+r+1) - at(i-r);
  }
}

export function blurRGBA(buf, w, h, sigma){
  if (sigma < 0.2) return buf;
  const v = sigma*sigma/3; // дисперсия одного из трёх проходов
  const r = Math.floor(0.5*Math.sqrt(12*v + 1) - 0.5);
  const a = (v*(2*r+1) - r*(r+1)*(2*r+1)/3) / (2*((r+1)*(r+1) - v));
  let src = buf, dst = new Float32Array(buf.length);
  for (let pass=0; pass<3; pass++){
    for (let y=0; y<h; y++) for (let c=0; c<4; c++) boxLine(src, dst, y*w*4 + c, 4, w, r, a);
    [src, dst] = [dst, src];
    for (let x=0; x<w; x++) for (let c=0; c<4; c++) boxLine(src, dst, x*4 + c, w*4, h, r, a);
    [src, dst] = [dst, src];
  }
  return src;
}

// Коэффициент яркости одной маски, сглаженный по времени видео.
export function createGain(){
  let value = null, last = 0;
  return {
    reset(){ value = null; },
    // faceLuma === null — лица не видно, держим прежний коэффициент
    update(faceLuma, maskLuma, t){
      if (faceLuma === null) return value ?? 1;
      const want = Math.min(GAIN_MAX, Math.max(GAIN_MIN, Math.pow((faceLuma + 1)/(maskLuma + 1), GAIN_STRENGTH)));
      value = value === null ? want : value + (want - value)*(1 - Math.exp(-Math.max(0, t - last)/GAIN_SMOOTH_S));
      last = t;
      return value;
    },
  };
}

// pixels — область из gl.readPixels: premultiplied, строки снизу вверх и маска
// зеркальная (см. toWorld), поэтому разворачиваем по обеим осям.
// out — Uint8ClampedArray (ImageData.data) того же размера, что region.
// gainFor(maskLuma) вызывается с яркостью самой маски в области лица.
export function finishLayer(pixels, region, pose, gainFor, out){
  const { x, y, w, h } = region;
  let buf = new Float32Array(w*h*4);
  const half = pose.size*LUMA_BOX;
  let lum = 0, alpha = 0;
  for (let j=0; j<h; j++){
    const inY = Math.abs(y + j + 0.5 - pose.cy) <= half;
    for (let i=0; i<w; i++){
      const s = ((h-1-j)*w + (w-1-i))*4, d = (j*w + i)*4;
      buf[d] = pixels[s]; buf[d+1] = pixels[s+1]; buf[d+2] = pixels[s+2]; buf[d+3] = pixels[s+3];
      if (inY && Math.abs(x + i + 0.5 - pose.cx) <= half){
        lum += luma(buf[d], buf[d+1], buf[d+2]); alpha += buf[d+3];
      }
    }
  }
  const gain = alpha > 0 ? gainFor(lum*255/alpha) : 1;
  buf = blurRGBA(buf, w, h, blurSigma(pose.size));
  for (let d=0; d<buf.length; d+=4){
    const a = buf[d+3];
    if (a < 0.5){ out[d] = out[d+1] = out[d+2] = out[d+3] = 0; continue; }
    const k = gain*255/a; // ImageData хранит цвет без умножения на альфу
    out[d] = buf[d]*k; out[d+1] = buf[d+1]*k; out[d+2] = buf[d+2]*k; out[d+3] = a;
  }
}
