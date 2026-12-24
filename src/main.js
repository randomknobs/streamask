import * as THREE from 'three';
import { reseed, seedFrom } from './rng.js';
import { palette } from './palette.js';
import { loadLandmarker, createFaceTracker, createBlendshapeSmoother, createLandmarkSmoother,
         toWorld, assignFaceSlots, updateFaceFoundState, computeFaceOpacity } from './tracking.js';
import * as skinLayer from './layers/skin.js';
import * as shardsLayer from './layers/shards.js';
import * as mouthLayer from './layers/mouth.js';
import * as eyesLayer from './layers/eyes.js';
import * as browsLayer from './layers/brows.js';
import * as crownLayer from './layers/crown.js';
import { setupFacePanel, setupGlobalControls, setTwoFacesActive } from './ui.js';
import * as storage from './storage.js';
import { createRecorder, dataUrlToBlobSync, extensionForMime } from './record.js';
import { createAudioAnalyzer } from './audio.js';
import { isMobileDevice } from './responsive.js';
import { processVideoFile, VideoFileError, VideoFileCanceled } from './videofile.js';
import { FILE_PRESET, flattenAnchor, fitRig, skinBackAmount, coverFace } from './filemask.js';

// ─── удержание маски при потере трекинга лица (см. loop()) ────────────────
// Поворот головы, рука перед камерой, резкое движение — detectForVideo
// какое-то время не возвращает лицо. Вместо немедленного скрытия слоёв держим
// маску на последних валидных лендмарках FACE_HOLD_MS, и только если лицо не
// вернулось за это время — плавно гасим все слои по opacity за FACE_FADE_MS
// (не мгновенно). Обратное появление лица гасится тем же таймингом в другую
// сторону, от той точки, на которой остановилось затухание. Фаза 9: логика
// не изменилась, просто теперь применяется НЕЗАВИСИМО к каждому лицу (rig).
const FACE_HOLD_MS = 8000;
const FACE_FADE_MS = 400;

// ─── фаза 7: реакция на звук (см. audio.js, loop()) ────────────────────────
// Окно кратковременной инверсии кожи на удар низких (см. skin.js
// setAudioReactivity/beatFlash) — main.js держит его открытым эти
// миллисекунды после каждого зафиксированного удара, дальше beatFlash сам
// падает в 0. Один общий микрофон/анализатор на оба лица (фаза 9 п.5).
const BEAT_FLASH_MS = 100;

// ─── фаза 9, часть C: режим столкновений (тумблер "collide") ──────────────
// Работает только когда реально трекаются оба лица. Не триггерит удар на
// каждом кадре пересечения габаритных сфер — только на "восходящем фронте"
// (только что начали пересекаться) со скоростью сближения выше порога, с
// коротким кулдауном — иначе один затяжной контакт сыпал бы десятками ударов
// подряд вместо одного. Скорость сближения (не факт пересечения сам по себе)
// задаёт силу — резко навстречу друг другу равно сильнее отрыв.
const COLLIDE_RADIUS_K = 1.3;            // габаритная сфера лица = anchor scale (IPD) × это
const COLLIDE_VELOCITY_THRESHOLD = 0.4;  // мин. скорость сближения центроидов (ед./с), ниже — не удар
const COLLIDE_SPEED_NORMALIZATION = 2.0; // скорость сближения, дающая strength=1 (полный эффект)
const COLLIDE_COOLDOWN_MS = 600;         // не триггерить повторно раньше, чем через это время

const $ = id => document.getElementById(id);
const video = $('cam'), canvas = $('gl'), statusEl = $('status'), errEl = $('err');

/* ────────────────────────── three setup ───────────────────────── */
// preserveDrawingBuffer:true — фаза 6 читает этот канвас из record.js на
// requestVideoFrameCallback, отдельном от основного цикла рендера коллбэке
// (нарочно, см. record.js: так композит идёт по кадрам камеры, а не по
// герцовке дисплея). Без preserveDrawingBuffer браузер вправе очистить
// буфер сразу после renderer.render() и до того, как rVFC успеет его
// прочитать — композит ловил бы случайные пустые кадры.
const renderer = new THREE.WebGLRenderer({canvas, alpha:true, antialias:true, preserveDrawingBuffer:true});
renderer.setPixelRatio(Math.min(devicePixelRatio,2));
const scene = new THREE.Scene();
const camera = new THREE.OrthographicCamera(-1,1,1,-1,-10,10);

// функцией — сцена видеофайла (см. createFileMaskHost) освещена так же, как лайв
function addLights(target){
  target.add(new THREE.AmbientLight(0xffffff,1.1));
  const d1 = new THREE.DirectionalLight(0xffffff,1.4); d1.position.set(1,1,2); target.add(d1);
  const d2 = new THREE.DirectionalLight(0x88aaff,.7); d2.position.set(-1.5,-.5,1); target.add(d2);
}
addLights(scene);

// tracker — общий на оба лица: updateAnchor() пишет только в переданный ей
// anchor и мутирует свои же tmp-векторы/матрицы (см. tracking.js), вызовы
// друг за другом в одном кадре для двух разных анкеров безопасны — каждый
// вызов полностью завершается прежде, чем начнётся следующий.
const tracker = createFaceTracker();
const recorder = createRecorder({ video, glCanvas: canvas });
const tmpCentroidVec = new THREE.Vector3(); // скретч для центроидов лиц при сопоставлении (см. loop())

/* ────────────────────────── фаза 9: два лица ──────────────────────
   rig — весь набор состояния ОДНОГО лица: анкер, сглаживатели, слои,
   сид, оверрайды слайдеров, заморозка, статус удержания/затухания.
   rig1 — левая панель (#ui), всегда активна. rig2 — правая (#ui2),
   создаётся лениво при первом включении тумблера "2 faces" и дальше живёт
   до конца сессии (выключение тумблера только прячет её, не уничтожает —
   повторное включение не рероллит заново). */
function createFaceRig(idSuffix, rigScene = scene){
  const anchor = new THREE.Group();
  anchor.matrixAutoUpdate = false;
  anchor.visible = false;
  rigScene.add(anchor);
  return {
    idSuffix,
    scene: rigScene,
    anchor,
    lmSmoother: createLandmarkSmoother(),
    blend: createBlendshapeSmoother(),
    skin: null, shards: null, mouth: null, eyes: null, brows: null, crown: null,
    currentSeed: '',
    userScale: 1,
    showSkin: true, showShards: true, showCrown: true, showEyes: true, showBrows: true, showMouth: true,
    // null = слайдер ещё не тронут, слой берёт сгенерированное из сида;
    // как только пользователь двигает слайдер — абсолютное значение здесь,
    // реролл (generateFace) его не трогает и не перезаписывает.
    skinExtensionOverride: null, skinWidthOverride: null, shardDensityOverride: null,
    // множитель на mouthEnergy — не оверрайд поверх сгенерированного и не
    // часть сида, просто сила реакции на мимику, дефолт 1.
    mouthReactionMul: 1,
    // заморозка — останавливает ТОЛЬКО генеративную анимацию (шум кожи/рта,
    // спин/пульс осколков) ЭТОГО лица, не трекинг и не реакцию на мимику.
    frozen: false, freezeT: 0, t0: performance.now(),
    mouthEnergy: 0, jawOpen: 0,
    // удержание/затухание при потере лица — своё состояние на rig, полностью
    // независимое от второго (одно лицо может быть потеряно/гаснуть, пока
    // другое трекается нормально).
    faceEverSeen: false, faceLostAt: null, fadeInStart: null, fadeInFrom: 1, maskOpacity: 1,
    // центроид этого лица В МИРОВОМ пространстве на прошлом кадре — для
    // сопоставления лиц между кадрами (см. assignFaceSlots в tracking.js).
    prevCentroid: null,
    // rig1 активна всегда; rig2 — только пока включён тумблер "2 faces"
    // (см. toggleTwoFaces). "Активна" значит "может получить лицо в
    // сопоставлении слотов" — деактивированный rig2 НЕ ищет лицо заново, но
    // ПРОДОЛЖАЕТ доигрывать затухание уже показанной маски (см. loop()),
    // а не пропадает мгновенно.
    active: true,
  };
}

