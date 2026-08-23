import * as THREE from 'three';
import { FaceLandmarker, FilesetResolver } from
  'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.12/vision_bundle.mjs';

// ─── адаптивное сглаживание лендмарков (см. createLandmarkSmoother) ───────
// Коэффициент лерпа считается ОТДЕЛЬНО ДЛЯ КАЖДОГО лендмарка, от его
// собственного смещения за кадр — не задаётся вручную слайдером и не
// усредняется по всем точкам разом (усреднение по 478 точкам топило
// локальное быстрое движение вроде губ в общей массе почти неподвижного
// лица — среднее оставалось маленьким, и коэффициент падал к LERP_MIN
// вместе с губами). Пороги/кривая — константы здесь, эмпирические
// (лендмарки в нормализованном 0..1 видео-пространстве): MOTION_LOW/HIGH —
// границы смещения ОДНОЙ точки на кадр в этих единицах, LERP_MIN/MAX —
// соответствующие им коэффициенты. Почти неподвижная точка (дрожь трекера,
// не реальное движение) — сильное сглаживание (LERP_MIN); быстро движущаяся
// точка (резкий поворот головы, шевелящиеся губы) — коэффициент почти
// LERP_MAX, координата практически прыгает на новую позицию без визуального
// отставания. LERP_MAX=0.92 даёт ≥90% схождения к сырой позиции за один
// кадр при резком движении (см. verify в scratchpad).
const MOTION_LOW = 0.004;
const MOTION_HIGH = 0.05;
const LERP_MIN = 0.06;
const LERP_MAX = 0.92;

// ─── адаптивное сглаживание blendshapes (см. createBlendshapeSmoother) ────
// Та же схема, что у лендмарков выше, но по скорости изменения score
// отдельно на каждую категорию (blendshapes — скаляры 0..1, а не точки в
// видео-пространстве, отсюда свои пороги). Раньше EMA была фиксированной
// (.35) — при быстрой мимике (жевание) это давало заметное отставание и
// срезанную амплитуду ПОВЕРХ уже сглаженных лендмарков (двойное
// сглаживание). BLEND_MOTION_LOW/HIGH — границы |raw-smoothed| за кадр,
// BLEND_LERP_MIN/MAX — соответствующие коэффициенты; подобраны так, чтобы
// 5 Гц колебание с амплитудой 0.3 (жевание) сохраняло ≥70% амплитуды на
// выходе (см. verify в scratchpad).
const BLEND_MOTION_LOW = 0.01;
const BLEND_MOTION_HIGH = 0.08;
const BLEND_LERP_MIN = 0.15;
const BLEND_LERP_MAX = 0.95;

// фаза 9: numFaces:2 всегда — второе лицо в UI можно включить/выключить
// тумблером (см. main.js), но сам landmarker всегда готов вернуть до двух
// лиц; переключение тумблера не пересоздаёт модель, просто main.js либо
// использует второй результат, либо игнорирует его (см. loop()).
export async function loadLandmarker(){
  const fileset = await FilesetResolver.forVisionTasks(
    'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.12/wasm');
  return FaceLandmarker.createFromOptions(fileset, {
    baseOptions:{ modelAssetPath:
      'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task',
      delegate:'GPU' },
    runningMode:'VIDEO', numFaces:2, outputFaceBlendshapes:true
  });
}

// экранные координаты (зеркалим по X — селфи)
export function toWorld(lm, aspect, out){
  return out.set(-(lm.x-.5)*2*aspect, -(lm.y-.5)*2, -lm.z*2*aspect);
}

// Сглаживание сырых лендмарков ОДИН РАЗ, сразу после detectForVideo — до
// этого сглаживалась только матрица анкера (внутри updateAnchor), а кожа и
// рот брали сырые, несглаженные лендмарки напрямую. Из-за этого при
// повороте головы кожа обгоняла осколки/убор/глаза/брови — те сидят на
// сглаженном анкере, а кожа дёргалась вместе с сырым трекингом. Теперь ВСЕ
// слои читают один и тот же сглаженный массив — лагу между слоями взяться
// физически неоткуда.
//
// Сглаживаем в исходном нормализованном видео-пространстве (x/y/z из
// MediaPipe, до toWorld) — это ПРОСТРАНСТВО, в котором лендмарки приходят
// каждый кадр, и слои сами вызывают toWorld() над уже сглаженными точками
// точно так же, как раньше вызывали его над сырыми.
//
// Сила сглаживания — АДАПТИВНАЯ, не ручной слайдер, и СВОЯ У КАЖДОЙ ТОЧКИ:
// для каждого лендмарка отдельно считаем его смещение за кадр (сырое
// относительно уже сглаженного состояния — это и есть "куда сейчас нужно
// доехать") и коэффициент лерпа берём по кривой от этой величины (константы
// MOTION_LOW/HIGH, LERP_MIN/MAX — в начале файла). Базис анкера
// (updateAnchor) при этом всё равно получает согласованный результат — он
// строится из точек лба/глаз/подбородка, которые в норме двигаются вместе
// (голова — жёсткое тело), и каждая из них получает похожий коэффициент,
// потому что похожа её собственная скорость.
function smoothstep01(t){ return t*t*(3-2*t); }

