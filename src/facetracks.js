// Треки лиц для режима видеофайла. Первый проход собирает боксы YuNet по всем
// кадрам, здесь из них строятся готовые гладкие траектории: { cx, cy, size,
// roll } на каждый кадр. Весь ролик известен заранее, поэтому сглаживание
// симметричное (вперёд и назад) и не отстаёт. Чистые функции, без DOM.

const MATCH_DIST_K = 0.8;     // порог сопоставления, доли размера бокса
const MAX_SIZE_RATIO = 2;     // бокс вдвое больше или меньше — это не то же лицо
const MAX_GAP_S = 0.5;        // пропуски до этого интерполируем
const MIN_TRACK_S = 0.3;      // короче — выбрасываем
const CONFIRM_FRAMES = 3;     // хотя бы столько кадров подряд с детекцией
const MAX_FACES = 10;
const SMOOTH_POS_S = 0.3;     // полная ширина окна для cx/cy
const SMOOTH_SHAPE_S = 0.8;   // и для size/roll
const FADE_S = 0.15;
const TIME_EPS = 2e-3;

/* ─────────────────────── монтажные склейки ────────────────────────
   Подпись кадра — средние RGB по сетке; разница соседних подписей на склейке
   даёт одиночный пик. Быстрое движение держит разницу высокой несколько кадров
   подряд, вспышка даёт два пика рядом, поэтому сравниваем с обоими соседями. */
const GRID = 16;
const CUT_MIN = 0.08;
const CUT_RATIO = 3;

export function frameSignature({ rgba, w, h }){
  const sum = new Float64Array(GRID*GRID*3), n = new Float64Array(GRID*GRID);
  const step = Math.max(1, Math.floor(Math.min(w, h) / (GRID*8)));
  for (let y=0; y<h; y+=step){
    const gy = Math.floor(y*GRID/h);
    for (let x=0; x<w; x+=step){
      const g = gy*GRID + Math.floor(x*GRID/w), i = (y*w + x)*4;
      sum[g*3] += rgba[i]; sum[g*3+1] += rgba[i+1]; sum[g*3+2] += rgba[i+2];
      n[g]++;
    }
  }
  return Float32Array.from(sum, (v, i) => v / Math.max(1, n[Math.floor(i/3)]) / 255);
}

export function signatureDiff(a, b){
  let d = 0;
  for (let i=0; i<a.length; i++) d += Math.abs(a[i] - b[i]);
  return d / a.length;
}

// diffs[i] — отличие кадра i от i-1. Возвращает Set номеров первых кадров
// новых планов.
export function findCuts(diffs){
  const cuts = new Set();
  for (let i=1; i<diffs.length; i++){
    const near = Math.max(i > 1 ? diffs[i-1] : 0, diffs[i+1] ?? 0);
    if (diffs[i] > CUT_MIN && diffs[i] > CUT_RATIO*near) cuts.add(i);
  }
  return cuts;
}

/* ─────────────────────── сборка треков ────────────────────────────── */
// Пары разбираются по глобально минимальной дистанции, но не дальше порога.
// Возвращает массив длиной boxes: индекс трека или -1.
export function matchBoxes(boxes, tracks){
  const pairs = [];
  tracks.forEach((tr, t) => boxes.forEach((b, i) => {
    const big = Math.max(b.size, tr.size), small = Math.min(b.size, tr.size);
    const d = Math.hypot(b.cx - tr.cx, b.cy - tr.cy);
    if (d <= MATCH_DIST_K*big && big <= MAX_SIZE_RATIO*small) pairs.push({ t, i, d });
  }));
  pairs.sort((a, b) => a.d - b.d || a.t - b.t || a.i - b.i);
  const result = new Array(boxes.length).fill(-1), used = new Set();
  for (const p of pairs){
    if (result[p.i] !== -1 || used.has(p.t)) continue;
    result[p.i] = p.t;
    used.add(p.t);
  }
  return result;
}