const rig1 = createFaceRig('');
const rig2 = createFaceRig('2');
rig2.active = false;
let rig2Initialized = false;
let panel2Controls = null; // {stopAuto()} — из setupFacePanel('2', ...), см. ui-секцию внизу

function initFaceLayers(rig){
  rig.skin = skinLayer.create({ scene: rig.scene, palette: [], params: {} });
  // если пользователь уже трогал слайдер до того, как кожа успела
  // создаться, применяем запомненное значение сейчас (override===null —
  // кожа берёт сгенерированное из сида, см. skin.js).
  if (rig.skinExtensionOverride !== null) rig.skin.setExtensionOverride(rig.skinExtensionOverride);
  if (rig.skinWidthOverride !== null) rig.skin.setWidthExtensionOverride(rig.skinWidthOverride);
  rig.mouth = mouthLayer.create({ scene: rig.scene, palette: [], params: {} });
}

function generateFace(rig, seedStr){
  if(rig.shards){ rig.anchor.remove(rig.shards.object3D); rig.shards.dispose(); }
  if(rig.eyes){ rig.anchor.remove(rig.eyes.object3D); rig.eyes.dispose(); }
  if(rig.brows){ rig.anchor.remove(rig.brows.object3D); rig.brows.dispose(); }
  if(rig.crown){ rig.anchor.remove(rig.crown.object3D); rig.crown.dispose(); }

  rig.currentSeed = seedStr || Math.random().toString(36).slice(2,9);
  const seedNum = seedFrom(rig.currentSeed);
  reseed(seedNum);

  const cols = palette();

  rig.shards = shardsLayer.create({ scene, palette: cols, params: { density: rig.shardDensityOverride ?? 1 } });
  rig.anchor.add(rig.shards.object3D);
  rig.shards.object3D.visible = rig.showShards;

  rig.eyes = eyesLayer.create({ palette: cols, params: {}, seedNum });
  rig.anchor.add(rig.eyes.object3D);

  rig.brows = browsLayer.create({ palette: cols, params: {} });
  rig.anchor.add(rig.brows.object3D);

  rig.crown = crownLayer.create({ palette: cols, params: {} });
  rig.anchor.add(rig.crown.object3D);
  rig.crown.object3D.visible = rig.showCrown;

  rig.skin.applyPalette(cols);
  rig.mouth.applyPalette(cols);
}

// реролл (кнопка/auto) — генерирует новый случайный сид И обновляет
// url hash. Прямой вызов generateFace (без reroll) используется там, где
// сид уже известен заранее (recall, восстановление из hash при загрузке).
function rerollFace(rig){
  if (fileBusy) return; // идёт обработка файла, лайв на паузе — в т.ч. для auto-таймера
  generateFace(rig, undefined);
  updateUrlHash();
}

// url hash кодирует сиды ОБОИХ лиц через "~", только rig1 — если вторая
// панель выключена (тот же формат, что и до фазы 9, для одиночных ссылок
// полностью обратно совместим — просто один сид без разделителя).
function updateUrlHash(){
  location.hash = rig2.active ? `${rig1.currentSeed}~${rig2.currentSeed}` : rig1.currentSeed;
}

// пересобрать ТОЛЬКО осколки на текущем сиде этого лица с новым density, не
// трогая остальные слои — безопасно, потому что shards.create() тратит
// одинаковое число случайных чисел независимо от density (см. shards.js),
// так что позиция в общем rnd после неё не меняется и crown/brows не поедут.
function regenerateShardsOnly(rig){
  if (!rig.shards) return;
  reseed(seedFrom(rig.currentSeed));
  const cols = palette();
  rig.anchor.remove(rig.shards.object3D);
  rig.shards.dispose();
  rig.shards = shardsLayer.create({ scene, palette: cols, params: { density: rig.shardDensityOverride ?? 1 } });
  rig.anchor.add(rig.shards.object3D);
  rig.shards.object3D.visible = rig.showShards;
}

// "2 faces" — включает/выключает правую панель. seedForActivation задаётся
// явно при восстановлении из сохранённой композиции/url hash — иначе (обычный
// клик по тумблеру) лицо генерируется со случайным сидом, как обычный реролл.
// Выключение НЕ уничтожает rig2 — второй набор слоёв остаётся жить (скрытым),
// повторное включение не рероллит его заново.
//
// Выключение НЕ прячет маску мгновенно: rig2.active=false просто говорит
// сопоставлению слотов в loop() больше не искать для rig2 лицо — дальше
// updateFaceFoundState/computeFaceOpacity (tracking.js) сами доигрывают
// немедленное затухание (минуя HOLD) и полностью чистят состояние rig2
// после его завершения (см. loop(), фаза 9 часть A). Никакой ручной
// anchor.visible=false здесь не нужен и не должен быть — иначе смысл
// затухания (плавно, а не рывком) теряется.
function toggleTwoFaces(on, seedForActivation){
  if (on){
    if (!rig2Initialized){
      initFaceLayers(rig2);
      generateFace(rig2, seedForActivation);
      rig2Initialized = true;
    } else if (seedForActivation){
      generateFace(rig2, seedForActivation);
    }
    rig2.active = true;
  } else {
    rig2.active = false;
    panel2Controls?.stopAuto();
  }
  $('ui2').classList.toggle('off', !on);
  $('twoFacesToggle').checked = on;
  setTwoFacesActive(on); // фаза 10 п.4 — таб-бар/body.two-faces (см. ui.js)
}

/* ────────────────────────── фаза 5: сохранение/рекол ────────────── */
// Собирает только РУЧНЫЕ оверрайды (не в сид) — всё остальное детерми-
// нированно восстанавливается из seed при generateFace(). Пустые (null,
// нетронутые) слайдеры в объект не попадают — сравни с skin.js/shards.js,
// где override===null означает "бери сгенерированное".
function getOverrideParams(rig){
  const p = {};
  if (rig.skinExtensionOverride !== null) p.skinExtension = rig.skinExtensionOverride;
  if (rig.skinWidthOverride !== null) p.skinWidth = rig.skinWidthOverride;
  if (rig.shardDensityOverride !== null) p.density = rig.shardDensityOverride;
  return p;
}

// Обратная операция — восстанавливает состояние оверрайдов ИЗ сохранённых
// параметров (ключей может не быть — тогда конкретный слайдер возвращается
// в null, "бери сгенерированное", а не остаётся от предыдущей маски).
function applyOverrideParams(rig, p){
  rig.skinExtensionOverride = p.skinExtension ?? null;
  rig.skinWidthOverride = p.skinWidth ?? null;
  rig.shardDensityOverride = p.density ?? null;
  if (rig.skin){
    rig.skin.setExtensionOverride(rig.skinExtensionOverride);
    rig.skin.setWidthExtensionOverride(rig.skinWidthOverride);
  }
  // density применяется через generateFace() -> shards.create({params:{density}}),
  // отдельного вызова на существующий объект shards не требуется.

  // слайдеры визуально отражают то, что реально применилось; нетронутые в
  // сохранённой маске параметры не трогаем — их эффективное значение и так
  // не зависит от текущего положения бегунка (override===null).
  if (p.skinExtension != null) $('skinExtension'+rig.idSuffix).value = p.skinExtension;
  if (p.skinWidth != null) $('skinWidth'+rig.idSuffix).value = p.skinWidth;
  if (p.density != null) $('density'+rig.idSuffix).value = p.density;
}

// Фаза 9 п.6: сохраняется композиция ЦЕЛИКОМ — оба сида вместе (если вторая
// панель активна), одной записью в коллекции. seed2/params2 отсутствуют у
// одноличных сохранений (в т.ч. старых, из-до фазы 9) — recallAll() тогда
// просто выключает вторую панель, ничего не восстанавливая для неё.
function recallAll(entry){
  applyOverrideParams(rig1, entry.params || {});
  generateFace(rig1, entry.seed);
  if (entry.seed2){
    applyOverrideParams(rig2, entry.params2 || {});
    toggleTwoFaces(true, entry.seed2);
  } else {
    toggleTwoFaces(false);
  }
  updateUrlHash();
}

