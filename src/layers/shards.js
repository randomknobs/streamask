import * as THREE from 'three';
import { R, RI, pick, createRng, seedFrom } from '../rng.js';
import { fadeGroupMaterials } from './fade.js';

// фаза 7: реакция на нижнюю полосу анализатора (см. update() ниже) —
// audioLow=1 (макс. после клампа в audio.js) даёт +80% к масштабу и толчок
// наружу на 0.6 своей единицы длины.
const AUDIO_SCALE_K = .8;
const AUDIO_PUSH_K = .6;

// ─── фаза 9, часть C: столкновение масок — физика оторвавшихся осколков ───
// Держим дёшево: простой Эйлер с затуханием, без коллизий осколок-осколок
// (только лицо-лицо, см. main.js checkCollision/detachNear). Все параметры —
// здесь, в начале модуля.
const PHYSICS_GRAVITY = 2.2;      // единиц/с² вниз (мировой -Y)
const PHYSICS_DAMPING = 0.985;    // множитель скорости за update()-тик (не за секунду)
const PHYSICS_LIFETIME_S = 2.5;   // сколько секунд осколок летит свободным телом
const PHYSICS_FADE_S = 0.5;       // последние столько секунд жизни — сжатие в 0 ("гаснут", см. update())
const DETACH_FRACTION = 0.35;     // доля прикреплённых осколков В ЗОНЕ КОНТАКТА, отрывающихся при strength=1
const DETACH_IMPULSE_K = 1.6;     // множитель силы удара -> стартовая скорость оторвавшегося осколка
const DETACH_JITTER = 0.4;        // случайный разброс направления импульса — иначе все осколки летели бы идеально параллельно, не разлётом

// физика использует СВОЙ независимый поток случайности — НЕ общий rnd
// генерации (R/RI/pick выше): удар может случиться в любой момент сессии,
// в зависимости от живого видео, а не от сида, и не должен сдвигать позицию
// в общем потоке (детерминизм маски тогда зависел бы от того, сколько раз
// и когда случился удар — см. итоговую проверку в scratchpad). Сидится
// один раз при загрузке модуля от Date.now() — не Math.random() (CLAUDE.md:
// Math.random() допустим только при выборе сида МАСКИ, не для этого).
const physicsRng = createRng(seedFrom(String(Date.now())));

const GEOMS = [
  ()=> new THREE.IcosahedronGeometry(1, RI(2)),
  ()=> new THREE.TetrahedronGeometry(1, RI(2)),
  ()=> new THREE.OctahedronGeometry(1, RI(2)),
  ()=> new THREE.BoxGeometry(1, R(2.5,.2), R(.6,.05)),
  ()=> new THREE.TorusGeometry(1, R(.4,.06), 8, RI(24,5)),
  ()=> new THREE.ConeGeometry(R(.7,.15), R(2.5,.5), RI(10,3)),
  ()=> new THREE.CylinderGeometry(R(.7,.05), R(.7,.05), R(2,.2), RI(12,3), 1, R()<.4),
  ()=> new THREE.RingGeometry(R(.8,.3), 1, RI(20,4)),
  ()=> new THREE.SphereGeometry(1, RI(14,4), RI(10,3)),
  ()=> new THREE.TorusKnotGeometry(1, R(.35,.08), 48, 6, RI(4,1), RI(4,2)),
];

// категориальный тип материала решается на каждый слот при генерации
// (см. pickKind), а не один раз на группу — иначе для style с фиксированной
// геометрией (rings/spikes) разнообразие схлопывается до одного броска
// на весь пояс. Непрерывные параметры (roughness/metalness/emissive) при
// этом всё же общие на группу — это цена инстансинга.
// ~60% непрозрачных, ~20% полупрозрачных, ~20% wireframe.
function pickKind(){
  const k = R();
  if(k < .2) return 'wire';
  if(k < .4) return 'glass';
  return 'solid';
}

// setColorAt пишет instanceColor в linear-space, а pick(cols) отдаёт цвет
// из HSL-палитры как есть (де-факто sRGB) — без конвертации встроенные
// материалы гамма-кодируют его дважды на выходе, картинка выцветает.
// Кастомный шейдер кожи в этот пайплайн не попадает, поэтому там всё ок
// без конвертации.
const toLinear = c => c.clone().convertSRGBToLinear();