// низкий/высокий порог величины движения -> коэффициент лерпа min/max по
// smoothstep-кривой между ними. Общая форма для лендмарков и blendshapes,
// каждый вызывающий код передаёт свои константы.
function adaptiveLerp(value, low, high, min, max){
  const t = Math.min(1, Math.max(0, (value - low) / (high - low)));
  return min + (max - min) * smoothstep01(t);
}

function adaptiveLerpK(displacement){
  return adaptiveLerp(displacement, MOTION_LOW, MOTION_HIGH, LERP_MIN, LERP_MAX);
}

export function createLandmarkSmoother(){
  let smoothed = null; // держим один и тот же массив {x,y,z}, мутируем на месте
  return {
    // Принудительный холодный старт на следующий update() — тот же путь,
    // что и при самом первом кадре (smoothed===null ниже): маска садится
    // на сырые лендмарки без единого кадра лерпа. Нужен при возврате лица
    // после потери трекинга (main.js) — иначе "куда сейчас нужно доехать"
    // считалось бы от позиции, замороженной ещё до пропажи, и лицо видимо
    // подъезжало бы к новому месту несколько кадров вместо мгновенной посадки.
    reset(){ smoothed = null; },
    update(rawLms){
      if (!smoothed){
        smoothed = rawLms.map(p => ({ x:p.x, y:p.y, z:p.z }));
        return smoothed;
      }
      for (let i=0;i<rawLms.length;i++){
        const s = smoothed[i], r = rawLms[i];
        const dx = r.x-s.x, dy = r.y-s.y, dz = r.z-s.z;
        const dist = Math.sqrt(dx*dx + dy*dy + dz*dz);
        const lerpK = adaptiveLerpK(dist);
        s.x += dx * lerpK;
        s.y += dy * lerpK;
        s.z += dz * lerpK;
      }
      return smoothed;
    }
  };
}

// фаза 9: сопоставление лиц между кадрами по близости центроида —
// MediaPipe не гарантирует стабильный порядок в res.faceLandmarks (лицо,
// бывшее индексом 0, на следующем кадре может прийти индексом 1). rawCentroids
// — центроиды лиц В ЭТОМ кадре (порядок = как пришли от MediaPipe),
// prevCentroids — центроиды слотов (слот 0 = левая панель, слот 1 = правая)
// из ПРЕДЫДУЩЕГО кадра, null для слота, у которого ещё не было ни одного
// найденного лица. Возвращает slots — массив длиной prevCentroids.length,
// slots[i] = индекс в rawCentroids для слота i, или -1, если слоту в этом
// кадре ничего не досталось.
//
// Жадное сопоставление по глобально минимальной дистанции: сортируем ВСЕ
// пары (слот с известным prevCentroid × сырое лицо) по дистанции и разбираем
// от ближайшей — для ≤2 слотов и ≤2 лиц (numFaces:2, см. loadLandmarker)
// это даёт ТОЧНО оптимальное паросочетание, не просто локально жадное:
// когда вариантов пар всего два (0↔0+1↔1 или 0↔1+1↔0), выбор более дешёвого
// первого ребра однозначно определяет и второе. Слоты без prevCentroid
// (первое появление, "холодный старт") и лица, не разобранные жадным шагом,
// достаются по возрастанию world x — левее на экране = слот с меньшим
// индексом, что и определяет "слот 0 = левая панель" на самом первом кадре.
export function matchFaces(rawCentroids, prevCentroids){
  const numSlots = prevCentroids.length;
  const n = rawCentroids.length;
  const slots = new Array(numSlots).fill(-1);
  if (n === 0) return slots;

  const pairs = [];
  for (let s=0; s<numSlots; s++){
    if (!prevCentroids[s]) continue;
    for (let r=0; r<n; r++) pairs.push({ s, r, d: centroidDist(prevCentroids[s], rawCentroids[r]) });
  }
  pairs.sort((a,b) => a.d - b.d);
  const usedSlots = new Set(), usedRaw = new Set();
  for (const p of pairs){
    if (usedSlots.has(p.s) || usedRaw.has(p.r)) continue;
    slots[p.s] = p.r;
    usedSlots.add(p.s); usedRaw.add(p.r);
  }

  const remainingRaw = [];
  for (let r=0; r<n; r++) if (!usedRaw.has(r)) remainingRaw.push(r);
  remainingRaw.sort((a,b) => rawCentroids[a].x - rawCentroids[b].x);
  let ri = 0;
  for (let s=0; s<numSlots; s++){
    if (slots[s] !== -1) continue;
    if (ri < remainingRaw.length) slots[s] = remainingRaw[ri++];
  }
  return slots;
}