// вызывается из loop() СРАЗУ после renderer.render(), пока буфер WebGL
// точно валиден — canvas создан без preserveDrawingBuffer, так что
// toDataURL/drawImage из обработчика клика (вне цикла рендера) рискует
// поймать уже очищенный браузером буфер вместо текущего кадра.
let pendingSave = false;
function captureThumbnail(){
  // читает уже скомпонованный канвас — если активны обе панели, миниатюра
  // естественным образом содержит оба лица (общая сцена, общий рендер).
  const off = document.createElement('canvas');
  off.width = storage.STORAGE_THUMB_MAX_PX; off.height = storage.STORAGE_THUMB_MAX_PX;
  const octx = off.getContext('2d');
  const cw = canvas.width, ch = canvas.height;
  const side = Math.min(cw, ch) || 1;
  const sx = (cw-side)/2, sy = (ch-side)/2;
  octx.drawImage(canvas, sx, sy, side, side, 0, 0, off.width, off.height);
  return off.toDataURL('image/jpeg', 0.6);
}

function doSave(){
  const entry = {
    seed: rig1.currentSeed,
    name: rig2.active ? `${rig1.currentSeed}+${rig2.currentSeed}` : rig1.currentSeed,
    ts: Date.now(), thumb: captureThumbnail(), params: getOverrideParams(rig1),
  };
  if (rig2.active){
    entry.seed2 = rig2.currentSeed;
    entry.params2 = getOverrideParams(rig2);
  }
  const res = storage.add(entry);
  if (!res.ok){
    if (res.reason === 'limit') alert(`Reached the limit of ${res.limit} masks (currently ${res.current}). Delete something to save a new one.`);
    else if (res.reason === 'quota') alert('The browser refused to save (localStorage is full). Delete a few masks to free up space.');
    else alert('Could not save the mask.');
    return;
  }
  renderGallery();
}

function renderGallery(){
  const gal = $('gallery');
  gal.innerHTML = '';
  const items = storage.list();
  const countText = `${items.length}/${storage.STORAGE_LIMIT}`;
  $('galleryCount').textContent = countText;
  $('galleryModalCount').textContent = countText;
  for (const entry of items.slice().reverse()){ // новые сверху
    const el = document.createElement('div');
    el.className = 'thumb';
    el.title = entry.name;

    const img = document.createElement('img');
    img.src = entry.thumb;
    img.alt = entry.name;

    const nameEl = document.createElement('div');
    nameEl.className = 'thumb-name';
    nameEl.textContent = entry.name;

    const delBtn = document.createElement('button');
    delBtn.className = 'thumb-del';
    delBtn.textContent = '×';
    delBtn.title = 'delete';
    delBtn.onclick = e => { e.stopPropagation(); storage.remove(entry.ts); renderGallery(); };

    el.append(img, nameEl, delBtn);
    el.onclick = () => { recallAll(entry); closeCollection(); };
    el.ondblclick = () => {
      const newName = prompt('New mask name:', entry.name);
      if (newName){ storage.rename(entry.ts, newName); renderGallery(); }
    };
    gal.appendChild(el);
  }
}

function openCollection(){
  $('galleryModal').classList.remove('modal-hidden');
}
function closeCollection(){
  $('galleryModal').classList.add('modal-hidden');
}

/* ────────────────────── фаза 6/6b: запись и «поделиться» ───────── */
function formatTime(sec){
  const m = Math.floor(sec/60), s = Math.floor(sec%60);
  return `${String(m).padStart(2,'0')}:${String(s).padStart(2,'0')}`;
}

