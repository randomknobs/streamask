// Кто есть кто в режиме видеофайла: сопоставление лиц с треками, исправление
// перепутанных треков и сборка треков одного человека через склейки. Лица
// сравниваются по векторам SFace (см. sface.js). Чистые функции, без DOM.

import { dot, normalize } from './sface.js';

const SAME = 0.4;             // два средних вектора похожи: один человек (в OpenCV порог 0.363)
const STRANGER = 0.2;         // отдельное лицо настолько не похоже — точно другой
const CHANGED = 0.3;          // среднее до и после разошлось: внутри трека сменился человек
const SWAP_MARGIN = 0.2;      // настолько крест-накрест похоже сильнее, чем прямо
const SOFT_SAME = 0.3, SOFT_MARGIN = 0.1; // для треков без хороших кадров: порог и отрыв от второго
const CLEAN_SIZE = 40;        // px: с такого размера вектору можно верить
const CLEAN_YAW = 40*Math.PI/180, CLEAN_PITCH = 30*Math.PI/180;
const HIDDEN_CLEAN = 0.05, HIDDEN_SOFT = 0.15; // какая часть бокса закрыта соседними
const NEAR_K = 1.5;           // центры ближе — лица рядом, решает вектор; доли большего бокса
const MEET_K = 1.2;           // ближе этого треки могли перепутаться
const MEAN_OF = 8;            // по стольким векторам средние до и после встречи
const MAX_SIZE_RATIO = 2;     // бокс вдвое больше или меньше — это не то же лицо
const SKIP_COST = 1.6;        // цена оставить лицо без трека
const FAR_GATE = 2;           // потерянный трек с похожим лицом ищем и так далеко
const RELINK_DIST_K = 2.5, HANDOVER_S = 2, HANDOVER_DIST_K = 1.5;

/* ─────────────────────── когда считать вектор ─────────────────────── */
// Модель медленная (десятки мс на лицо), поэтому часто — только у лиц, которые
// рядом с другими, и сразу после склейки или появления нового лица.
const EMBED_SIZE = 30, EMBED_EVERY_S = 0.2, EMBED_NEAR_S = 0.1, EMBED_TOUCH_K = 0.9, FRESH_FRAMES = 3;

const sizeOf = f => Math.max(f.w, f.h);
const gapOf = (a, b) => Math.hypot(a.x + a.w/2 - b.x - b.w/2, a.y + a.h/2 - b.y - b.h/2) / Math.max(sizeOf(a), sizeOf(b));

export function createEmbedSchedule(scoreMin){
  let fresh = 0, count = -1, lastAll = -Infinity, lastNear = -Infinity;
  // faces — лица кадра, changed — кадр сильно отличается от предыдущего
  return (faces, t, changed) => {
    const usable = faces.filter(f => f.score >= scoreMin && sizeOf(f) >= EMBED_SIZE);
    if (changed || usable.length !== count) fresh = FRESH_FRAMES;
    count = usable.length;
    const all = fresh-- > 0 || t - lastAll >= EMBED_EVERY_S - 1e-3, near = all || t - lastNear >= EMBED_NEAR_S - 1e-3;
    if (all) lastAll = t;
    if (near) lastNear = t;
    return usable.filter(f => {
      const gap = Math.min(Infinity, ...faces.filter(o => o !== f).map(o => gapOf(f, o)));
      return all || gap < EMBED_TOUCH_K || (near && gap < NEAR_K);
    });
  };
}