// белый базовый цвет — реальный цвет каждого инстанса задаёт instanceColor,
// иначе умножение material.color × instanceColor даёт грязные тона.
// Прозрачность — привилегия пояса halo, у core/mid все три вида материала
// непрозрачны (различается только сам стиль заливки: wireframe / плоский
// цвет / освещённый PBR).
function makeGroupMaterial(kind, belt, cols){
  const halo = belt === 'halo';
  if(kind === 'wire'){
    return new THREE.MeshBasicMaterial({
      color:0xffffff, wireframe:true,
      transparent:halo, opacity:halo ? R(.55,.25) : 1, depthWrite:!halo
    });
  }
  if(kind === 'glass'){
    return new THREE.MeshBasicMaterial({
      color:0xffffff, side:THREE.DoubleSide,
      transparent:halo, opacity: halo ? R(.45,.18) : 1, depthWrite:!halo
    });
  }
  return new THREE.MeshStandardMaterial({
    color:0xffffff, side:THREE.DoubleSide, flatShading:R()<.6,
    transparent:halo, depthWrite:!halo, opacity: halo ? R(.55,.22) : 1,
    roughness:R(.95, halo?.3:.15), metalness:R(halo?.5:.7,0),
    emissive:R()<.3 ? toLinear(pick(cols)) : 0x000000,
    emissiveIntensity:R(halo?.6:.7,.1)
  });
}

function beltOf(px, py){
  const r = Math.hypot(px, py);
  if (r < .5) return 'core';
  if (r < 1.0) return 'mid';
  return 'halo';
}

const SIZE_RANGE = { core:[.20,.15], mid:[.40,.25], halo:[.75,.44] };

// 3-6 «гнёзд» на лице — вокруг них кучкуется 70% элементов (гауссов разброс),
// остальные 30% сыплются равномерно по общей области. Style влияет на форму
// расстановки гнёзд, но не на итоговый пул позиций.
// Радиус гнезда — линейно от 0, БЕЗ sqrt-коррекции на площадь: так плотность
// точек естественно выше у центра (ядро лица) и ниже к краю — то, что нужно
// для пояса core. Верхняя граница (~0.7) держит гнёзда внутри овала лица,
// а не в районе ушей.
function makeNests(count, style){
  const nests = [];
  for (let i=0;i<count;i++){
    if (style === 'orbit'){
      const a = R(Math.PI*2), rr = R(.65,.15);
      nests.push({ x:Math.cos(a)*rr, y:Math.sin(a)*rr*.85 });
    } else if (style === 'grid'){
      nests.push({ x:(RI(3)-1)*.3, y:(RI(3)-1)*.28 });
    } else {
      const a = R(Math.PI*2), rr = R(.7,0);
      nests.push({ x:Math.cos(a)*rr, y:Math.sin(a)*rr*.85 });
    }
  }
  return nests;
}

function gaussian(sigma){
  const u1 = Math.max(R(), 1e-6), u2 = R();
  return Math.sqrt(-2*Math.log(u1)) * Math.cos(Math.PI*2*u2) * sigma;
}

