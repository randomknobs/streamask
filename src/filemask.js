// Пресет и посадка масок в режиме видеофайла. Лица там мелкие и плоские, лайвовые
// пропорции на них выглядят грубо. Слои не меняются: только масштаб их групп,
// оверрайды и матрица анкера снаружи.
import * as THREE from 'three';
import { DEPTH, EYE_DEPTH } from './canonical.js';

export const FILE_PRESET = {
  skinExtension: 0.2, skinWidth: 0.25, density: 0.4,
  shardScale: 0.7, crownScale: 0.7, // верхний предел, fitRig может уменьшить сильнее
  maxRadius: 1.6,                   // дальше от центра лица (в его размерах) маска не выходит
  anchorDepth: 0.15,
  mouthEnergyMax: 1.1,              // от рта осколки растут и разлетаются, выше вышли бы за maxRadius
};

const PULSE_MAX = 1.18; // амплитуда пульсации осколков, см. update() в shards.js

// Сжать анкер вдоль его собственной Z. Сама матрица построена по несжатому лицу,
// поэтому наклон плоскости слоёв сжимаем так же, как кожу (DEPTH), иначе при
// повороте одна её половина ушла бы под кожу, а другая повисла бы перед ней.
// Плоскость при повороте идёт не за кончиком носа, а за глазами: он торчит вперёд,
// и брови с осколками съезжали бы вбок с лица.
// Вызывать до updateGeometry глаз и бровей: они переводят точки в локальные
// координаты этой же матрицей.
export function flattenAnchor(anchor, userScale){
  const e = anchor.matrix.elements;
  // мир зеркальный, поэтому Z анкера направлена от камеры
  e[12] += e[8]*EYE_DEPTH/userScale; e[13] += e[9]*EYE_DEPTH/userScale;
  e[2] *= DEPTH; e[6] *= DEPTH;
  for (const i of [8, 9, 10]) e[i] *= FILE_PRESET.anchorDepth;
  anchor.updateMatrixWorld(true);
}

// Кольцо удлинения кожи вынесено к камере. При сильном повороте дальняя его
// сторона ложится на лицо и закрывала бы глаз, поэтому вынос убираем заранее.
const RING_FADE = [20, 38]; // градусы yaw
export function skinBackAmount(yaw){
  return 1 - THREE.MathUtils.smoothstep(Math.abs(THREE.MathUtils.radToDeg(yaw)), ...RING_FADE);
}

// Страховка: в проекции кожа обязана доставать до сторон бокса лица и закрывать
// нос. Где не достаёт, раздвигаем её край наружу; середина лица с глазами и ртом
// почти не двигается. Правит уже готовую геометрию слоя, сам слой о ней не знает.
const COVER_MAX = 0.25;      // не дальше этого, доли размера лица: иначе вышла бы лопасть
const NOSE_MARGIN = 0.03;    // запас кожи вокруг носа
const NOSE_BAND = 0.16;      // полувысота участка, который выдвигается к носу
const ramp = (from, to, x) => THREE.MathUtils.smoothstep((x - from)/(to - from), 0, 1);

// Крайние x кожи на высоте y
function rowExtent(pos, index, y){
  let lo = Infinity, hi = -Infinity;
  for (let i=0; i<index.length; i+=3) for (let e=0; e<3; e++){
    const a = index[i+e]*3, b = index[i+(e+1)%3]*3;
    if ((pos[a+1] < y) === (pos[b+1] < y)) continue;
    const x = pos[a] + (pos[b] - pos[a])*(y - pos[a+1])/(pos[b+1] - pos[a+1]);
    lo = Math.min(lo, x); hi = Math.max(hi, x);
  }
  return [lo, hi];
}