function toBox(det){
  const [re, le] = det.points;
  const dx = le[0] - re[0], dy = le[1] - re[1], size = Math.max(det.w, det.h);
  return {
    cx: det.x + det.w/2, cy: det.y + det.h/2, size,
    roll: Math.atan2(dy, dx),
    // на профиле глаза почти сливаются, и угол линии между ними — шум
    rollWeight: Math.max(1e-3, Math.hypot(dx, dy) / size),
  };
}

// Локальная линейная регрессия с окном Ханна. В середине трека это обычное
// взвешенное среднее, а у концов, где окно одностороннее, не тянет значение
// назад, как тянуло бы среднее.
export function smooth(times, values, window, weights){
  const half = window/2, out = new Float64Array(values.length);
  let from = 0;
  for (let i=0; i<values.length; i++){
    while (times[i] - times[from] > half) from++;
    let s0 = 0, s1 = 0, s2 = 0, v0 = 0, v1 = 0;
    for (let j=from; j<values.length && times[j]-times[i] <= half; j++){
      const dt = times[j] - times[i];
      const w = (0.5 + 0.5*Math.cos(Math.PI*dt/half)) * (weights ? weights[j] : 1);
      s0 += w; s1 += w*dt; s2 += w*dt*dt; v0 += w*values[j]; v1 += w*dt*values[j];
    }
    const det = s0*s2 - s1*s1;
    out[i] = det > 1e-9*s0*s0 ? (s2*v0 - s1*v1)/det : v0/s0;
  }
  return out;
}

const ANGLE = x => Math.atan2(Math.sin(x), Math.cos(x)); // в -π..π

// Точки трека -> значения на каждом кадре, пропуски линейно.
function finishTrack(tr, frames, cuts){
  const first = tr.points[0].i, last = tr.points.at(-1).i, n = last - first + 1;
  const col = { times: new Float64Array(n) };
  const keys = ['cx', 'cy', 'size', 'roll', 'rollWeight'];
  for (const k of keys) col[k] = new Float64Array(n);
  tr.points.forEach((a, p) => {
    const b = tr.points[p+1];
    if (b) b.roll = a.roll + ANGLE(b.roll - a.roll);
    for (let i=a.i; i<(b ? b.i : a.i+1); i++){
      const k = b ? (frames[i].t - a.t) / (b.t - a.t) : 0;
      for (const key of keys) col[key][i-first] = b ? a[key] + (b[key]-a[key])*k : a[key];
      col.times[i-first] = frames[i].t;
    }
  });
  return {
    times: col.times,
    cx: smooth(col.times, col.cx, SMOOTH_POS_S),
    cy: smooth(col.times, col.cy, SMOOTH_POS_S),
    size: smooth(col.times, col.size, SMOOTH_SHAPE_S).map(v => Math.max(1, v)),
    roll: smooth(col.times, col.roll, SMOOTH_SHAPE_S, col.rollWeight),
    // на склейке и на краях ролика маска не гаснет, а обрывается вместе с планом
    hardStart: first === 0 || cuts.has(first),
    hardEnd: last === frames.length-1 || cuts.has(last+1),
  };
}

function isReal(tr, frames){
  const a = tr.points[0], b = tr.points.at(-1);
  if (b.t + frames[b.i].duration - a.t < MIN_TRACK_S - TIME_EPS) return false;
  let run = 1, best = 1;
  for (let p=1; p<tr.points.length; p++){
    run = tr.points[p].i === tr.points[p-1].i + 1 ? run+1 : 1;
    best = Math.max(best, run);
  }
  return best >= CONFIRM_FRAMES;
}

// При нехватке мест остаются самые крупные и долгие лица.
function limitFaces(tracks, frameCount){
  const load = new Uint8Array(frameCount);
  const span = tr => [tr.points[0].i, tr.points.at(-1).i];
  const weight = tr => tr.points.reduce((s, p) => s + p.size, 0);
  return tracks.map(tr => ({ tr, w: weight(tr) })).sort((a, b) => b.w - a.w).filter(({ tr }) => {
    const [a, b] = span(tr);
    for (let i=a; i<=b; i++) if (load[i] >= MAX_FACES) return false;
    for (let i=a; i<=b; i++) load[i]++;
    return true;
  }).map(x => x.tr);
}