// объёмные элементы вокруг лица — пересоздаются целиком на каждый generate().
// Много мелких элементов не тянут по FPS через отдельные Mesh — инстансим
// InstancedMesh на каждую комбинацию (geometry × пояс плотности × тип материала).
export function create(ctx){
  const { palette: cols, params } = ctx;
  // density — ручной слайдер (фаза 4), не в сид. Цикл ниже ВСЕГДА проходит
  // MAX_N итераций и тратит на каждой одинаковый набор R()/RI(), независимо
  // от density — иначе смена плотности сдвигала бы позицию в общем rnd и
  // меняла бы внешний вид brows/crown (они читают тот же общий поток ПОСЛЕ
  // shards в generate()), ломая рекол. density решает только сколько уже
  // посчитанных слотов реально попадёт в рендер — это усечение результата,
  // не влияющее на то, сколько случайных чисел было взято из потока.
  const density = params?.density ?? 1;

  const style = pick(['shards','plates','rings','spikes','orbit','grid']);
  const symmetric = R() < .78;
  const asymmetryBias = R(.3, 0);
  const baseN = RI(60, 38);
  const MAX_N = 120; // baseN(max 60) × density(max 2.0)
  const targetN = Math.min(MAX_N, Math.round(baseN * density));

  const nests = makeNests(RI(7,3), style);

  // Геометрия/материал строятся один раз на уникальный ключ (geomIdx|belt|kind)
  // и сами тратят R()/RI() (см. GEOMS[i]() и makeGroupMaterial ниже) — если
  // строить их только для ключей, выживших после усечения по targetN, число
  // этих вызовов тоже зависело бы от density и снова сдвигало бы общий поток
  // rnd для слоёв после shards. Поэтому кэш заполняется БЕЗУСЛОВНО при первой
  // встрече ключа внутри цикла (до проверки i>=targetN) — момент первой
  // встречи каждого ключа не зависит от density, порядок итераций всегда один.
  const geomMatCache = new Map(); // key -> { geometry, material }

  const slots = [];
  for (let i=0;i<MAX_N;i++){
    const geomIdx = style==='rings' ? 4 : style==='spikes' ? 5 : RI(GEOMS.length);

    let px, py;
    if (R() < .7){
      const nest = nests[RI(nests.length)];
      px = nest.x + gaussian(.22); py = nest.y + gaussian(.18);
    } else {
      px = R(1.1,.05)*(R()<.5?-1:1); py = R(.9,-.9);
    }
    if(!symmetric && R()<.5) px = -px;

    const pz = R(1.0,.15);
    const belt = beltOf(px, py);
    const [sMax,sMin] = SIZE_RANGE[belt];
    const s = R(sMax,sMin) * (style==='spikes' ? R(1.4,.5) : 1);

    const rot = { x:R(6.28), y:R(6.28), z:R(6.28) };
    const spin = new THREE.Vector3(R(.9,-.9),R(.9,-.9),R(.9,-.9)).multiplyScalar(R()<.5?0:1);
    const pulse = R()<.35 ? R(3,.5) : 0;
    const ph = R(6.28);
    const scale = { x:s, y:s*R(1.6,.5), z:s*R(1.4,.4) };
    const color = toLinear(pick(cols));
    const kind = pickKind();
    // реакция на рот: mouthK 0..2.0 (часть элементов не реагирует вовсе —
    // те же 35%, что и раньше: контраст между статичными и скачущими
    // элементами важен сам по себе), mouthInvert — эта часть сжимается
    // вместо роста при открытии рта.
    const mouthK = R()<.35 ? 0 : R(2.0,0);
    const mouthInvert = R()<.25;
    const key = geomIdx + '|' + belt + '|' + kind;
    if (!geomMatCache.has(key)){
      geomMatCache.set(key, { geometry: GEOMS[geomIdx](), material: makeGroupMaterial(kind, belt, cols) });
    }

    // R() ниже тратится по тому же условию, что и раньше (symmetric && |px|>.08),
    // ДО отсечки по targetN — иначе четверть кадров теряла бы этот draw и
    // все последующие слои поехали бы вбок при смене density.
    const mirror = symmetric && Math.abs(px) > .08 && R() >= asymmetryBias;

    if (i >= targetN) continue;

    slots.push({ key, geomIdx, belt, kind, px, py, pz, rot, spin, pulse, ph, scale, color, mouthK, mouthInvert });

    if (mirror){
      slots.push({
        key, geomIdx, belt, kind, px:-px, py, pz,
        rot:{ x:rot.x, y:-rot.y, z:-rot.z },
        spin: spin.clone().multiply(new THREE.Vector3(1,-1,-1)),
        pulse, ph, scale:{ ...scale }, color, mouthK, mouthInvert
      });
    }
  }

  const groups = new Map();
  for (const slot of slots){
    if(!groups.has(slot.key)) groups.set(slot.key, []);
    groups.get(slot.key).push(slot);
  }

  // geomMatCache безусловно завёл запись для КАЖДОГО встреченного ключа (не
  // зависящее от density требование, см. выше) — при агрессивном усечении
  // (низкий density) часть ключей могла не набрать ни одного слота и не
  // попасть в groups. Их геометрию/материал явно освобождаем, иначе они
  // остаются висеть неиспользуемыми (не в сцене, не в group.traverse()
  // из dispose() ниже — их бы никто не подчистил).
  for (const [key, { geometry, material }] of geomMatCache){
    if (!groups.has(key)){ geometry.dispose(); material.dispose(); }
  }

  const group = new THREE.Group();
  const anim = [];
  const m = new THREE.Matrix4(), q = new THREE.Quaternion();

  for (const items of groups.values()){
    const { geometry, material } = geomMatCache.get(items[0].key);
    const imesh = new THREE.InstancedMesh(geometry, material, items.length);
    imesh.frustumCulled = false;

    items.forEach((it, idx) => {
      q.setFromEuler(new THREE.Euler(it.rot.x, it.rot.y, it.rot.z));
      m.compose(new THREE.Vector3(it.px,it.py,it.pz), q, new THREE.Vector3(it.scale.x,it.scale.y,it.scale.z));
      imesh.setMatrixAt(idx, m);
      imesh.setColorAt(idx, it.color);

      const r0 = Math.hypot(it.px, it.py) || 1e-6;

      anim.push({
        imesh, index:idx, belt:it.belt,
        pos:new THREE.Vector3(it.px,it.py,it.pz),
        dirX: it.px / r0, dirY: it.py / r0,
        euler:new THREE.Euler(it.rot.x, it.rot.y, it.rot.z),
        spin:it.spin, pulse:it.pulse, ph:it.ph,
        baseScale:new THREE.Vector3(it.scale.x,it.scale.y,it.scale.z),
        mouthK:it.mouthK, mouthInvert:it.mouthInvert,
        // фаза 9, часть C: физика столкновений — free/freeAge/worldPos/vel
        // трогаются ТОЛЬКО через detachNear()/update() ниже, никогда при
        // генерации. pos (anchor-local) остаётся её "родным домом", куда
        // осколок возвращается после полного затухания free-фазы.
        free:false, freeAge:0, worldPos:null, vel:null,
      });
    });
    imesh.instanceMatrix.needsUpdate = true;
    if (imesh.instanceColor) imesh.instanceColor.needsUpdate = true;

    group.add(imesh);
  }

  const scaleV = new THREE.Vector3();
  const posV = new THREE.Vector3();
  // фаза 9, часть C: скретч-буферы для free-осколков — invAnchor переводит
  // мировую физическую позицию обратно в anchor-local (imesh — ребёнок
  // anchor, её собственные матрицы интерпретируются в его координатах),
  // localScratch — сам результат перед compose().
  const invAnchor = new THREE.Matrix4();
  const localScratch = new THREE.Vector3();

  return {
    object3D: group,

    // фаза 7: audioLow (0..1, нижняя полоса анализатора, см. audio.js) —
    // масштаб осколков и толчок наружу по тому же радиальному направлению
    // (dirX/dirY), что уже используют core-осколки от mouthEnergy, но не
    // ограничено поясом core — на удар низких реагирует весь пояс целиком.
    // При audio выключенном audioLow всегда 0, ветки — no-op.
    //
    // фаза 9, часть C: dt/anchorMatrixWorld — нужны ТОЛЬКО свободным
    // (a.free) осколкам, физика которых интегрируется в МИРОВОМ
    // пространстве (см. detachNear ниже — оторвавшийся осколок не должен
    // двигаться вместе с лицом, как настоящий физический объект). Без
    // anchorMatrixWorld (например пока main.js не передал её) свободные
    // осколки просто не двигаются этот кадр — не крash, честный no-op.
    update(state){
      const t = state.t;
      const dt = state.dt || 0;
      const mouthEnergy = state.mouthEnergy || 0;
      const audioLow = state.audioLow || 0;
      const spinMul = 1 + mouthEnergy*5;
      const touched = new Set();
      if (state.anchorMatrixWorld) invAnchor.copy(state.anchorMatrixWorld).invert();

      for (const a of anim){
        a.euler.x += a.spin.x*.01*spinMul;
        a.euler.y += a.spin.y*.01*spinMul;
        a.euler.z += a.spin.z*.01*spinMul;
        q.setFromEuler(a.euler);

        if (a.free){
          if (!state.anchorMatrixWorld || dt <= 0) continue; // некуда рисовать/нечего интегрировать
          // простой Эйлер: гравитация вниз (мировой -Y), затухание скорости
          // за тик — никаких коллизий осколок-осколок, дёшево по конструкции.
          a.vel.y -= PHYSICS_GRAVITY * dt;
          a.vel.multiplyScalar(PHYSICS_DAMPING);
          a.worldPos.addScaledVector(a.vel, dt);
          a.freeAge += dt;

          if (a.freeAge >= PHYSICS_LIFETIME_S){
            // "гаснут" (см. PHYSICS_FADE_S ниже) — к этому моменту уже
            // сжались до масштаба ~0, дальше просто возвращаем обычной
            // (прикреплённой) анимации без видимого скачка.
            a.free = false; a.freeAge = 0;
          } else {
            const fadeT = Math.max(0, 1 - Math.max(0, a.freeAge - (PHYSICS_LIFETIME_S - PHYSICS_FADE_S)) / PHYSICS_FADE_S);
            scaleV.copy(a.baseScale).multiplyScalar(fadeT);
            localScratch.copy(a.worldPos).applyMatrix4(invAnchor);
            m.compose(localScratch, q, scaleV);
            a.imesh.setMatrixAt(a.index, m);
            touched.add(a.imesh);
            continue;
          }
        }

        let sx = a.baseScale.x, sy = a.baseScale.y, sz = a.baseScale.z;
        if (a.mouthK){
          const mk = 1 + mouthEnergy * a.mouthK * (a.mouthInvert ? -1 : 1);
          sx *= mk; sy *= mk; sz *= mk;
        }
        if (a.pulse){
          const k = 1 + Math.sin(t*a.pulse + a.ph)*.18;
          sx *= k; sy *= k; sz *= k;
        }
        if (audioLow){
          const ak = 1 + audioLow*AUDIO_SCALE_K;
          sx *= ak; sy *= ak; sz *= ak;
        }
        scaleV.set(sx, sy, sz);

        posV.copy(a.pos);
        if (a.belt === 'core' && mouthEnergy){
          posV.x += a.dirX * mouthEnergy * .4;
          posV.y += a.dirY * mouthEnergy * .4;
        }
        if (audioLow){
          posV.x += a.dirX * audioLow * AUDIO_PUSH_K;
          posV.y += a.dirY * audioLow * AUDIO_PUSH_K;
        }

        m.compose(posV, q, scaleV);
        a.imesh.setMatrixAt(a.index, m);
        touched.add(a.imesh);
      }
      touched.forEach(im => { im.instanceMatrix.needsUpdate = true; });
    },

    // фаза 9, часть C: отрывает часть ПРИКРЕПЛЁННЫХ осколков рядом с точкой
    // контакта (anchor-local — сравниваем с их родным a.pos) и запускает их
    // свободным телом с импульсом от направления удара + небольшим случайным
    // разбросом (иначе все летели бы идеально параллельно). strength 0..1 —
    // от main.js (скорость сближения центроидов), масштабирует и долю
    // отрывающихся, и силу импульса разом. Никогда не трогает R()/RI()/pick()
    // (см. physicsRng вверху файла) — детерминизм генерации не задет.
    detachNear({ contactPointLocal, impulseDirWorld, strength, anchorMatrixWorld }){
      if (!(strength > 0)) return;
      const attached = anim.filter(a => !a.free);
      if (!attached.length) return;

      const withDist = attached
        .map(a => ({ a, d: a.pos.distanceTo(contactPointLocal) }))
        .sort((x,y) => x.d - y.d);
      const n = Math.min(withDist.length, Math.round(withDist.length * DETACH_FRACTION * strength));

      for (let i=0;i<n;i++){
        const a = withDist[i].a;
        a.free = true;
        a.freeAge = 0;
        a.worldPos = a.pos.clone().applyMatrix4(anchorMatrixWorld);
        const jitter = new THREE.Vector3(
          (physicsRng.R()-.5)*DETACH_JITTER,
          (physicsRng.R()-.5)*DETACH_JITTER,
          (physicsRng.R()-.5)*DETACH_JITTER,
        );
        a.vel = impulseDirWorld.clone().multiplyScalar(DETACH_IMPULSE_K * strength).add(jitter);
      }
    },

    setOpacity(v){ fadeGroupMaterials(group, v); },

    dispose(){
      group.traverse(o=>{ o.geometry?.dispose(); o.material?.dispose?.(); });
    }
  };
}