/* ─────────────────────── качество вектора ─────────────────────────── */
// Дописывает боксам кадра: near — рядом есть другое лицо, gap — расстояние до
// него, trust — насколько верить вектору (0..1), clean — годится как образец.
export function markFaces(boxes, { W, H }){
  for (const b of boxes){
    let hidden = 0;
    b.gap = Infinity;
    for (const o of boxes){
      if (o === b) continue;
      b.gap = Math.min(b.gap, gapOf(b.det, o.det));
      if (!o.sure && o.size < b.size) continue; // слабая детекция поверх лица чаще ложная
      const p = b.det, q = o.det;
      const w = Math.min(p.x + p.w, q.x + q.w) - Math.max(p.x, q.x), h = Math.min(p.y + p.h, q.y + q.h) - Math.max(p.y, q.y);
      if (w > 0 && h > 0) hidden = Math.max(hidden, w*h/(p.w*p.h));
    }
    b.near = b.gap < NEAR_K;
    const { x, y, w, h } = b.det;
    const whole = x > -0.05*w && y > -0.05*h && x + w < W + 0.05*w && y + h < H + 0.05*h;
    b.soft = !!b.embedding && whole && hidden < HIDDEN_SOFT;
    b.clean = b.soft && b.sure && hidden < HIDDEN_CLEAN && b.size >= CLEAN_SIZE
      && Math.abs(b.yaw) < CLEAN_YAW && Math.abs(b.pitch) < CLEAN_PITCH;
    b.trust = !b.embedding ? 0 : b.clean ? 1 : b.soft ? 0.6 : 0.25;
  }
}

/* ─────────────────────── лица кадра -> треки ──────────────────────── */
// Венгерский алгоритм: для каждой строки свой столбец при минимальной сумме.
// Столбцов не меньше, чем строк.
export function assign(cost){
  const n = cost.length, m = n ? cost[0].length : 0;
  const u = new Float64Array(n+1), v = new Float64Array(m+1), p = new Int32Array(m+1), way = new Int32Array(m+1);
  for (let i=1; i<=n; i++){
    p[0] = i;
    let j0 = 0;
    const min = new Float64Array(m+1).fill(Infinity), used = new Uint8Array(m+1);
    do {
      used[j0] = 1;
      const i0 = p[j0];
      let delta = Infinity, j1 = 0;
      for (let j=1; j<=m; j++){
        if (used[j]) continue;
        const c = cost[i0-1][j-1] - u[i0] - v[j];
        if (c < min[j]){ min[j] = c; way[j] = j0; }
        if (min[j] < delta){ delta = min[j]; j1 = j; }
      }
      for (let j=0; j<=m; j++) if (used[j]){ u[p[j]] += delta; v[j] -= delta; } else min[j] -= delta;
      j0 = j1;
    } while (p[j0] !== 0);
    do { const j1 = way[j0]; p[j0] = p[j1]; j0 = j1; } while (j0);
  }
  const out = new Array(n).fill(-1);
  for (let j=1; j<=m; j++) if (p[j]) out[p[j]-1] = j-1;
  return out;
}

// Запомнить, как выглядит человек трека. sum — по чистым кадрам, recent —
// последний вектор: поворот головы меняет его постепенно.
export function remember(tr, b){
  if (b.soft) tr.recent = b.embedding;
  if (!b.clean) return;
  tr.sum ??= new Float32Array(b.embedding.length);
  b.embedding.forEach((v, i) => { tr.sum[i] += v; });
  tr.mean = normalize(tr.sum);
}

function likeness(tr, b){
  if (!b.embedding || !(tr.mean || tr.recent)) return null;
  return Math.max(tr.mean ? dot(tr.mean, b.embedding) : -1, tr.recent ? dot(tr.recent, b.embedding) : -1);
}

const BLOCKED = 1e6;
function pairCost(b, tr, distK){
  const like = likeness(tr, b), close = b.near || tr.near;
  if (like !== null && b.clean && tr.mean && like < STRANGER) return BLOCKED;
  const gate = tr.lost && b.clean && tr.mean && like > SAME ? Math.max(distK, FAR_GATE) : distK;
  let best = BLOCKED;
  for (const p of tr.places){
    const big = Math.max(b.size, p.size), ratio = big/Math.min(b.size, p.size);
    const d = Math.hypot(b.cx - p.cx, b.cy - p.cy)/big;
    if (d > gate || ratio > MAX_SIZE_RATIO) continue;
    best = Math.min(best, Math.min(1, d/distK)*(close ? 0.5 : 1) + 0.3*Math.log2(ratio));
  }
  if (best === BLOCKED || like === null) return best;
  return best + (close ? 3 : 0.8)*b.trust*(0.5 - like);
}