function downloadBlob(blob, filename){
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

/* ─────────────────────── общий поток микрофона ───────────────────
   getUserMedia({audio}) запрашивается не более одного раза на выбранное
   устройство и кэшируется здесь — запись и анализатор фазы 7 переиспользуют
   один и тот же MediaStream вместо двух независимых разрешений/дорожек.
   micConsumers считает, кому он сейчас реально нужен ('record'/'audio') —
   реальный поток останавливается только когда список опустел целиком, а не
   при выключении ЛЮБОГО ОДНОГО потребителя: иначе выключение тумблера audio
   во время идущей записи со звуком обрывало бы звук записи, и наоборот. */
let micStream = null;
let micStreamDeviceId = undefined;
const micConsumers = new Set();

async function ensureMicStream(deviceId){
  if (micStream && micStreamDeviceId === deviceId) return micStream;
  if (micStream) micStream.getTracks().forEach(t => t.stop());
  const constraints = { audio: deviceId ? { deviceId: { exact: deviceId } } : true };
  micStream = await navigator.mediaDevices.getUserMedia(constraints);
  micStreamDeviceId = deviceId;
  await listMicDevices();
  return micStream;
}

function stopMicStream(){
  if (micStream) micStream.getTracks().forEach(t => t.stop());
  micStream = null;
  micStreamDeviceId = undefined;
}

async function acquireMicStream(consumer, deviceId){
  micConsumers.add(consumer);
  return ensureMicStream(deviceId);
}

function releaseMicStream(consumer){
  micConsumers.delete(consumer);
  if (micConsumers.size === 0) stopMicStream();
}

async function listMicDevices(){
  const sel = $('micDevice');
  const devs = (await navigator.mediaDevices.enumerateDevices())
                 .filter(d => d.kind === 'audioinput');
  const active = micStream?.getAudioTracks()[0]?.getSettings()?.deviceId;
  sel.innerHTML = '';
  devs.forEach((d,i) => {
    const o = document.createElement('option');
    o.value = d.deviceId; o.textContent = d.label || `microphone ${i+1}`;
    if (d.deviceId === active) o.selected = true;
    sel.appendChild(o);
  });
}

$('micToggle').onchange = async () => {
  if ($('micToggle').checked){
    try { await acquireMicStream('record', $('micDevice').value || undefined); }
    catch(e){
      console.error(e);
      alert('Could not access the microphone: ' + e.message);
      $('micToggle').checked = false;
      micConsumers.delete('record');
    }
  } else {
    releaseMicStream('record');
  }
};

/* ───────────────────────── фаза 7: реакция на звук ─────────────────
   AnalyserNode строится поверх того же общего потока (acquireMicStream) —
   пока тумблер audio выключен, analyzer.connect() ни разу не вызывается и
   getUserMedia не запрашивается вовсе (см. audioToggle.onchange ниже).
   Один общий анализатор на оба лица (фаза 9 п.5) — обе панели реагируют на
   один и тот же микрофон, каждая своими слоями (см. applyAudioAndAnimate). */
const audioAnalyzer = createAudioAnalyzer();
let audioSensitivity = 1;
let audioState = { low:0, mid:0, high:0, level:0, beat:false };
let beatFlashUntil = 0;

// тумблер-кнопка, как и остальные слои (skin/shards/...) — не отдельный
// чекбокс с зеркалящим состояние button.onclick, состояние живёт только в
// классе 'on' самой кнопки.
$('audio').onclick = async () => {
  const turningOn = !$('audio').classList.contains('on');
  if (turningOn){
    try {
      const stream = await acquireMicStream('audio', $('micDevice').value || undefined);
      audioAnalyzer.connect(stream);
      $('audio').classList.add('on');
    } catch(e){
      console.error(e);
      alert('Could not access the microphone: ' + e.message);
      releaseMicStream('audio');
    }
  } else {
    audioAnalyzer.disconnect();
    releaseMicStream('audio');
    $('audio').classList.remove('on');
    $('audioMeterFill').style.width = '0%';
  }
};
$('audioSensitivity').oninput = e => { audioSensitivity = +e.target.value; };

$('micDevice').onchange = async () => {
  const deviceId = $('micDevice').value || undefined;
  if ($('micToggle').checked){
    try { await ensureMicStream(deviceId); }
    catch(e){ console.error(e); alert('Could not access the microphone: ' + e.message); }
  }
  if ($('audio').classList.contains('on')){
    try {
      const stream = await ensureMicStream(deviceId);
      audioAnalyzer.connect(stream);
    } catch(e){ console.error(e); alert('Could not access the microphone: ' + e.message); }
  }
};

async function toggleRecording(){
  if (recorder.isRecording){
    recorder.stopRecording();
    return;
  }
  if (fileRun) return; // рендерер занят видеофайлом

  const wantMic = $('micToggle').checked;
  const transparent = $('transparentToggle').checked;
  let mic = null;
  if (wantMic){
    try {
      mic = await ensureMicStream($('micDevice').value || undefined);
    } catch(e){
      console.error(e);
      alert('Could not access the microphone: ' + e.message + '. Recording without audio.');
    }
  }

  const started = recorder.startRecording({
    micStream: mic,
    transparent,
    onTick: sec => { $('recTimer').textContent = formatTime(sec); },
    onStop: (blob, mime) => {
      $('recStatus').style.display = 'none';
      $('record').classList.remove('on');
      $('record').textContent = '● record (V)';
      $('recFormatNote').style.display = 'none';
      downloadBlob(blob, `streamask-${rig1.currentSeed}-${Date.now()}.${extensionForMime(mime)}`);
      updateShareButtonLabel();
    },
    onWarnLong: () => alert('Recording has passed 10 minutes - consider stopping soon, long recordings use a lot of memory.'),
  });

  if (!started){
    alert('Recording is not supported in this browser.');
    return;
  }

  $('recStatus').style.display = 'flex';
  $('recTimer').textContent = '00:00';
  $('record').classList.add('on');
  $('record').textContent = '● stop (V)';
  if (recorder.usingMp4Fallback){
    $('recFormatNote').textContent = 'mp4 not supported here — recording webm instead';
    $('recFormatNote').style.display = 'block';
  }
  if (recorder.transparentFallbackActive){
    alert("This browser's encoder does not support a transparent background - recording on a green background instead.");
  }
}

// Держим готовый PNG-снимок ПОСЛЕДНЕГО кадра заранее (обновляется здесь, в
// фоне, throttled), а не готовим его в обработчике клика share — раньше
// doShare делал canvas.toDataURL + декодирование base64 ПОСЛЕ клика, и хотя
// сам по себе этот путь синхронный (без await), в реальных браузерах этого
// оказалось достаточно, чтобы потерять transient activation клика и словить
// NotAllowedError на navigator.share(). Теперь клик не делает вообще ничего,
// кроме чтения уже готового File и вызова share().
let latestSnapshotFile = null;
let lastSnapshotRefreshTs = 0;
const SNAPSHOT_REFRESH_MS = 1000;

function refreshLatestSnapshot(){
  const dataUrl = recorder.snapshotDataUrl({ transparent: $('transparentToggle').checked });
  const blob = dataUrlToBlobSync(dataUrl);
  latestSnapshotFile = new File([blob], `streamask-${rig1.currentSeed}.png`, { type:'image/png' });
}

// canShare — проверяем ИМЕННО через canShare({files}), не по user-agent
// (десктопный Chrome файлы не поддерживает вовсе, мобильные и Safari на
// macOS — да, и это не всегда совпадает с тем, что можно было бы угадать
// по UA).
function canShareFiles(mimeType){
  try { return !!navigator.canShare?.({ files:[new File([], 'probe', { type:mimeType })] }); }
  catch(e){ return false; }
}

function updateShareButtonLabel(){
  const mime = recorder.lastBlob ? (recorder.lastMime || 'video/webm') : 'image/png';
  $('share').textContent = canShareFiles(mime) ? 'share' : 'download';
}

// navigator.share() обязан вызываться синхронно из обработчика реального
// клика, без единого await до самого вызова — иначе браузер тихо отклоняет
// его как не идущий от жеста пользователя. file здесь уже готов заранее
// (см. refreshLatestSnapshot/onStop), само тело функции не делает ничего
// асинхронного до share().
function doShare(){
  const file = recorder.lastBlob
    ? new File([recorder.lastBlob], `streamask-${rig1.currentSeed}.${extensionForMime(recorder.lastMime)}`,
                { type: recorder.lastMime || 'video/webm' })
    : latestSnapshotFile;

  if (!file){
    alert('No frame ready yet - try again in a moment.');
    return;
  }

  const shareText = `seed: ${rig1.currentSeed}\nhttps://randomknobs.github.io/streamask/#${rig1.currentSeed}`;

  if (navigator.canShare?.({ files:[file] })){
    navigator.share({ files:[file], title:'streamask', text:shareText }).catch(e => {
      if (e.name === 'AbortError') return; // отмена пользователем — молча, не ошибка
      if (e.name === 'NotAllowedError'){
        // canShare() сказал "да", но share() всё равно отказал (activation/
        // политика — конкретная причина браузеру виднее, чем нам) — не
        // тупик для кнопки, откатываемся на скачивание файла.
        console.warn('navigator.share rejected with NotAllowedError, falling back to download:', e);
        downloadBlob(file, file.name);
        return;
      }
      console.error(e);
    });
  } else {
    downloadBlob(file, file.name);
  }
}

/* ────────────────────────── mediapipe ─────────────────────────── */
let landmarker = null;
async function initMP(){
  statusEl.textContent = 'loading model…';
  landmarker = await loadLandmarker();
}

// Слои и сид rig1 — отдельно от камеры и модели: режиму файла нужны маски и
// без лайва. Вызывается из обоих входов, срабатывает один раз.
let masksReady = false;
function initMasks(){
  if (masksReady) return;
  masksReady = true;
  initFaceLayers(rig1);
  // hash кодирует сиды обоих лиц через "~" (см. updateUrlHash) — старые
  // одноличные ссылки (без "~") остаются полностью рабочими как есть.
  const hashSeeds = (location.hash.slice(1) || '').split('~').filter(Boolean);
  generateFace(rig1, hashSeeds[0] || undefined);
  if (hashSeeds[1]) toggleTwoFaces(true, hashSeeds[1]);
  updateUrlHash();
  renderGallery();
  updateShareButtonLabel();
}

let currentStream = null;
async function initCam(deviceId){
  statusEl.textContent = 'camera…';
  if(currentStream) currentStream.getTracks().forEach(t => t.stop());
  // фаза 10: на мобильном просим кадр поменьше — MediaPipe тяжелее на
  // телефонных GPU/CPU, а инференс масштабируется примерно с числом
  // пикселей входа. 640×360 держит тот же аспект 16:9, что и 1280×720
  // (не 640×480 — тот был бы уже 4:3, сменил бы форму кадра между
  // мобильным и десктопом без причины). {ideal}, не жёсткое требование —
  // браузер сам подберёт ближайшее, что реально поддерживает камера.
  // Решается ОДИН раз при получении потока, не переоценивается на
  // resize/поворот экрана — иначе пришлось бы пересоздавать getUserMedia
  // на лету, что заметно дёрнуло бы картинку.
  const mobile = isMobileDevice();
  const constraints = { audio:false,
    video:{ width:{ideal: mobile?640:1280}, height:{ideal: mobile?360:720} } };
  if(deviceId) constraints.video.deviceId = { exact: deviceId };
  else constraints.video.facingMode = 'user'; // фронталка по умолчанию — и на десктопе, и на телефоне
  currentStream = await navigator.mediaDevices.getUserMedia(constraints);
  video.srcObject = currentStream;
  await new Promise(r => video.onloadedmetadata = r);
  await video.play();
  resize();
}

async function listDevices(){
  const sel = $('devices');
  const devs = (await navigator.mediaDevices.enumerateDevices())
                 .filter(d => d.kind === 'videoinput');
  const active = currentStream?.getVideoTracks()[0]?.getSettings()?.deviceId;
  sel.innerHTML = '';
  devs.forEach((d,i) => {
    const o = document.createElement('option');
    o.value = d.deviceId; o.textContent = d.label || `camera ${i+1}`;
    if(d.deviceId === active) o.selected = true;
    sel.appendChild(o);
  });
  sel.onchange = async () => {
    try { await initCam(sel.value); } catch(e){ errEl.textContent = 'Error: ' + e.message; }
  };
}

let aspect = 16/9;
function resize(){
  if (fileBusy) return; // размер и aspect сейчас по видеофайлу, вернёт host.end()
  const vw = video.videoWidth || 1280, vh = video.videoHeight || 720;
  aspect = vw/vh;
  const maxW = innerWidth, maxH = innerHeight;
  let w = maxW, h = w/aspect;
  if(h > maxH){ h = maxH; w = h*aspect; }
  video.style.width = canvas.style.width = w+'px';
  video.style.height = canvas.style.height = h+'px';
  renderer.setSize(w,h,false);
  camera.left = -aspect; camera.right = aspect; camera.top = 1; camera.bottom = -1;
  camera.updateProjectionMatrix();
}
addEventListener('resize', resize);

function setLayersOpacity(rig, v){
  if (rig.skin) rig.skin.setOpacity(v);
  if (rig.mouth) rig.mouth.setOpacity(v);
  if (rig.shards) rig.shards.setOpacity(v);
  if (rig.eyes) rig.eyes.setOpacity(v);
  if (rig.brows) rig.brows.setOpacity(v);
  if (rig.crown) rig.crown.setOpacity(v);
}

// Обрабатывает ОДИН найденный в этом кадре raw-face для конкретного rig —
// сглаживание лендмарков, анкер, геометрия слоёв, блендшейпы. faceEverSeen/
// faceLostAt/fadeInStart здесь больше НЕ трогаются — ими управляет чистая
// updateFaceFoundState (tracking.js), вызывается ДО этой функции в loop().
// justRegained — сигнал ОТТУДА "лицо только что вернулось после потери":
// сброс сглаживания лендмарков (маска садится на место сразу, без
// "подползания" за несколько кадров), см. createLandmarkSmoother.reset().
function processFaceFrame(rig, lmsRaw, blendCategories, justRegained){
  if (justRegained) rig.lmSmoother.reset();

  // сглаживаем лендмарки ОДИН раз здесь — все слои ниже (анкер, кожа, рот,
  // глаза, брови) ЭТОГО лица читают этот же массив, лаг между слоями из-за
  // разных источников/степеней сглаживания физически невозможен.
  const lms = rig.lmSmoother.update(lmsRaw);
  tracker.updateAnchor(lms, aspect, rig.anchor, rig.userScale);
  // eyes.js пересчитывает позиции в anchor-local через matrixWorld этим же
  // кадром — без принудительного пересчёта тут читал бы матрицу с прошлого
  // кадра (three обновляет её лениво, внутри renderer.render).
  rig.anchor.updateMatrixWorld(true);
  if(rig.showSkin) rig.skin.updateGeometry(lms, aspect);
  if(rig.mouth) rig.mouth.updateGeometry(lms, aspect);

  const bs = rig.blend.update(blendCategories);
  rig.jawOpen = bs.jawOpen || 0;
  // жевание — это не только jawOpen: боковое движение челюсти/губ бьёт
  // в mouthLeft/mouthRight и jawLeft/jawRight.
  rig.mouthEnergy = rig.jawOpen*.5 + (bs.mouthFunnel||0)*.15 + (bs.mouthPucker||0)*.1
    + ((bs.mouthLeft||0)+(bs.mouthRight||0))*.15
    + ((bs.jawLeft||0)+(bs.jawRight||0))*.15;
  if(rig.eyes) rig.eyes.updateGeometry(lms, aspect, rig.anchor, bs.eyeBlinkRight||0, bs.eyeBlinkLeft||0, rig.jawOpen);
  if(rig.brows){
    rig.brows.updateGeometry(lms, aspect, rig.anchor);
    rig.brows.update(bs.browDownLeft||0, bs.browDownRight||0);
  }
}

// Применяет УЖЕ ПОСЧИТАННЫЕ (computeFaceOpacity, tracking.js) faceEverSeen/
// maskOpacity к реальным объектам сцены — видимость слоёв (тумблеры + был
// ли хоть раз найден) и сама прозрачность. Каждый кадр безусловно,
// независимо от того, найдено ли лицо СЕЙЧАС (статус трекинга выражается
// через opacity, не через мгновенное скрытие).
function applyFaceRenderState(rig){
  rig.anchor.visible = rig.faceEverSeen;
  if(rig.skin) rig.skin.object3D.visible = rig.showSkin;
  if(rig.mouth) rig.mouth.object3D.visible = rig.showMouth;
  if(rig.shards) rig.shards.object3D.visible = rig.showShards;
  if(rig.crown) rig.crown.object3D.visible = rig.showCrown;
  if(rig.eyes) rig.eyes.object3D.visible = rig.showEyes;
  if(rig.brows) rig.brows.object3D.visible = rig.showBrows;
  if (rig.faceEverSeen) setLayersOpacity(rig, rig.maskOpacity);
}

// звук — вне блока frozen, та же категория, что реакция на мимику/блинки
// (живой внешний вход), не генеративная анимация. audioState/beatFlash —
// общие на оба лица (один микрофон, см. audioAnalyzer выше), каждый rig
// применяет их к своим же слоям.
function applyAudioAndAnimate(rig, now, beatFlash, dt){
  // faceEverSeen===false — либо ещё ни разу не показывалась (перед первым
  // обнаружением), либо полностью погашена и очищена (см. computeFaceOpacity
  // в tracking.js, часть A п.1) — анкер невидим в обоих случаях, анимировать
  // нечего, зря тратить кадр CPU на риг, которого никто не видит.
  if (!rig.skin || !rig.faceEverSeen) return;
  rig.skin.setAudioReactivity({ mid: audioState.mid, high: audioState.high, beatFlash });
  if (rig.mouth) rig.mouth.setAudioHigh(audioState.high);

  if (!rig.frozen){
    const t = (now - rig.t0)/1000;
    rig.skin.setTime(t);
    if(rig.mouth) rig.mouth.setFrame(t, rig.jawOpen);
    // dt/anchorMatrixWorld — фаза 9 часть C, нужны только уже оторвавшимся
    // (free) осколкам, физика которых интегрируется в мировом пространстве
    // (см. shards.js). Для обычных (прикреплённых) осколков — no-op.
    if(rig.shards) rig.shards.update({ t, mouthEnergy: rig.mouthEnergy * rig.mouthReactionMul,
      audioLow: audioState.low, dt, anchorMatrixWorld: rig.anchor.matrixWorld });
  }
}

// ─── фаза 9, часть C: столкновение масок ───────────────────────────────
let collideEnabled = false;
let collidePrevDistance = null;
let collideLastAt = -Infinity;
const collideP1 = new THREE.Vector3(), collideP2 = new THREE.Vector3(), collideDir = new THREE.Vector3();
const collideContact = new THREE.Vector3(), collideC1Local = new THREE.Vector3(), collideC2Local = new THREE.Vector3();
const collideInv1 = new THREE.Matrix4(), collideInv2 = new THREE.Matrix4();

// Дешёвая проверка: две габаритные СФЕРЫ (не полный меш) вокруг anchor.
// Триггерит detachNear() на восходящем фронте пересечения (было раздельно,
// стало пересечено) со скоростью сближения выше порога — см. константы
// COLLIDE_* вверху файла. Никогда не трогает генерацию/сид (detachNear в
// shards.js использует свой независимый physicsRng).
function checkCollision(now, dt){
  if (!collideEnabled || !rig2.active || dt <= 0){ collidePrevDistance = null; return; }
  if (!rig1.faceEverSeen || !rig2.faceEverSeen || rig1.maskOpacity <= 0 || rig2.maskOpacity <= 0){
    collidePrevDistance = null;
    return;
  }

  collideP1.setFromMatrixPosition(rig1.anchor.matrixWorld);
  collideP2.setFromMatrixPosition(rig2.anchor.matrixWorld);
  const r1 = rig1.anchor.matrixWorld.getMaxScaleOnAxis() * COLLIDE_RADIUS_K;
  const r2 = rig2.anchor.matrixWorld.getMaxScaleOnAxis() * COLLIDE_RADIUS_K;
  const distance = collideP1.distanceTo(collideP2);
  const overlapping = distance < r1 + r2;

  if (collidePrevDistance !== null){
    const closingSpeed = (collidePrevDistance - distance) / dt;
    if (overlapping && closingSpeed > COLLIDE_VELOCITY_THRESHOLD && now - collideLastAt > COLLIDE_COOLDOWN_MS){
      collideLastAt = now;
      const strength = Math.min(1, (closingSpeed - COLLIDE_VELOCITY_THRESHOLD) / COLLIDE_SPEED_NORMALIZATION);
      collideDir.copy(collideP2).sub(collideP1).normalize(); // от rig1 к rig2
      // точка контакта — примерно на границе сфер, между центрами
      // пропорционально их радиусам.
      collideContact.copy(collideP1).lerp(collideP2, r1/(r1+r2));

      collideInv1.copy(rig1.anchor.matrixWorld).invert();
      collideC1Local.copy(collideContact).applyMatrix4(collideInv1);
      collideInv2.copy(rig2.anchor.matrixWorld).invert();
      collideC2Local.copy(collideContact).applyMatrix4(collideInv2);

      rig1.shards?.detachNear({ contactPointLocal: collideC1Local, impulseDirWorld: collideDir.clone().negate(),
        strength, anchorMatrixWorld: rig1.anchor.matrixWorld });
      rig2.shards?.detachNear({ contactPointLocal: collideC2Local, impulseDirWorld: collideDir,
        strength, anchorMatrixWorld: rig2.anchor.matrixWorld });
    }
  }
  collidePrevDistance = distance;
}

/* ────────────────────────── loop ──────────────────────────────── */
let lastTs = -1, frames = 0, fps = 0, fpsT = performance.now();
let lastLoopNow = performance.now(); // для dt (столкновения/физика оторвавшихся осколков, часть C)

function loop(){
  requestAnimationFrame(loop);
  if(fileBusy) return; // рендерер занят видеофайлом
  if(!landmarker || video.readyState < 2) return;

  const now = performance.now();
  const dt = Math.min(0.1, Math.max(0, (now - lastLoopNow) / 1000)); // клампим - вкладка в фоне не должна дать один гигантский скачок физики
  lastLoopNow = now;
  if(video.currentTime !== lastTs){
    lastTs = video.currentTime;
    const res = landmarker.detectForVideo(video, now);
    const rawFaces = res.faceLandmarks || [];
    const rawBlend = res.faceBlendshapes || [];

    // фаза 9: сопоставление лиц по близости центроида (см. assignFaceSlots в
    // tracking.js) — MediaPipe не держит стабильный порядок в массиве.
    // numSlots=1, пока вторая панель выключена: второе обнаруженное лицо
    // (если есть) просто игнорируется целиком. assignFaceSlots (в отличие от
    // прежнего matchFaces напрямую) дополнительно гарантирует: когда сырых
    // лиц меньше двух, единственное всегда достаётся слоту 0 (rig1) — часть
    // A п.3, устраняет залипание rig2 на человеке, оставшемся в кадре одному.
    const rigs = [rig1, rig2];
    const numSlots = rig2.active ? 2 : 1;
    const rawCentroids = rawFaces.map(lms => {
      const v = toWorld(lms[1], aspect, tmpCentroidVec);
      return { x: v.x, y: v.y };
    });
    const prevCentroids = rigs.slice(0, numSlots).map(r => r.prevCentroid);
    const slots = assignFaceSlots(rawCentroids, prevCentroids);

    // updateFaceFoundState вызывается для ОБОИХ ригов на КАЖДОМ кадре видео
    // безусловно — не только для i<numSlots: деактивированный rig2 обязан
    // продолжать получать found=false, чтобы его немедленное затухание
    // (см. tracking.js) реально проигрывалось, а не замирало на середине.
    for (let i=0; i<2; i++){
      const rig = rigs[i];
      const rawIdx = i < numSlots ? slots[i] : -1;
      const found = rawIdx !== -1;
      if (found) rig.prevCentroid = rawCentroids[rawIdx];

      const wasLost = rig.faceLostAt !== null;
      Object.assign(rig, updateFaceFoundState(rig, { found, enabled: rig.active, now, holdMs: FACE_HOLD_MS }));

      if (found) processFaceFrame(rig, rawFaces[rawIdx], rawBlend[rawIdx]?.categories, wasLost);
    }
  }

  // общий анализ звука — раз в кадр, не на лицо (одна дорожка микрофона на
  // обе панели, фаза 7/9).
  audioState = audioAnalyzer.connected
    ? audioAnalyzer.update(audioSensitivity, now)
    : { low:0, mid:0, high:0, level:0, beat:false };
  if (audioState.beat) beatFlashUntil = now + BEAT_FLASH_MS;
  const beatFlash = now < beatFlashUntil ? 1 : 0;
  $('audioMeterFill').style.width = (audioState.level*100).toFixed(1) + '%';

  // opacity — КАЖДЫЙ rAF-тик, не только на кадрах видео (иначе анимация шла
  // бы рывками по частоте камеры ~30 вместо герцовки экрана), для ОБОИХ
  // ригов безусловно — деактивированному rig2 это и доигрывает затухание.
  Object.assign(rig1, computeFaceOpacity(rig1, { enabled: rig1.active, now, holdMs: FACE_HOLD_MS, fadeMs: FACE_FADE_MS }));
  Object.assign(rig2, computeFaceOpacity(rig2, { enabled: rig2.active, now, holdMs: FACE_HOLD_MS, fadeMs: FACE_FADE_MS }));
  applyFaceRenderState(rig1);
  applyFaceRenderState(rig2);
  checkCollision(now, dt); // до update() слоёв - оторвавшиеся этот кадр осколки сразу рисуются free, без лишнего кадра задержки
  applyAudioAndAnimate(rig1, now, beatFlash, dt);
  applyAudioAndAnimate(rig2, now, beatFlash, dt);

  renderer.render(scene, camera);

  if (pendingSave){ pendingSave = false; doSave(); }

  // не во время записи: recorder уже сам гонит композит на rVFC, и
  // snapshotDataUrl() тут перезаписал бы transparentSupported, вычисленный
  // под ИДУЩУЮ запись (см. record.js) — сломал бы фолбэк на зелёный фон.
  if (!recorder.isRecording && now - lastSnapshotRefreshTs > SNAPSHOT_REFRESH_MS){
    lastSnapshotRefreshTs = now;
    refreshLatestSnapshot();
  }

  frames++;
  if(now - fpsT > 500){ fps = Math.round(frames*1000/(now-fpsT)); frames=0; fpsT=now;
    const seedLabel = rig2.active ? `${rig1.currentSeed} + ${rig2.currentSeed}` : rig1.currentSeed;
    statusEl.textContent = `${fps} fps · seed ${seedLabel}`; }
}

/* ────────────────────────── видеофайл ─────────────────────────────
   Обработка — в videofile.js, здесь то, что ей нужно от масок и рендерера.
   Свои сцены, камера и риги: rig1/rig2 только читаются. */
let fileRun = null;    // AbortController текущего прогона
let fileBusy = false;  // рендерер отдан файлу, лайв-цикл стоит
const SHARD_TICKS_PER_S = 60;

// те же веса, что у лайва в processFaceFrame
const mouthEnergyOf = b => b.jawOpen*.5 + b.mouthFunnel*.15 + b.mouthPucker*.1
  + (b.mouthLeft + b.mouthRight)*.15 + (b.jawLeft + b.jawRight)*.15;

function createFileMaskHost({ sameMask }){
  const fileCamera = new THREE.OrthographicCamera(-1,1,1,-1,-10,10);
  const seeds = [rig1.currentSeed];
  if (rig2.active) seeds.push(rig2.currentSeed);
  const center = new THREE.Vector3();
  let W = 0, H = 0, pixels = null;

  // Тумблеры и scale левой панели действуют на все лица, в т.ч. по ходу
  // обработки. Удлинение, ширина и плотность — из FILE_PRESET, не со слайдеров.
  function syncWithPanel(rig){
    for (const k of ['showSkin','showShards','showCrown','showEyes','showBrows','showMouth',
                     'mouthReactionMul','frozen','freezeT']) rig[k] = rig1[k];
    if (rig.userScale !== rig1.userScale){ rig.userScale = rig1.userScale; rig.fitted = false; }
  }

  // Поза и мимика — уже готовые, без сглаживания лайва. neutral — то же лицо без
  // мимики: анкер строится и по подбородку, открытый рот качал бы всю маску.
  // Глубина у neutral настоящая, а не сжатая, как у lms: по ней считается поворот.
  function placeAnchor(rig, neutral){
    tracker.updateAnchor(neutral, aspect, rig.anchor, rig.userScale);
    flattenAnchor(rig.anchor, rig.userScale);
  }
  // Бокс и нос лица из пикселей кадра в мир; X там зеркальный, см. toWorld
  function coverTarget({ cx, cy, size, cover: c }){
    const at = (x, y) => toWorld({ x: (cx+x)/W, y: (cy+y)/H, z: 0 }, aspect, new THREE.Vector3());
    const a = at(c.boxX - c.w/2, c.boxY + c.h/2), b = at(c.boxX + c.w/2, c.boxY - c.h/2);
    return { box: { x0: b.x, x1: a.x, y0: a.y, y1: b.y }, nose: at(c.noseX, c.noseY), center: at(0, 0), size: size/H*2 };
  }
  function pose(rig, lms, neutral, p){
    const { blend: b, yaw } = p;
    placeAnchor(rig, neutral);
    rig.skin.setBackAlongView(skinBackAmount(yaw));
    if (rig.showSkin){
      rig.skin.updateGeometry(lms, aspect);
      coverFace(rig.skin.object3D.geometry, coverTarget(p));
    }
    rig.mouth.updateGeometry(lms, aspect);
    rig.jawOpen = b.jawOpen;
    rig.mouthEnergy = mouthEnergyOf(b);
    rig.eyes.updateGeometry(lms, aspect, rig.anchor, b.eyeBlinkRight, b.eyeBlinkLeft, b.jawOpen);
    rig.brows.updateGeometry(lms, aspect, rig.anchor);
    rig.brows.update(b.browDownLeft, b.browDownRight);
  }

  // Время — только метка кадра. Осколки крутятся на фиксированный угол за
  // вызов update(), а не за секунду (в лайве это ~60 вызовов в секунду),
  // поэтому вызываем столько раз, сколько тиков прошло между кадрами.
  function animate(rig, time){
    const t = rig.frozen ? rig.freezeT : time;
    rig.skin.setTime(t);
    rig.mouth.setFrame(t, rig.jawOpen);
    const tick = Math.round(time * SHARD_TICKS_PER_S);
    const n = rig.lastTick === undefined ? 1 : Math.min(SHARD_TICKS_PER_S, tick - rig.lastTick);
    rig.lastTick = tick;
    if (rig.frozen) return;
    for (let i=0; i<n; i++) rig.shards.update({ t, mouthEnergy: Math.min(FILE_PRESET.mouthEnergyMax, rig.mouthEnergy * rig.mouthReactionMul) });
  }

  return {
    maxRadius: FILE_PRESET.maxRadius,
    begin(w, h){
      fileBusy = true;
      W = w; H = h;
      renderer.setPixelRatio(1);
      renderer.setSize(w, h, false);
      renderer.setScissorTest(true);
      aspect = w/h;
      fileCamera.left = -aspect; fileCamera.right = aspect;
      fileCamera.updateProjectionMatrix();
    },
    // безопасен и без begin() — вызывается после любого исхода
    end(){
      if (!fileBusy) return;
      fileBusy = false;
      renderer.setScissorTest(false);
      renderer.setPixelRatio(Math.min(devicePixelRatio,2));
      resize();
    },
    // у каждой маски своя сцена: рисуем и читаем их по одной
    createRig(n){
      const faceScene = new THREE.Scene();
      addLights(faceScene);
      const rig = createFaceRig('', faceScene);
      rig.skinExtensionOverride = FILE_PRESET.skinExtension;
      rig.skinWidthOverride = FILE_PRESET.skinWidth;
      rig.shardDensityOverride = FILE_PRESET.density;
      initFaceLayers(rig);
      generateFace(rig, sameMask ? seeds[0] : seeds[n]); // дальше seeds — undefined, т.е. случайный
      return rig;
    },
    // Рисует одну маску и возвращает пиксели её области как есть из GL: снизу
    // вверх и зеркально по X. region — в координатах кадра.
    renderFace(rig, { lms, neutral, frontal, pose: p, region, t }){
      const gl = renderer.getContext();
      if (gl.isContextLost()) throw new Error('The graphics context was lost, try again or use a smaller video.');
      syncWithPanel(rig);
      if (!rig.fitted){
        placeAnchor(rig, frontal());
        fitRig(rig, toWorld({ x: p.cx/W, y: p.cy/H, z: 0 }, aspect, center), p.size/H*2);
        rig.fitted = true;
      }
      pose(rig, lms, neutral, p);
      rig.faceEverSeen = true;
      rig.maskOpacity = p.opacity;
      applyFaceRenderState(rig);
      animate(rig, t);

      const x = W - region.x - region.w, y = H - region.y - region.h;
      renderer.setScissor(x, y, region.w, region.h);
      renderer.render(rig.scene, fileCamera);
      const need = region.w*region.h*4;
      if (!pixels || pixels.length < need) pixels = new Uint8Array(need);
      gl.readPixels(x, y, region.w, region.h, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      return pixels;
    },
    disposeRig(rig){
      for (const k of ['shards','eyes','brows','crown']) rig[k].dispose();
      rig.skin.dispose(); rig.mouth.dispose(); // сами убирают себя из сцены
      rig.scene.remove(rig.anchor);
    },
  };
}

let pickedFile = null, fileResultUrl = null;

function setFileMessage(text, isError = false){
  $('fileMsg').textContent = text;
  $('fileMsg').classList.toggle('error', isError);
}
function setFileProgress(p){
  $('fileProgressFill').style.width = (p*100).toFixed(1) + '%';
  $('filePercent').textContent = Math.floor(p*100) + '%';
}
function setFileRunning(on){
  $('filePanel').classList.toggle('running', on);
  $('loadVideo').disabled = $('gateLoadVideo').disabled = on;
  $('sameMask').disabled = on;
}
function clearFileResult(){
  if (fileResultUrl) URL.revokeObjectURL(fileResultUrl);
  fileResultUrl = null;
  $('filePanel').classList.remove('has-result');
}

function openFilePanel(file){
  initMasks();
  clearFileResult();
  pickedFile = file;
  $('fileName').textContent = file.name;
  $('filePanel').classList.remove('off', 'has-preview');
  $('gate').classList.add('done'); // без камеры левая панель иначе закрыта гейтом
  if (!started) statusEl.textContent = 'video file mode, camera off';
  setFileMessage('Set up the masks in the left panel, then press start.');
  setFileProgress(0);
}

function closeFilePanel(){
  if (fileRun) return;
  clearFileResult();
  pickedFile = null;
  $('filePanel').classList.add('off');
  if (!started) $('gate').classList.remove('done');
}

async function runFile(){
  if (fileRun || !pickedFile) return;
  if (recorder.isRecording){ setFileMessage('Stop the recording first.', true); return; }
  const file = pickedFile;
  const run = fileRun = new AbortController();
  clearFileResult();
  setFileRunning(true);
  setFileProgress(0);
  try {
    const { blob, audioDropped, faceCount } = await processVideoFile({
      file, canvas: $('filePreview'), signal: run.signal,
      host: createFileMaskHost({ sameMask: $('sameMask').checked }),
      onStage: text => setFileMessage(text),
      onProgress: p => { $('filePanel').classList.add('has-preview'); setFileProgress(p); },
    });
    setFileProgress(1);
    fileResultUrl = URL.createObjectURL(blob);
    const link = $('fileDownload');
    link.href = fileResultUrl;
    link.download = file.name.replace(/\.[^.]+$/, '') + '-masked.mp4';
    $('filePanel').classList.add('has-result');
    setFileMessage(audioDropped
      ? 'Done, but without sound: this browser cannot carry over the audio codec of this file.'
      : faceCount ? 'Done.' : 'Done, but no faces were found.', audioDropped);
    link.click();
  } catch (err){
    if (err instanceof VideoFileCanceled) setFileMessage('Canceled.');
    else {
      if (!(err instanceof VideoFileError)) console.error(err);
      setFileMessage(err instanceof VideoFileError ? err.message : 'Processing failed: ' + (err?.message || err), true);
    }
  } finally {
    fileRun = null;
    setFileRunning(false);
  }
}

$('loadVideo').onclick = $('gateLoadVideo').onclick = () => $('fileInput').click();
$('fileInput').onchange = e => {
  const file = e.target.files[0];
  e.target.value = ''; // иначе повторный выбор того же файла не даст change
  if (file && !fileRun) openFilePanel(file);
};
$('fileStart').onclick = () => runFile();
$('fileCancel').onclick = () => { fileRun?.abort(); setFileMessage('canceling…'); };
$('fileClose').onclick = () => closeFilePanel();

/* ────────────────────────── ui ────────────────────────────────── */
setupFacePanel('', {
  onReroll: () => rerollFace(rig1),
  onAutoTick: () => rerollFace(rig1),
  onToggleSkin: () => { rig1.showSkin = !rig1.showSkin; return rig1.showSkin; },
  onToggleShards: () => { rig1.showShards = !rig1.showShards; return rig1.showShards; },
  onToggleCrown: () => { rig1.showCrown = !rig1.showCrown; return rig1.showCrown; },
  onToggleEyes: () => { rig1.showEyes = !rig1.showEyes; return rig1.showEyes; },
  onToggleBrows: () => { rig1.showBrows = !rig1.showBrows; return rig1.showBrows; },
  onToggleMouth: () => { rig1.showMouth = !rig1.showMouth; return rig1.showMouth; },
  onToggleFreeze: () => {
    rig1.frozen = !rig1.frozen;
    if (rig1.frozen) rig1.freezeT = (performance.now()-rig1.t0)/1000;
    else rig1.t0 = performance.now() - rig1.freezeT*1000;
    return rig1.frozen;
  },
  onScale: v => rig1.userScale = v,
  onSkinExtension: v => { rig1.skinExtensionOverride = v; if(rig1.skin) rig1.skin.setExtensionOverride(v); },
  onSkinWidth: v => { rig1.skinWidthOverride = v; if(rig1.skin) rig1.skin.setWidthExtensionOverride(v); },
  onDensity: v => { rig1.shardDensityOverride = v; regenerateShardsOnly(rig1); },
  onMouthReaction: v => { rig1.mouthReactionMul = v; },
  onSave: () => { pendingSave = true; },
});

panel2Controls = setupFacePanel('2', {
  onReroll: () => rerollFace(rig2),
  onAutoTick: () => rerollFace(rig2),
  onToggleSkin: () => { rig2.showSkin = !rig2.showSkin; return rig2.showSkin; },
  onToggleShards: () => { rig2.showShards = !rig2.showShards; return rig2.showShards; },
  onToggleCrown: () => { rig2.showCrown = !rig2.showCrown; return rig2.showCrown; },
  onToggleEyes: () => { rig2.showEyes = !rig2.showEyes; return rig2.showEyes; },
  onToggleBrows: () => { rig2.showBrows = !rig2.showBrows; return rig2.showBrows; },
  onToggleMouth: () => { rig2.showMouth = !rig2.showMouth; return rig2.showMouth; },
  onToggleFreeze: () => {
    rig2.frozen = !rig2.frozen;
    if (rig2.frozen) rig2.freezeT = (performance.now()-rig2.t0)/1000;
    else rig2.t0 = performance.now() - rig2.freezeT*1000;
    return rig2.frozen;
  },
  onScale: v => rig2.userScale = v,
  onSkinExtension: v => { rig2.skinExtensionOverride = v; if(rig2.skin) rig2.skin.setExtensionOverride(v); },
  onSkinWidth: v => { rig2.skinWidthOverride = v; if(rig2.skin) rig2.skin.setWidthExtensionOverride(v); },
  onDensity: v => { rig2.shardDensityOverride = v; regenerateShardsOnly(rig2); },
  onMouthReaction: v => { rig2.mouthReactionMul = v; },
  onSave: () => { pendingSave = true; },
});

setupGlobalControls({
  // visibility:hidden вместо display:none — видео остаётся в потоке разметки
  // (тот же размер занимает), не вызывает reflow #wrap/канваса при переключении.
  onChroma: on => { video.style.visibility = on ? 'hidden' : 'visible'; },
  onOpenCollection: () => openCollection(),
  onToggleRecord: () => toggleRecording(),
  onShare: () => doShare(),
  onToggleTwoFaces: on => { toggleTwoFaces(on); updateUrlHash(); },
  onToggleCollide: on => { collideEnabled = on; if (!on) collidePrevDistance = null; },
});

$('galleryModalBackdrop').onclick = () => closeCollection();
$('galleryModalClose').onclick = () => closeCollection();
addEventListener('keydown', e => { if (e.key === 'Escape') closeCollection(); });

/* ────────────────────────── boot ──────────────────────────────── */
function camError(err){
  if(!window.isSecureContext) return 'Insecure context. Open via http://localhost or https - file:// will never get camera access.';
  switch(err.name){
    case 'NotAllowedError': return 'Access denied. Click the camera icon in the address bar → Allow, then click the button again.';
    case 'NotFoundError':   return 'No camera found.';
    case 'NotReadableError':return 'Camera is busy in another app (OBS, Zoom, Telegram?). Close it and try again.';
    case 'OverconstrainedError': return 'This device does not support the requested mode.';
    default: return err.name + ': ' + err.message;
  }
}

let started = false;
async function start(deviceId){
  if(started) return;
  const btn = $('allow');
  btn.disabled = true; btn.textContent = 'connecting…';
  $('gateerr').textContent = '';
  try {
    await initCam(deviceId);
    await listDevices();
    await listMicDevices();
    $('gate').classList.add('done');
    started = true;
    await initMP();
    initMasks();
    statusEl.textContent = 'ok';
    loop();
  } catch(err){
    console.error(err);
    $('gateerr').textContent = camError(err);
    btn.disabled = false; btn.textContent = 'Try again';
  }
}
$('allow').onclick = () => start();

// если разрешение уже выдано (OBS / повторный заход) — стартуем сами
(async () => {
  try {
    const p = await navigator.permissions.query({ name:'camera' });
    if(p.state === 'granted') start();
  } catch(e){ /* Firefox/Safari не умеют — ждём кнопку */ }
})();

// та же история с микрофоном: enumerateDevices() отдаёт настоящие label
// только после того, как в ЭТОЙ сессии страницы уже был активный поток
// нужного kind — persisted-разрешение само по себе не всегда достаточно
// (особенно в Firefox). Если разрешение уже выдано — открываем короткий
// пробный поток только чтобы разблокировать label и сразу его глушим:
// это НЕ тот же кэшированный поток, что ensureMicStream() держит для
// записи/анализатора, чекбокс mic остаётся выключенным, ничего не пишется.
(async () => {
  try {
    const p = await navigator.permissions.query({ name:'microphone' });
    if (p.state === 'granted'){
      const probe = await navigator.mediaDevices.getUserMedia({ audio:true });
      probe.getTracks().forEach(t => t.stop());
      await listMicDevices();
    }
  } catch(e){ /* Firefox/Safari не умеют permissions.query('microphone') — ждём чекбокс */ }
})();