// box — { x0, x1, y0, y1 } и nose — { x, y }, center и size — лицо, всё в мировых
// координатах слоя
export function coverFace(geometry, { box, nose, center, size }){
  const pos = geometry.attributes.position.array, max = size*COVER_MAX;
  // сдвиг края edge наружу до target: растёт от середины лица к краю
  const push = (axis, from, edge, target, weight) => {
    const d = Math.sign(edge - from)*Math.min(max, (target - edge)*Math.sign(edge - from));
    if (!(d*Math.sign(edge - from) > 0)) return;
    for (let i=0; i<pos.length; i+=3) pos[i+axis] += d*ramp(from, edge, pos[i+axis])*(weight ? weight(pos[i+1]) : 1);
  };
  const extent = axis => {
    let lo = Infinity, hi = -Infinity;
    for (let i=axis; i<pos.length; i+=3){ lo = Math.min(lo, pos[i]); hi = Math.max(hi, pos[i]); }
    return [lo, hi];
  };
  const [x0, x1] = extent(0), [y0, y1] = extent(1);
  if (x0 < center.x && x1 > center.x){ push(0, center.x, x0, box.x0); push(0, center.x, x1, box.x1); }
  if (y0 < center.y && y1 > center.y){ push(1, center.y, y0, box.y0); push(1, center.y, y1, box.y1); }

  const [lo, hi] = rowExtent(pos, geometry.index.array, nose.y);
  const middle = (lo + hi)/2, m = NOSE_MARGIN*size;
  if (hi > lo){
    const near = y => 1 - ramp(0, NOSE_BAND*size, Math.abs(y - nose.y));
    push(0, middle, lo, nose.x - m, near); push(0, middle, hi, nose.x + m, near);
  }
  geometry.attributes.position.needsUpdate = true;
}

// Круги { x, y, r }, накрывающие объект в плоскости XY его собственной группы
// (без её масштаба и позиции, но с поворотом). Осколки крутятся, поэтому берём
// сферу вокруг каждого, у неподвижной короны — сами вершины.
function shardCircles(group){
  const out = [], m = new THREE.Matrix4(), p = new THREE.Vector3(), q = new THREE.Quaternion(), s = new THREE.Vector3();
  for (const im of group.children){
    im.geometry.computeBoundingSphere();
    const { center, radius } = im.geometry.boundingSphere;
    for (let i=0; i<im.count; i++){
      im.getMatrixAt(i, m);
      m.decompose(p, q, s);
      out.push({ x: p.x, y: p.y, r: (center.length() + radius) * Math.max(s.x, s.y, s.z) * PULSE_MAX });
    }
  }
  return out;
}

function crownCircles(group){
  const out = [], v = new THREE.Vector3(), im = new THREE.Matrix4(), m = new THREE.Matrix4();
  const walk = (o, parent) => {
    const local = parent.clone().multiply(o.matrix);
    const pos = o.geometry?.attributes.position;
    if (pos) for (let i=0; i<(o.isInstancedMesh ? o.count : 1); i++){
      m.copy(local);
      if (o.isInstancedMesh){ o.getMatrixAt(i, im); m.multiply(im); }
      for (let k=0; k<pos.count; k++){
        v.fromBufferAttribute(pos, k).applyMatrix4(m);
        out.push({ x: v.x, y: v.y, r: 0 });
      }
    }
    for (const c of o.children) walk(c, local);
  };
  const root = new THREE.Matrix4().makeRotationFromQuaternion(group.quaternion);
  for (const c of group.children){
    c.traverse(o => o.updateMatrix());
    walk(c, root);
  }
  return out;
}

// Наибольший масштаб не больше max, при котором круги, растянутые от точки
// (ox, oy), остаются в круге radius с центром в нуле.
function fitScale(circles, ox, oy, radius, max){
  const fits = s => circles.every(c => Math.hypot(ox + s*c.x, oy + s*c.y) + s*c.r <= radius);
  if (fits(max)) return max;
  let lo = 0, hi = max;
  for (let i=0; i<24; i++){
    const mid = (lo + hi)/2;
    if (fits(mid)) lo = mid; else hi = mid;
  }
  return lo;
}

// Вписать осколки и корону в круг maxRadius. center — центр лица в мировых
// координатах, size — размер лица там же. Матрица анкера уже выставлена по лицу
// анфас: пропорции трека постоянны, а при повороте плоские слои только сужаются,
// поэтому хватает одного раза на маску.
const inv = new THREE.Matrix4(), c = new THREE.Vector3();
export function fitRig(rig, center, size){
  inv.copy(rig.anchor.matrixWorld).invert();
  c.set(center.x, center.y, rig.anchor.matrixWorld.elements[14]).applyMatrix4(inv);
  const unit = new THREE.Vector3().setFromMatrixColumn(rig.anchor.matrixWorld, 0).length();
  const radius = FILE_PRESET.maxRadius * size / unit;
  const shards = rig.shards.object3D, crown = rig.crown.object3D;
  shards.scale.setScalar(fitScale(shardCircles(shards), -c.x, -c.y, radius, FILE_PRESET.shardScale));
  crown.scale.setScalar(fitScale(crownCircles(crown),
    crown.position.x - c.x, crown.position.y - c.y, radius, FILE_PRESET.crownScale));
}