function centroidDist(a, b){
  const dx = a.x-b.x, dy = a.y-b.y;
  return Math.sqrt(dx*dx + dy*dy);
}

// фаза 9, часть A п.3: слот 1 (правая панель) получает лицо СТРОГО когда
// сырых лиц реально ≥2 одновременно. Единственное оставшееся (или полное
// отсутствие) лицо всегда достаётся слоту 0 — даже если секунду назад
// именно слот 1 вёл именно этого человека: никакой sticky-идентичности
// через центроид для перехода "было двое, осталось одно". Без этого правила
// riг2 продолжал бы вести человека, оставшегося в кадре в одиночестве,
// вместо честного затухания (и ровно это давало баг "маска второго слота
// залипает навсегда" при выключении тумблера "2 faces").
export function assignFaceSlots(rawCentroids, prevCentroids){
  const numSlots = prevCentroids.length;
  if (numSlots < 2 || rawCentroids.length < 2){
    const slots = new Array(numSlots).fill(-1);
    if (numSlots > 0 && rawCentroids.length > 0){
      slots[0] = matchFaces(rawCentroids, [prevCentroids[0] ?? null])[0];
    }
    return slots;
  }
  return matchFaces(rawCentroids, prevCentroids);
}

// фаза 9, часть A: удержание/затухание лица — теперь как ДВЕ отдельные
// чистые функции вместо одного блока в main.js, чтобы поведение можно было
// проверить в node (см. verify в scratchpad) без DOM/THREE.
//
// updateFaceFoundState — вызывается на ГРАНИЦЕ кадра видео (detectForVideo),
// не на каждый rAF-тик: только тогда меняется сам факт "найдено ли лицо".
// enabled=false (риг выключен — тумблер "2 faces" снят) переводит потерю
// лица в НЕМЕДЛЕННОЕ затухание, минуя восьмисекундное удержание — п.1:
// "немедленно запускает fade-out". enabled=true (обычная временная потеря,
// риг всё ещё включён) — обычный HOLD, как и раньше (п.2).
export function updateFaceFoundState(state, { found, enabled, now, holdMs }){
  let { faceEverSeen, faceLostAt, fadeInStart, fadeInFrom } = state;
  if (found){
    if (faceLostAt !== null){
      fadeInStart = now;
      fadeInFrom = state.maskOpacity;
      faceLostAt = null;
    }
    faceEverSeen = true;
  } else if (faceEverSeen && faceLostAt === null){
    faceLostAt = now;
    fadeInStart = null; // были на середине fade-in - отменяем, идём на затухание
  }

  // риг выключен (тумблер "2 faces" снят) — НЕМЕДЛЕННО в фазу затухания,
  // минуя (или прерывая НА СЕРЕДИНЕ) восьмисекундное удержание. Проверяем
  // безусловно каждый кадр, а не только в момент самой потери — иначе риг,
  // уже сидящий в HOLD от естественной потери лица на момент выключения
  // тумблера, доиграл бы удержание до конца вместо немедленного затухания
  // (п.1: "немедленно запускает fade-out"). Math.min — не отматываем
  // затухание НАЗАД, если оно уже и так продвинулось дальше этой точки.
  if (!enabled && faceLostAt !== null){
    faceLostAt = Math.min(faceLostAt, now - holdMs);
    fadeInStart = null;
  }

  return { ...state, faceEverSeen, faceLostAt, fadeInStart, fadeInFrom };
}