// frames: [{ t, duration, faces, diff }] по порядку; faces — результат YuNet,
// diff — signatureDiff с предыдущим кадром.
export function buildTracks(frames){
  const cuts = findCuts(frames.map(f => f.diff));
  const done = [];
  let active = [];
  frames.forEach((f, i) => {
    const keep = tr => !cuts.has(i) && f.t - tr.points.at(-1).t <= MAX_GAP_S + TIME_EPS;
    done.push(...active.filter(tr => !keep(tr)));
    active = active.filter(keep);

    const boxes = f.faces.map(det => ({ ...toBox(det), i, t: f.t }));
    const match = matchBoxes(boxes, active.map(tr => tr.points.at(-1)));
    const current = active;
    boxes.forEach((b, k) => {
      if (match[k] !== -1) current[match[k]].points.push(b);
      else active = [...active, { points: [b] }];
    });
  });
  done.push(...active);

  const tracks = limitFaces(done.filter(tr => isReal(tr, frames)), frames.length)
    .map(tr => finishTrack(tr, frames, cuts))
    // слева направо среди появившихся одновременно: определяет "первое лицо"
    .sort((a, b) => a.times[0] - b.times[0] || a.cx[0] - b.cx[0]);
  assignRigs(tracks);
  return tracks;
}

// Номер маски для трека. Освободившаяся маска достаётся ближайшему новому
// треку: человек после паузы или склейки остаётся в той же маске, а новые
// (случайные) появляются, только когда заняты все прежние.
function assignRigs(tracks){
  const rigs = []; // последний трек каждой маски
  const end = tr => tr.times.at(-1);
  for (let i=0; i<tracks.length;){
    let j = i;
    while (j < tracks.length && tracks[j].times[0] === tracks[i].times[0]) j++;
    const fresh = tracks.slice(i, j);
    const pairs = fresh.flatMap(tr => rigs.map((prev, r) => ({ tr, r, prev })))
      .filter(p => end(p.prev) < p.tr.times[0])
      .map(p => ({ ...p, d: Math.hypot(p.tr.cx[0] - p.prev.cx.at(-1), p.tr.cy[0] - p.prev.cy.at(-1)) }))
      .sort((a, b) => a.d - b.d);
    const used = new Set();
    for (const { tr, r } of pairs){
      if (tr.rig !== undefined || used.has(r)) continue;
      tr.rig = r; used.add(r);
    }
    for (const tr of fresh){
      if (tr.rig === undefined) tr.rig = rigs.length;
      rigs[tr.rig] = tr;
    }
    i = j;
  }
}

// Поза трека в момент t или null, если лица в этот момент нет.
export function sampleTrack(tr, t){
  const T = tr.times, n = T.length;
  if (t < T[0] - TIME_EPS || t > T[n-1] + TIME_EPS) return null;
  let lo = 0, hi = n-1;
  while (hi - lo > 1){
    const mid = (lo + hi) >> 1;
    if (T[mid] <= t) lo = mid; else hi = mid;
  }
  const k = hi === lo ? 0 : Math.min(1, Math.max(0, (t - T[lo]) / (T[hi] - T[lo])));
  const at = a => a[lo] + (a[hi] - a[lo])*k;
  const fadeIn = tr.hardStart ? 1 : (t - T[0]) / FADE_S;
  const fadeOut = tr.hardEnd ? 1 : (T[n-1] - t) / FADE_S;
  return { cx: at(tr.cx), cy: at(tr.cy), size: at(tr.size), roll: at(tr.roll),
           opacity: Math.min(1, Math.max(0, Math.min(fadeIn, fadeOut))) };
}
