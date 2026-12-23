// Пресет и посадка масок в режиме видеофайла. Лица там мелкие и плоские, лайвовые
// пропорции на них выглядят грубо. Слои не меняются: только масштаб их групп,
// оверрайды и матрица анкера снаружи.
import * as THREE from 'three';

export const FILE_PRESET = {
  skinExtension: 0.2, skinWidth: 0.25, density: 0.4,
  shardScale: 0.7, crownScale: 0.7, // верхний предел, fitRig может уменьшить сильнее
  maxRadius: 1.6,                   // дальше от центра лица (в его размерах) маска не выходит
  anchorDepth: 0.15,
  mouthEnergyMax: 1.1,              // от рта осколки растут и разлетаются, выше вышли бы за maxRadius
};

const PULSE_MAX = 1.18; // амплитуда пульсации осколков, см. update() в shards.js

// Сжать анкер вдоль его собственной Z. Вызывать до updateGeometry глаз и
// бровей: они переводят точки в локальные координаты этой же матрицей.
const flat = new THREE.Matrix4().makeScale(1, 1, FILE_PRESET.anchorDepth);
export function flattenAnchor(anchor){
  anchor.matrix.multiply(flat);
  anchor.updateMatrixWorld(true);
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
// координатах, size — размер лица там же. Матрица анкера уже выставлена.
// Пропорции трека постоянны, поэтому хватает одного раза на маску.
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