// computeFaceOpacity — вызывается КАЖДЫЙ rAF-тик (не только на кадрах
// видео) от свежего wall-clock now, иначе анимация шла бы рывками по
// частоте камеры (~30) вместо герцовки экрана. При enabled===false и
// полностью погасшем состоянии (maskOpacity<=0) целиком чистит состояние
// трекинга — п.1: "последний кадр не оставлять", следующая активация этого
// рига начинается с холодного старта, а не с протухших данных.
export function computeFaceOpacity(state, { enabled, now, holdMs, fadeMs }){
  let { faceEverSeen, faceLostAt, fadeInStart, fadeInFrom, maskOpacity } = state;

  if (faceLostAt !== null){
    const missingFor = now - faceLostAt;
    maskOpacity = missingFor <= holdMs ? 1 : 1 - Math.min(1, (missingFor - holdMs) / fadeMs);
  } else if (fadeInStart !== null){
    const t = Math.min(1, (now - fadeInStart) / fadeMs);
    maskOpacity = fadeInFrom + (1 - fadeInFrom) * t;
    if (t >= 1) fadeInStart = null;
  } else {
    // faceEverSeen===false здесь означает "риг в состоянии покоя после
    // полной очистки (см. ниже) или ещё ни разу не активирован" — opacity
    // тогда честно 0 (а не 1), хоть на рендер это и не влияет (visible уже
    // false гейтит всё), чтобы состояние не выглядело противоречиво само
    // по себе (maskOpacity=1 у рига, которого нет и не было).
    maskOpacity = faceEverSeen ? 1 : 0;
  }

  if (!enabled && faceEverSeen && maskOpacity <= 0 && fadeInStart === null){
    faceEverSeen = false;
    faceLostAt = null;
  }

  return { faceEverSeen, faceLostAt, fadeInStart, fadeInFrom, maskOpacity, visible: faceEverSeen };
}

// базис лица (позиция+ориентация+масштаб анкера). Лендмарки на входе уже
// сглажены (см. createLandmarkSmoother выше) — второе сглаживание поверх
// не нужно и не делается: базис пересчитывается заново из уже сглаженных
// точек каждый кадр, без собственного EMA/slerp.
export function createFaceTracker(){
  const tmpA = new THREE.Vector3(), tmpB = new THREE.Vector3(), tmpC = new THREE.Vector3();
  const foreV = new THREE.Vector3(), noseV = new THREE.Vector3();
  const ax = new THREE.Vector3(), ay = new THREE.Vector3(), az = new THREE.Vector3();
  const M = new THREE.Matrix4();
  const quat = new THREE.Quaternion();
  const scaleVec = new THREE.Vector3();

  return {
    updateAnchor(lms, aspect, anchor, userScale){
      const eyeR = toWorld(lms[33], aspect, tmpA);   // внешний угол одного глаза
      const eyeL = toWorld(lms[263], aspect, tmpB);
      const chin = toWorld(lms[152], aspect, tmpC);
      const fore = toWorld(lms[10], aspect, foreV);
      const nose = toWorld(lms[1], aspect, noseV);

      ax.copy(eyeL).sub(eyeR);
      const ipd = ax.length() || .2;
      ax.normalize();
      ay.copy(fore).sub(chin).normalize();
      az.crossVectors(ax, ay).normalize();
      ay.crossVectors(az, ax).normalize();

      M.makeBasis(ax, ay, az);
      quat.setFromRotationMatrix(M);

      const s = ipd * userScale;
      scaleVec.set(s, s, s);
      anchor.matrix.compose(nose, quat, scaleVec);
      anchor.matrixWorldNeedsUpdate = true;
    }
  };
}

// адаптивное сглаживание блендшейпов по имени категории — иначе дрожит.
// Коэффициент считается отдельно на каждую категорию от скорости её
// изменения между кадрами (сырое значение относительно уже сглаженного —
// как и для лендмарков), а не фиксированной EMA: медленная мимика
// сглаживается как раньше, быстрая (жевание) проходит почти без лага.
// Возвращает один и тот же объект каждый кадр (мутируется на месте).
export function createBlendshapeSmoother(){
  const smoothed = {};
  return {
    update(categories){
      if (categories){
        for (const cat of categories){
          const prev = smoothed[cat.categoryName] ?? cat.score;
          const k = adaptiveLerp(Math.abs(cat.score - prev),
            BLEND_MOTION_LOW, BLEND_MOTION_HIGH, BLEND_LERP_MIN, BLEND_LERP_MAX);
          smoothed[cat.categoryName] = prev + (cat.score - prev) * k;
        }
      }
      return smoothed;
    }
  };
}