// tracks: [{ places: [{ cx, cy, size }], near, lost, mean, recent }] — возможные
// положения трека в этом кадре, рядом ли с ним другой, потерян ли он. Возвращает
// массив длиной boxes: индекс трека или -1. Сумма цен минимальна по всем парам.
export function matchFaces(boxes, tracks, distK){
  if (!boxes.length || !tracks.length) return new Array(boxes.length).fill(-1);
  const cost = boxes.map(b => [...tracks.map(tr => pairCost(b, tr, distK)), ...new Array(boxes.length).fill(SKIP_COST)]);
  return assign(cost).map((j, i) => j < tracks.length && cost[i][j] < SKIP_COST ? j : -1);
}

export const isNear = (p, others) => others.some(q => q !== p && Math.hypot(p.cx - q.cx, p.cy - q.cy) < NEAR_K*Math.max(p.size, q.size));

/* ─────────────────────── перепутанные треки ───────────────────────── */
// Во время самой встречи лица закрывают друг друга и векторам верить нельзя,
// поэтому проверяем задним числом: сравниваем чистые кадры до и после неё.
const meanOf = points => {
  if (points.length < 2) return null;
  const sum = new Float32Array(points[0].embedding.length);
  for (const p of points) p.embedding.forEach((v, i) => { sum[i] += v; });
  return normalize(sum);
};
const before = (tr, i) => meanOf(tr.points.filter(p => p.clean && p.i <= i).slice(-MEAN_OF));
const after = (tr, i) => meanOf(tr.points.filter(p => p.clean && p.i > i).slice(0, MEAN_OF));

// Положение трека в кадре i, в пропусках линейно
function placesByFrame(tr){
  const out = new Map();
  tr.points.forEach((a, k) => {
    out.set(a.i, a);
    const b = tr.points[k+1];
    for (let i=a.i+1; b && i<b.i; i++){
      const s = (i - a.i)/(b.i - a.i), mix = key => a[key] + (b[key] - a[key])*s;
      out.set(i, { cx: mix('cx'), cy: mix('cy'), size: mix('size') });
    }
  });
  return out;
}

// Кадры, где два трека сходятся ближе всего
function meetings(a, b){
  const from = Math.max(a.points[0].i, b.points[0].i), to = Math.min(a.points.at(-1).i, b.points.at(-1).i);
  if (to < from) return [];
  const A = placesByFrame(a), B = placesByFrame(b), d = [], out = [];
  for (let i=from; i<=to; i++){
    const p = A.get(i), q = B.get(i);
    d.push(Math.hypot(p.cx - q.cx, p.cy - q.cy)/Math.max(p.size, q.size));
  }
  for (let k=0; k<d.length; k++){
    if (d[k] < MEET_K && !(d[k-1] <= d[k]) && !(d[k+1] < d[k])) out.push(from + k);
  }
  return out;
}

export function untangle(tracks){
  const known = tracks.filter(tr => tr.points.some(p => p.clean));
  for (let x=0; x<known.length; x++) for (let y=x+1; y<known.length; y++){
    const a = known[x], b = known[y];
    for (const i of meetings(a, b)){
      const a0 = before(a, i), a1 = after(a, i), b0 = before(b, i), b1 = after(b, i);
      if (!a0 || !a1 || !b0 || !b1) continue;
      if (dot(a0, b1) + dot(b0, a1) < dot(a0, a1) + dot(b0, b1) + SWAP_MARGIN) continue;
      const tail = tr => tr.points.filter(p => p.i > i), head = tr => tr.points.filter(p => p.i <= i);
      [a.points, b.points] = [[...head(a), ...tail(b)], [...head(b), ...tail(a)]];
    }
  }
  const others = tracks.map(tr => ({ tr, face: portrait(tr.points), first: tr.points[0].i, last: tr.points.at(-1).i })).filter(o => o.face);
  return tracks.flatMap(tr => splitChanged(tr, others.filter(o => o.tr !== tr)));
}

