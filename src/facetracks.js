// Треки лиц для режима видеофайла. Первый проход собирает боксы YuNet и мимику
// по всем кадрам, здесь из них строятся готовые гладкие траектории: { cx, cy,
// size, roll, yaw, pitch, blend } на каждый кадр. Весь ролик известен заранее, поэтому
// сглаживание симметричное (вперёд и назад) и не отстаёт. Чистые функции, без DOM.

import { SCORE_NEW } from './yunet.js';
import { headAngles, profileYaw, planeRoll, eyeLineLean, noseAt } from './canonical.js';

const MATCH_DIST_K = 0.8;     // порог сопоставления, доли размера бокса
const MAX_SIZE_RATIO = 2;     // бокс вдвое больше или меньше — это не то же лицо
const LOW_MATCH_DIST_K = 0.5; // для неуверенных детекций строже: среди них больше ложных
const LOW_WEIGHT = 0.3;       // и в сглаживании они весят меньше
const MAX_GAP_S = 1;          // пропуски до этого интерполируем
const MAX_EXTEND_S = 1.5;     // столько ведём лицо, ушедшее за край кадра
const VELOCITY_S = 0.3;       // по стольким секундам меряем его скорость
const EDGE_MARGIN = 0.1;      // "у края": бокс не дальше этого от края, доли размера
const CUT_MARGIN = 0.04;      // бокс ближе этого к краю — лицо обрезано, доли размера
const CUT_REFERENCE = 9;      // по стольким целым кадрам берём его настоящий размер
const EDGE_AHEAD_S = 0.15;    // или дошёл бы до него за это время
const PAN_MIN = 0.05;         // камера движется, если фон быстрее этого, доли кадра в секунду
const DUPLICATE_DIST_K = 0.6; // достроенный хвост ближе этого к новому треку — тот же человек
const MIN_TRACK_S = 0.3;      // короче — выбрасываем
const CONFIRM_FRAMES = 3;     // хотя бы столько кадров подряд с детекцией
const MAX_FACES = 10;
const SMOOTH_POS_S = 0.3;     // полная ширина окна для cx/cy
const SMOOTH_SHAPE_S = 0.8;   // и для size/roll
const SMOOTH_TURN_S = 0.5;    // и для yaw/pitch
const TURN_MEDIAN = 5;        // детекций в окне медианы перед сглаживанием
const DEG = Math.PI/180;
const MAX_YAW = 50*DEG, MAX_YAW_BIG = 80*DEG, MAX_PITCH = 25*DEG;
const BIG_FROM = 110, BIG_SIZE = 150; // px: между ними плавно включается всё, что ниже про профиль
const PROFILE = [30*DEG, 45*DEG];     // с такого yaw лицо считаем по носу, а не по глазам
const MESH_FADE_S = 0.3;      // за столько поза из FaceLandmarker сменяется позой из YuNet
const MESH_SPIKE = 15*DEG;    // меш точнее пяти точек, медиана нужна ему только от явных срывов
const MESH_MIN_RUN = 3;       // кадров подряд, иначе это случайное срабатывание
const TURN_FULL_SIZE = 60;    // px: на лицах мельче точки шумят, веса и сам поворот меньше
const TURN_HALF_SIZE = 30;    // с этого размера поворот вдвое слабее
const FADE_S = 0.15;
const SMOOTH_BLEND_S = 0.1;   // короткое окно: моргание длится 3-5 кадров
const BLEND_GAIN = 1.5;       // на мелких лицах мимика в натуральную величину не видна
const BLEND_DECAY_S = 0.25;   // за столько мимика без данных сходит к нулю
const TIME_EPS = 2e-3;

