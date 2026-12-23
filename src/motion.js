// Сдвиг фона между соседними кадрами (панорамирование камеры) для режима
// видеофайла: Лукас-Канаде по пирамиде, только перенос. Чистые функции, без DOM.

const LEVELS = 4;
const ITERATIONS = 8;
const CHECK_FROM = 2, CHECK_GAIN = 0.7;
const MIN_AREA = 0.15; // если фона меньше, судить о камере не по чему

export function toGray({ rgba, w, h }){
  const data = new Float32Array(w*h);
  for (let i=0; i<data.length; i++) data[i] = 0.299*rgba[i*4] + 0.587*rgba[i*4+1] + 0.114*rgba[i*4+2];
  return { data, w, h };
}

function half({ data, w, h }){
  const W = w >> 1, H = h >> 1, out = new Float32Array(W*H);
  for (let y=0; y<H; y++) for (let x=0; x<W; x++){
    const i = 2*y*w + 2*x;
    out[y*W + x] = (data[i] + data[i+1] + data[i+w] + data[i+w+1]) / 4;
  }
  return { data: out, w: W, h: H };
}

function refine(a, b, d, isExcluded){
  const { w, h } = a, A = a.data, B = b.data;
  let scale = Infinity; // порог выбросов: свой фон у движущихся людей не должен тянуть сдвиг
  for (let it=0; it<ITERATIONS; it++){
    let xx = 0, xy = 0, yy = 0, ex = 0, ey = 0, sum = 0, n = 0;
    for (let y=1; y<h-1; y++){
      const v = y + d.y, y0 = Math.floor(v), fy = v - y0;
      if (y0 < 0 || y0 >= h-1) continue;
      for (let x=1; x<w-1; x++){
        const u = x + d.x, x0 = Math.floor(u), fx = u - x0;
        if (x0 < 0 || x0 >= w-1 || isExcluded(x/w, y/h)) continue;
        const i = y*w + x, j = y0*w + x0;
        const e = (B[j]*(1-fx) + B[j+1]*fx)*(1-fy) + (B[j+w]*(1-fx) + B[j+w+1]*fx)*fy - A[i];
        const gx = (A[i+1] - A[i-1])/2, gy = (A[i+w] - A[i-w])/2;
        const q = e/scale, k = 1/((1 + q*q)*(1 + q*q));
        xx += k*gx*gx; xy += k*gx*gy; yy += k*gy*gy;
        ex += k*gx*e; ey += k*gy*e;
        sum += Math.abs(e); n++;
      }
    }
    const det = xx*yy - xy*xy;
    if (n < MIN_AREA*w*h || det <= 1e-3*(xx + yy)*(xx + yy) || xx + yy < n*0.05) return null; // нет фона или на нём нет деталей
    const sx = (yy*ex - xy*ey)/det, sy = (xx*ey - xy*ex)/det;
    d = { x: d.x - sx, y: d.y - sy };
    scale = Math.max(4, 1.5*sum/n);
    if (it > 0 && Math.hypot(sx, sy) < 0.01) break;
  }
  return d;
}

// Средняя разница кадров при целом сдвиге d
function meanError(a, b, d, isExcluded){
  const dx = Math.round(d.x), dy = Math.round(d.y), { w, h } = a;
  let sum = 0, n = 0;
  for (let y=Math.max(0, -dy); y<Math.min(h, h-dy); y+=2) for (let x=Math.max(0, -dx); x<Math.min(w, w-dx); x+=2){
    if (isExcluded(x/w, y/h)) continue;
    sum += Math.abs(b.data[(y+dy)*w + x+dx] - a.data[y*w + x]); n++;
  }
  return n ? sum/n : Infinity;
}

// Куда сместился фон от a к b, в пикселях a. isExcluded(x, y) — точка (доли
// кадра) закрыта человеком. Без уверенной оценки — ноль.
export function estimateShift(a, b, isExcluded = () => false){
  const pyramid = [[a, b]];
  for (let i=1; i<LEVELS; i++) pyramid.push(pyramid[i-1].map(half));
  let d = { x: 0, y: 0 };
  for (let i=LEVELS-1; i>=0; i--){
    d = refine(...pyramid[i], d, isExcluded);
    if (!d) return { x: 0, y: 0 };
    if (i > 0) d = { x: d.x*2, y: d.y*2 };
  }
  if (Math.hypot(d.x, d.y) < CHECK_FROM) return d;
  // при рывке камеры поиск может сойтись не туда: большой сдвиг должен заметно
  // лучше совмещать кадры, чем нулевой
  const zero = { x: 0, y: 0 };
  return meanError(a, b, d, isExcluded) < CHECK_GAIN*meanError(a, b, zero, isExcluded) ? d : zero;
}