// Трек, перескочивший на другого человека, делим в месте скачка: в самом длинном
// пропуске, а без пропуска — там, где соседнее лицо было ближе всего. Скачок —
// это когда половины непохожи или одна из них заметно больше похожа на другой
// трек (не видимый вместе с ней), чем на вторую половину. others — эти треки.
function splitChanged(tr, others){
  const { points } = tr, clean = points.map((p, k) => p.clean ? k : -1).filter(k => k >= 0);
  let worst = 0, cut = -1;
  for (let c=2; c<=clean.length-2; c++){
    const from = clean[c-1], to = clean[c], between = points.slice(from, to+1);
    const gap = between.some((p, k) => k && p.i > between[k-1].i + 1);
    if (!gap && !between.some(p => p.near)) continue;
    const a = meanOf(clean.slice(Math.max(0, c-MEAN_OF), c).map(k => points[k])), b = meanOf(clean.slice(c, c+MEAN_OF).map(k => points[k]));
    const like = dot(a, b), i = points[from].i, j = points[to].i;
    let doubt = CHANGED - like;
    for (const o of others){
      if (o.last <= j) doubt = Math.max(doubt, dot(b, o.face) - like - SWAP_MARGIN);
      if (o.first >= i) doubt = Math.max(doubt, dot(a, o.face) - like - SWAP_MARGIN);
    }
    if (doubt <= worst) continue;
    worst = doubt; cut = to;
    let longest = 1, closest = Infinity;
    for (let k=from+1; k<=to; k++){
      const skip = points[k].i - points[k-1].i;
      if (skip > longest || (longest === 1 && points[k].gap < closest)){ longest = Math.max(longest, skip); closest = points[k].gap; cut = k; }
    }
  }
  if (cut < 0) return [tr];
  return [...splitChanged({ points: points.slice(0, cut) }, others), ...splitChanged({ points: points.slice(cut) }, others)];
}

/* ─────────────────────── треки -> люди ────────────────────────────── */
// Средний вектор трека по самым крупным чистым кадрам
function portrait(points){
  const good = points.filter(p => p.clean);
  if (!good.length) return null;
  const big = Math.max(...good.map(p => p.size)), sum = new Float32Array(good[0].embedding.length);
  for (const p of good) if (p.size >= 0.7*big) p.embedding.forEach((v, i) => { sum[i] += v*p.size*Math.cos(p.yaw); });
  return normalize(sum);
}

function softPortrait(points){
  const good = points.filter(p => p.soft);
  if (!good.length) return null;
  const sum = new Float32Array(good[0].embedding.length);
  for (const p of good) p.embedding.forEach((v, i) => { sum[i] += v; });
  return normalize(sum);
}

// Куски одного человека внутри плана снова в один трек, пропуск между ними
// интерполируется. sameShot(i, j) — нет склейки между кадрами.
export function relink(tracks, maxGap, sameShot){
  const list = [...tracks];
  for (;;){
    let best = null;
    const faces = list.map(tr => portrait(tr.points));
    list.forEach((a, x) => list.forEach((b, y) => {
      if (!faces[x] || !faces[y]) return;
      const p = a.points.at(-1), q = b.points[0];
      if (q.i <= p.i || q.t - p.t > maxGap || !sameShot(p.i, q.i)) return;
      if (Math.hypot(p.cx - q.cx, p.cy - q.cy) > RELINK_DIST_K*Math.max(p.size, q.size)) return;
      const like = dot(faces[x], faces[y]);
      if (like >= SAME && like > (best?.like ?? 0)) best = { x, y, like };
    }));
    if (!best) return list;
    list[best.x] = { points: [...list[best.x].points, ...list[best.y].points] };
    list.splice(best.y, 1);
  }
}