// Что берём из blendshapes FaceLandmarker
export const BLEND_KEYS = ['jawOpen', 'jawLeft', 'jawRight', 'mouthFunnel', 'mouthPucker', 'mouthLeft', 'mouthRight',
  'mouthSmileLeft', 'mouthSmileRight', 'eyeBlinkLeft', 'eyeBlinkRight', 'browDownLeft', 'browDownRight'];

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
// tracks: массивы возможных положений { cx, cy, size }. Возвращает массив
// длиной boxes: индекс трека или -1.
export function matchBoxes(boxes, tracks, distK = MATCH_DIST_K){
  const pairs = [];
  tracks.forEach((places, t) => boxes.forEach((b, i) => {
    for (const p of places){
      const big = Math.max(b.size, p.size), small = Math.min(b.size, p.size);
      const d = Math.hypot(b.cx - p.cx, b.cy - p.cy);
      if (d <= distK*big && big <= MAX_SIZE_RATIO*small) pairs.push({ t, i, d });
    }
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

const clamp = (v, max) => Math.min(max, Math.max(-max, v));
const smoothstep = (a, b, x) => { const k = Math.min(1, Math.max(0, (x-a)/(b-a))); return k*k*(3 - 2*k); };
const bigness = size => smoothstep(BIG_FROM, BIG_SIZE, size);
const profileness = (size, yaw) => bigness(size)*smoothstep(...PROFILE, Math.abs(yaw));

// Углы по пяти точкам. На крупном лице в профиль — по выносу носа, и центр маски
// сдвигается так, чтобы её нос совпал с настоящим: бокс тянется до уха, и по
// нему одному маска уезжала бы назад. shift и nose — в долях размера.
function turnOf(det, box){
  const { yaw: fitted, pitch } = headAngles(det.points), side = profileYaw(det.points, box);
  const yaw = fitted + (side - fitted)*profileness(box.size, side);
  const face = { ...box, yaw: clamp(yaw, MAX_YAW_BIG), pitch: clamp(pitch, MAX_PITCH) };
  face.roll = planeRoll(det.points, face.yaw, face.pitch);
  const [x, y] = noseAt(face), [nx, ny] = det.points[2], k = profileness(box.size, yaw)/box.size;
  return {
    yaw, pitch, tilt: face.roll,
    shiftX: (nx - x)*k, shiftY: (ny - y)*k,
    noseX: (nx - box.cx)/box.size, noseY: (ny - box.cy)/box.size,
  };
}
const TURN_KEYS = ['yaw', 'pitch', 'shiftX', 'shiftY', 'noseX', 'noseY'];

function toBox(det){
  const [re, le] = det.points;
  const dx = le[0] - re[0], dy = le[1] - re[1], size = Math.max(det.w, det.h);
  const box = { cx: det.x + det.w/2, cy: det.y + det.h/2, size };
  return {
    det, ...box, w: det.w, h: det.h,
    roll: Math.atan2(dy, dx),
    // на профиле глаза почти сливаются, и угол линии между ними — шум
    rollWeight: Math.max(1e-3, Math.hypot(dx, dy) / size),
    sure: det.score >= SCORE_NEW,
    weight: det.score >= SCORE_NEW ? 1 : LOW_WEIGHT,
    ...turnOf(det, box),
    mesh: det.mesh ?? null,
    turnWeight: det.score * Math.min(1, size/TURN_FULL_SIZE)**2,
    tiltWeight: det.score,
    blend: det.blend ?? null,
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

// Наклон прямой, проведённой по точкам (МНК)
function slope(times, values){
  const n = times.length, mt = times.reduce((s, v) => s + v, 0)/n, mv = values.reduce((s, v) => s + v, 0)/n;
  let a = 0, b = 0;
  for (let i=0; i<n; i++){ a += (times[i]-mt)*(values[i]-mv); b += (times[i]-mt)**2; }
  return b > 0 ? a/b : 0;
}

/* ─────────────────────── движение камеры ──────────────────────────── */
// Сдвиг фона на каждом кадре относительно предыдущего; пока камера стоит,
// ровно ноль, иначе в хвостах копился бы шум оценки.
function cameraPan(frames, cuts, { W, H }){
  const min = PAN_MIN*Math.min(W, H), half = VELOCITY_S/2;
  return frames.map((f, i) => {
    if (i === 0 || cuts.has(i)) return { x: 0, y: 0 };
    let x = f.shift.x, y = f.shift.y, from = i, to = i;
    while (from > 1 && !cuts.has(from-1) && f.t - frames[from-1].t <= half){ from--; x += frames[from].shift.x; y += frames[from].shift.y; }
    while (to < frames.length-1 && !cuts.has(to+1) && frames[to+1].t - f.t <= half){ to++; x += frames[to].shift.x; y += frames[to].shift.y; }
    return Math.hypot(x, y)/Math.max(1e-3, frames[to].t - frames[from-1].t) > min ? f.shift : { x: 0, y: 0 };
  });
}

/* ─────────────────────── за краем кадра ───────────────────────────── */
// Как трек движется у своего конца (dir = 1) или начала (dir = -1). p — массив
// { i, t, cx, cy, size } по порядку. rel — скорость относительно фона, v — в кадре.
function motionAt(p, dir, pan){
  const end = dir > 0 ? p.at(-1) : p[0];
  const near = p.filter(q => Math.abs(q.t - end.t) <= VELOCITY_S + TIME_EPS);
  const v = { x: slope(near.map(q => q.t), near.map(q => q.cx)), y: slope(near.map(q => q.t), near.map(q => q.cy)) };
  const a = near[0], b = near.at(-1), cam = { x: 0, y: 0 };
  for (let i=a.i+1; i<=b.i; i++){ cam.x += pan[i].x; cam.y += pan[i].y; }
  const span = Math.max(1e-3, b.t - a.t);
  return { end, v, rel: { x: v.x - cam.x/span, y: v.y - cam.y/span } };
}

// К каким краям прижато лицо: -1, 0 или 1 по каждой оси
function edgesAt({ end, v }, dir, { W, H }){
  const side = (c, vel, len) => {
    const r = end.size*(0.5 + EDGE_MARGIN), ahead = c + vel*dir*EDGE_AHEAD_S;
    return Math.min(c, ahead) - r < 0 ? -1 : Math.max(c, ahead) + r > len ? 1 : 0;
  };
  return { x: side(end.cx, v.x, W), y: side(end.cy, v.y, H) };
}

// Точки за концом трека: лицо едет с прежней скоростью и вместе с фоном, пока
// маска видна. Пустой массив, если трек кончился не у края.
function extend(p, dir, frames, cuts, pan, view){
  const m = motionAt(p, dir, pan), edge = edgesAt(m, dir, view), out = [];
  if (!edge.x && !edge.y) return out;
  // лицо потеряно у края, но двигалось внутрь: ушло не туда, стоим на месте
  const rel = { x: edge.x && m.v.x*dir*edge.x < 0 ? 0 : m.rel.x, y: edge.y && m.v.y*dir*edge.y < 0 ? 0 : m.rel.y };
  let { i, cx, cy } = m.end;
  const { size, t: t0 } = m.end, r = view.maxRadius*size;
  for (;;){
    if (cuts.has(dir > 0 ? i+1 : i)) break;
    const step = pan[dir > 0 ? i+1 : i], from = frames[i].t;
    i += dir;
    if (i < 0 || i >= frames.length || Math.abs(frames[i].t - t0) > MAX_EXTEND_S + TIME_EPS) break;
    cx += rel.x*(frames[i].t - from) + dir*step.x;
    cy += rel.y*(frames[i].t - from) + dir*step.y;
    if (cx + r <= 0 || cx - r >= view.W || cy + r <= 0 || cy - r >= view.H) break;
    out.push({ i, t: frames[i].t, cx, cy, size });
  }
  return dir > 0 ? out : out.reverse();
}

const median = a => a.sort((x, y) => x - y)[a.length >> 1];

// Точки YuNet изредка срываются на кадр-другой, взвешенное среднее такой выброс
// размазало бы в заметный кивок. Отклонения до limit оставляем как есть.
function dropTurnSpikes(points, limit = 0){
  const pick = (v, m) => Math.abs(v - m) > limit ? m : v;
  const half = TURN_MEDIAN >> 1;
  return points.map((p, k) => {
    const from = Math.max(0, Math.min(k - half, points.length - TURN_MEDIAN));
    const near = points.slice(from, from + TURN_MEDIAN);
    return { ...p, yaw: pick(p.yaw, median(near.map(q => q.yaw))), pitch: pick(p.pitch, median(near.map(q => q.pitch))) };
  });
}

// У лица, обрезанного краем кадра, YuNet ужимает бокс до видимой части: центр
// прилипает к краю, размер падает. Дальняя от края сторона бокса при этом
// точная, поэтому центр считаем от неё по размеру с ближайших целых кадров.
// Точки за краем детектор додумывает, так что и поворот берём с целых.
function restoreCut(points, { W, H }){
  const cut = points.map(({ det, size }) => {
    const m = CUT_MARGIN*size;
    return { l: det.x < m, r: det.x + det.w > W - m, t: det.y < m, b: det.y + det.h > H - m };
  });
  const whole = points.filter((_, k) => !Object.values(cut[k]).some(Boolean));
  if (!whole.length) return points; // сравнить не с чем
  return points.map((p, k) => {
    const c = cut[k], { det } = p;
    if (!(c.l || c.r || c.t || c.b)) return p;
    const near = [...whole].sort((a, b) => Math.abs(a.i - p.i) - Math.abs(b.i - p.i)).slice(0, CUT_REFERENCE);
    const w = median(near.map(q => q.det.w)), h = median(near.map(q => q.det.h));
    return {
      ...p, w, h, size: Math.max(w, h), rollWeight: p.rollWeight*0.2, tiltWeight: p.tiltWeight*0.2,
      ...Object.fromEntries(TURN_KEYS.map(key => [key, median(near.map(q => q[key]))])),
      cx: c.l === c.r ? p.cx : c.l ? det.x + det.w - w/2 : det.x + w/2,
      cy: c.t === c.b ? p.cy : c.t ? det.y + det.h - h/2 : det.y + h/2,
    };
  });
}

/* ─────────────────────── мимика ───────────────────────────────────── */
// points: кадры с данными { t, blend }. Без данных значение сходит к нулю от
// ближайших известных с обеих сторон, короткий пропуск — просто переход между ними.
export function blendCurves(times, points){
  const known = points.filter(p => p.blend), out = {};
  const raw = Object.fromEntries(BLEND_KEYS.map(k => [k, new Float64Array(times.length)]));
  let n = 0; // первая известная точка не раньше текущего момента
  for (let i=0; i<times.length; i++){
    while (n < known.length && known[n].t < times[i] - 1e-6) n++;
    const a = known[n-1], b = known[n];
    let wa = a ? Math.max(0, 1 - (times[i] - a.t)/BLEND_DECAY_S) : 0;
    let wb = b ? Math.max(0, 1 - (b.t - times[i])/BLEND_DECAY_S) : 0;
    if (b && b.t - times[i] <= 1e-6) wa = 0;
    const sum = Math.max(1, wa + wb);
    for (const k of BLEND_KEYS) raw[k][i] = ((wa ? wa*a.blend[k] : 0) + (wb ? wb*b.blend[k] : 0))/sum;
  }
  for (const k of BLEND_KEYS) out[k] = smooth(times, raw[k], SMOOTH_BLEND_S).map(v => Math.min(1, Math.max(0, v*BLEND_GAIN)));
  return out;
}

/* ─────────────────────── готовые треки ────────────────────────────── */
const COVER_KEYS = ['boxX', 'boxY', 'w', 'h', 'noseX', 'noseY'];

// 1 на лицах от TURN_FULL_SIZE, плавно до 0.5 на мелких
function turnGain(size){
  const k = Math.min(1, Math.max(0, (size - TURN_HALF_SIZE)/(TURN_FULL_SIZE - TURN_HALF_SIZE)));
  return 0.5 + 0.5*k*k*(3 - 2*k);
}

// Значение ряда points (по порядку времени) в момент t, между точками линейно
function lerpAt(times, values, t){
  let i = 1;
  while (i < times.length-1 && times[i] < t) i++;
  if (times.length < 2) return values[0];
  const k = Math.min(1, Math.max(0, (t - times[i-1])/(times[i] - times[i-1])));
  return values[i-1] + (values[i] - values[i-1])*k;
}

// Поза из FaceLandmarker поверх сглаженной позы из YuNet (base, правится на
// месте). Храним разницу между ними: внутри участка с данными она берётся вся,
// вне его держится и за MESH_FADE_S сходит на нет, а движение при этом идёт от
// YuNet. Короткий пропуск участок не рвёт.
const MESH_KEYS = { cx: SMOOTH_POS_S, cy: SMOOTH_POS_S, size: SMOOTH_SHAPE_S, roll: SMOOTH_SHAPE_S, yaw: SMOOTH_TURN_S, pitch: SMOOTH_TURN_S };
function applyMesh(points, times, base){
  const runs = [];
  for (const p of points){
    if (!p.mesh) continue;
    const q = { ...p.mesh, t: p.t }, run = runs.at(-1);
    if (run && q.t - run.at(-1).t <= MESH_FADE_S + TIME_EPS) run.push(q); else runs.push([q]);
  }
  const parts = runs.filter(r => r.length >= MESH_MIN_RUN).map(r => {
    const run = dropTurnSpikes(r, MESH_SPIKE), ts = run.map(q => q.t);
    for (let i=1; i<run.length; i++) run[i].roll = run[i-1].roll + ANGLE(run[i].roll - run[i-1].roll);
    const curves = Object.fromEntries(Object.entries(MESH_KEYS)
      .map(([key, window]) => [key, smooth(ts, run.map(q => q[key]), window)]));
    const from = times.findIndex(t => t >= ts[0] - 1e-6), to = times.findLastIndex(t => t <= ts.at(-1) + 1e-6);
    const diff = {};
    for (const key in MESH_KEYS) diff[key] = i => {
      const d = lerpAt(ts, curves[key], times[i]) - base[key][i];
      return key === 'roll' ? ANGLE(d) : d;
    };
    return { from, to, diff };
  });
  if (!parts.length) return;

  const out = Object.fromEntries(Object.keys(MESH_KEYS).map(k => [k, Float64Array.from(base[k])]));
  const near = (part, i) => 1 - smoothstep(0, MESH_FADE_S, times[i] - times[part.to]);
  let n = 0; // первый участок, который ещё не кончился
  for (let i=0; i<times.length; i++){
    while (n < parts.length && parts[n].to < i) n++;
    const a = parts[n-1], b = parts[n], inside = b && b.from <= i;
    const wa = a ? near(a, i) : 0, wb = b ? 1 - smoothstep(0, MESH_FADE_S, times[b.from] - times[i]) : 0;
    const w = inside ? 1 : Math.max(wa, wb);
    if (w === 0) continue;
    for (const key in MESH_KEYS){
      let d;
      if (inside) d = b.diff[key](i);
      else if (!a) d = b.diff[key](b.from);
      else {
        d = a.diff[key](a.to);
        if (b) d += (b.diff[key](b.from) - d)*(times[i] - times[a.to])/(times[b.from] - times[a.to]);
      }
      out[key][i] += d*w;
    }
  }
  for (const key in MESH_KEYS) base[key].set(out[key]);
}

// Точки трека -> сглаженные значения на каждом кадре, пропуски линейно, плюс
// достроенные за краем кадра начало (head) и хвост (tail).
function finishTrack(tr, frames, cuts, pan, view){
  const points = dropTurnSpikes(restoreCut(tr.points, view)).map(p => ({
    ...p, boxX: p.cx, boxY: p.cy, noseX: p.cx + p.noseX*p.size, noseY: p.cy + p.noseY*p.size,
    cx: p.cx + p.shiftX*p.size, cy: p.cy + p.shiftY*p.size,
  }));
  const first = tr.points[0].i, last = tr.points.at(-1).i, n = last - first + 1;
  const col = { times: new Float64Array(n) };
  const keys = ['cx', 'cy', 'size', 'roll', 'rollWeight', 'weight', 'yaw', 'pitch', 'turnWeight', 'tilt', 'tiltWeight', 'boxX', 'boxY', 'w', 'h', 'noseX', 'noseY'];
  for (const k of keys) col[k] = new Float64Array(n);
  points.forEach((a, p) => {
    const b = points[p+1];
    if (b) for (const key of ['roll', 'tilt']) b[key] = a[key] + ANGLE(b[key] - a[key]);
    for (let i=a.i; i<(b ? b.i : a.i+1); i++){
      const k = b ? (frames[i].t - a.t) / (b.t - a.t) : 0;
      for (const key of keys) col[key][i-first] = b ? a[key] + (b[key]-a[key])*k : a[key];
      col.times[i-first] = frames[i].t;
    }
  });
  const rollWeight = col.rollWeight.map((v, i) => v*col.weight[i]);
  const cx = smooth(col.times, col.cx, SMOOTH_POS_S, col.weight);
  const cy = smooth(col.times, col.cy, SMOOTH_POS_S, col.weight);
  const size = smooth(col.times, col.size, SMOOTH_SHAPE_S, col.weight).map(v => Math.max(1, v));
  const eyeLine = smooth(col.times, col.roll, SMOOTH_SHAPE_S, rollWeight);
  const tilt = smooth(col.times, col.tilt, SMOOTH_SHAPE_S, col.tiltWeight);
  const turn = (values, max) => smooth(col.times, values, SMOOTH_TURN_S, col.turnWeight)
    .map((v, k) => clamp(v, max(size[k])) * turnGain(size[k]));
  const yaw = turn(col.yaw, s => MAX_YAW + (MAX_YAW_BIG - MAX_YAW)*bigness(s)), pitch = turn(col.pitch, () => MAX_PITCH);
  // в профиль линия глаз ничего не говорит о крене, там он по всем пяти точкам
  const roll = eyeLine.map((v, k) => {
    const byEyes = v - eyeLineLean(yaw[k], pitch[k]);
    return byEyes + ANGLE(tilt[k] - byEyes)*profileness(size[k], yaw[k]);
  });
  // скорость за краем кадра меряем до applyMesh: переход между позами — не движение лица
  const along = Array.from(col.times, (t, k) => ({ i: first+k, t, cx: cx[k], cy: cy[k], size: size[k] }));
  applyMesh(tr.points, col.times, { cx, cy, size, roll, yaw, pitch });
  for (let k=0; k<n; k++){ yaw[k] = clamp(yaw[k], MAX_YAW_BIG); pitch[k] = clamp(pitch[k], MAX_PITCH); size[k] = Math.max(1, size[k]); }

  // что маска обязана закрыть: бокс и нос, относительно центра маски
  const cover = Object.fromEntries(Object.entries({ boxX: cx, boxY: cy, w: null, h: null, noseX: cx, noseY: cy })
    .map(([key, from]) => [key, smooth(col.times, col[key], SMOOTH_POS_S, col.weight).map((v, k) => from ? v - from[k] : v)]));
  const shape = k => ({ size: size[k], roll: roll[k], yaw: yaw[k], pitch: pitch[k],
    ...Object.fromEntries(COVER_KEYS.map(key => [key, cover[key][k]])) });
  const seen = along.map((p, k) => ({ ...p, cx: cx[k], cy: cy[k], ...shape(k) }));

  const beyond = (dir, k) => extend(along, dir, frames, cuts, pan, view)
    .map(p => ({ ...p, cx: p.cx + cx[k] - along[k].cx, cy: p.cy + cy[k] - along[k].cy, ...shape(k) }));
  const head = beyond(-1, 0), tail = beyond(1, n-1);
  return { points: tr.points, first, last, path: [...head, ...seen, ...tail] };
}

// Человек вышел за край и вернулся позже, чем мы связываем треки: хвост старого
// и начало нового показали бы на нём две маски сразу. Оставляем одну.
function dropDuplicates(tracks){
  for (const a of tracks) for (const b of tracks){
    if (b.first <= a.last) continue;
    const at = new Map(a.path.map(p => [p.i, p]));
    const same = b.path.some(p => {
      const q = at.get(p.i);
      return q && Math.hypot(p.cx - q.cx, p.cy - q.cy) < DUPLICATE_DIST_K*Math.max(p.size, q.size);
    });
    if (!same) continue;
    a.path = a.path.filter(p => p.i < b.first);
    b.path = b.path.filter(p => p.i > a.path.at(-1).i);
  }
}

function toCurves(tr, frames, cuts){
  const { path } = tr, from = path[0].i, to = path.at(-1).i;
  const col = key => Float64Array.from(path, p => p[key]);
  const times = col('t');
  return {
    times, cx: col('cx'), cy: col('cy'), size: col('size'), roll: col('roll'), yaw: col('yaw'), pitch: col('pitch'),
    cover: Object.fromEntries(COVER_KEYS.map(key => [key, col(key)])),
    blend: blendCurves(times, tr.points),
    // за краем кадра, на склейке и на краях ролика маска не гаснет, а обрывается
    hardStart: from < tr.first || from === 0 || cuts.has(from),
    hardEnd: to > tr.last || to === frames.length-1 || cuts.has(to+1),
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

// frames: [{ t, duration, faces, diff, shift }] по порядку; faces — результат
// YuNet (у каждого лица ещё blend — { jawOpen, ... } или null и mesh — поза из
// FaceLandmarker в величинах placeCanonicalFace или null), diff —
// signatureDiff с предыдущим кадром, shift — сдвиг фона от него же в пикселях.
// view: { W, H, maxRadius } — кадр и радиус маски в размерах лица.
export function buildTracks(frames, view){
  const cuts = findCuts(frames.map(f => f.diff));
  const pan = cameraPan(frames, cuts, view);
  const done = [];
  let active = [];
  frames.forEach((f, i) => {
    // У потерянного трека два возможных места: где видели и куда ехал. У края
    // ждём его дольше: столько же, сколько вели бы маску.
    for (const tr of active){
      const last = tr.points.at(-1);
      tr.places = [last];
      if (last.i === i-1) continue;
      tr.ending ??= motionAt(tr.points, 1, pan);
      tr.moved = { x: (tr.moved?.x ?? 0) + pan[i].x, y: (tr.moved?.y ?? 0) + pan[i].y };
      const { rel } = tr.ending, dt = f.t - last.t;
      tr.places.push({ size: last.size, cx: last.cx + rel.x*dt + tr.moved.x, cy: last.cy + rel.y*dt + tr.moved.y });
    }
    const keep = tr => {
      if (cuts.has(i)) return false;
      const gap = f.t - tr.points.at(-1).t - TIME_EPS;
      if (gap <= MAX_GAP_S) return true;
      const edge = edgesAt(tr.ending, 1, view);
      return gap <= MAX_EXTEND_S && (edge.x !== 0 || edge.y !== 0);
    };
    done.push(...active.filter(tr => !keep(tr)));
    active = active.filter(keep);

    const boxes = f.faces.map(det => ({ ...toBox(det), i, t: f.t }));
    const add = (tr, b) => { tr.points.push(b); tr.ending = tr.moved = undefined; };
    // сначала уверенные детекции, оставшимся трекам — слабые
    const sure = boxes.filter(b => b.sure), weak = boxes.filter(b => !b.sure);
    const match = matchBoxes(sure, active.map(tr => tr.places));
    const free = active.filter((_, k) => !match.includes(k));
    const weakMatch = matchBoxes(weak, free.map(tr => tr.places), LOW_MATCH_DIST_K);
    const current = active;
    sure.forEach((b, k) => {
      if (match[k] !== -1) add(current[match[k]], b);
      else active = [...active, { points: [b] }];
    });
    weak.forEach((b, k) => { if (weakMatch[k] !== -1) add(free[weakMatch[k]], b); });
  });
  done.push(...active);

  const finished = limitFaces(done.filter(tr => isReal(tr, frames)), frames.length)
    .map(tr => finishTrack(tr, frames, cuts, pan, view))
    .sort((a, b) => a.first - b.first);
  dropDuplicates(finished);
  const tracks = finished.map(tr => toCurves(tr, frames, cuts))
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
  const cover = Object.fromEntries(COVER_KEYS.map(key => [key, at(tr.cover[key])]));
  return { cover, cx: at(tr.cx), cy: at(tr.cy), size: at(tr.size), roll: at(tr.roll), yaw: at(tr.yaw), pitch: at(tr.pitch),
           blend: Object.fromEntries(BLEND_KEYS.map(key => [key, at(tr.blend[key])])),
           opacity: Math.min(1, Math.max(0, Math.min(fadeIn, fadeOut))) };
}