// Каждому треку номер человека rig, он же номер маски. tracks: [{ points, first,
// last, path }]. Одновременно видимые треки — всегда разные люди.
export function groupPeople(tracks, sameShot){
  const together = (a, b) => a.first <= b.last && b.first <= a.last;
  const fits = (g, h) => !g.tracks.some(a => h.tracks.some(b => together(a, b)));
  const faces = tracks.map(tr => portrait(tr.points));
  let people = tracks.flatMap((tr, k) => faces[k] ? [{ tracks: [tr], sum: faces[k], face: faces[k] }] : []);

  // сливаем самую похожую пару, пока такие есть
  const like = people.map(g => people.map(h => g === h || !fits(g, h) ? -1 : dot(g.face, h.face)));
  const alive = people.map(() => true);
  for (;;){
    let x = -1, y = -1, best = SAME;
    for (let i=0; i<people.length; i++) if (alive[i]) for (let j=i+1; j<people.length; j++){
      if (alive[j] && like[i][j] >= best){ best = like[i][j]; x = i; y = j; }
    }
    if (x < 0) break;
    const g = people[x], h = people[y];
    g.tracks.push(...h.tracks);
    g.sum = g.sum.map((v, i) => v + h.sum[i]);
    g.face = normalize(g.sum);
    alive[y] = false;
    for (let j=0; j<people.length; j++) if (alive[j] && j !== x) like[x][j] = like[j][x] = fits(g, people[j]) ? dot(g.face, people[j].face) : -1;
  }
  people = people.filter((_, i) => alive[i]);

  // Остальные — только в профиль, мелкие или вовсе без вектора: к явно похожему
  // человеку, иначе к тому, кто только что был на этом месте.
  for (const tr of tracks.filter((_, k) => !faces[k]).sort((a, b) => a.first - b.first)){
    const one = { tracks: [tr] }, soft = softPortrait(tr.points), free = people.filter(g => fits(g, one));
    let home = null;
    if (soft){
      const by = free.filter(g => g.face).map(g => ({ g, like: dot(g.face, soft) })).sort((a, b) => b.like - a.like);
      if (by[0]?.like >= SOFT_SAME && by[0].like - (by[1]?.like ?? -1) >= SOFT_MARGIN) home = by[0].g;
    }
    const start = tr.points[0];
    home ??= free.map(g => {
      const end = g.tracks.map(o => o.points.at(-1)).filter(p => p.i < start.i).sort((a, b) => b.i - a.i)[0];
      if (!end || start.t - end.t > HANDOVER_S || !sameShot(end.i, start.i)) return null;
      if (soft && g.face && dot(g.face, soft) < STRANGER) return null;
      return { g, d: Math.hypot(end.cx - start.cx, end.cy - start.cy)/Math.max(end.size, start.size) };
    }).filter(c => c && c.d < HANDOVER_DIST_K).sort((a, b) => a.d - b.d)[0]?.g;
    if (home) home.tracks.push(tr); else people.push(one);
  }

  // номера по порядку появления, одновременно появившихся — слева направо
  const first = g => g.tracks.reduce((a, b) => b.path[0].i < a.path[0].i ? b : a).path[0];
  people.sort((g, h) => first(g).i - first(h).i || first(g).cx - first(h).cx);
  people.forEach((g, n) => {
    // достроенный за краем хвост не должен показать ту же маску дважды
    g.tracks.sort((a, b) => a.first - b.first).forEach((tr, k) => {
      tr.rig = n;
      const prev = g.tracks[k-1];
      if (!prev) return;
      prev.path = prev.path.filter(p => p.i < tr.first);
      tr.path = tr.path.filter(p => p.i > prev.path.at(-1).i);
    });
  });
}
