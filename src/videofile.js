// Обработка видеофайла: маски на все лица, mp4 с исходным звуком.
//
// Офлайн, кадр за кадром: Mediabunny декодирует кадр, ждёт наш process-хук и
// только потом кодирует результат, поэтому кадры не теряются, даже если
// обработка идёт медленнее реального времени.
//
// Модуль ничего не знает про three.js и устройство рига — всё, что касается
// масок, приходит через host (см. createFileMaskHost в main.js). Библиотеки
// импортируются динамически: лайву они не нужны и весят много, а чистые
// функции ниже можно проверять в node.
//
// Лица ищутся в две ступени, потому что FaceLandmarker сам не видит мелкие
// (40-80 px): YuNet находит боксы, FaceLandmarker работает по увеличенному
// кропу каждого. Не сработал на кропе — сажаем канонический меш по пяти точкам
// YuNet, маска есть всегда.

import { YUNET_SIZE, createYunet } from './yunet.js';
import { fitCanonicalFace } from './canonical.js';

const MP_VERSION = '0.10.12'; // та же, что в tracking.js
const MP_BASE = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MP_VERSION}`;
const MODEL_URL =
  'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task';

const ORT_WASM = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/ort-wasm-simd-threaded.wasm'; // та же версия, что в importmap
const YUNET_URL = new URL('../models/face_detection_yunet_2023mar.onnx', import.meta.url).href;

export const FILE_MAX_FACES = 10;
export const FILE_CONFIRM_FRAMES = 3; // столько кадров подряд лицо должно найтись до показа маски
export const FILE_HOLD_MS = 300;
export const FILE_FADE_MS = 150;

// Порог сопоставления в долях размера бокса. Соседние головы ближе друг к
// другу почти не бывают, а сместиться за один кадр настолько лицо не успевает.
const MATCH_DIST_K = 0.8;

const YIELD_EVERY_MS = 60; // как часто отдавать управление странице (cancel, превью, прогресс)

/* ─────────────────────── сглаживание лендмарков ───────────────────
   Интерфейс тот же, что у createLandmarkSmoother в tracking.js, но пороги
   движения — относительно размера лица, а не кадра. Лайвовые константы
   подобраны под одно крупное лицо перед вебкой; у мелкого лица в групповом
   кадре то же движение в долях кадра в разы меньше, и маска заметно отставала
   бы. Значения пересчитаны из лайвовых (0.004/0.05) при размере лица ~0.4. */
const REL_MOTION_LOW = 0.01;
const REL_MOTION_HIGH = 0.125;
const LERP_MIN = 0.06;
const LERP_MAX = 0.92;

// размер лица в нормализованных координатах кадра
function rawFaceSize(lms){
  const d = (a, b) => Math.hypot(lms[a].x - lms[b].x, lms[a].y - lms[b].y);
  return Math.max(d(33, 263), d(10, 152), 1e-4);
}

export function createRelativeLandmarkSmoother(){
  let smoothed = null;
  return {
    reset(){ smoothed = null; },
    update(raw){
      if (!smoothed){
        smoothed = raw.map(p => ({ x:p.x, y:p.y, z:p.z }));
        return smoothed;
      }
      const size = rawFaceSize(raw);
      for (let i=0; i<raw.length; i++){
        const s = smoothed[i], r = raw[i];
        const dx = r.x-s.x, dy = r.y-s.y, dz = r.z-s.z;
        const rel = Math.sqrt(dx*dx + dy*dy + dz*dz) / size;
        const t = Math.min(1, Math.max(0, (rel - REL_MOTION_LOW) / (REL_MOTION_HIGH - REL_MOTION_LOW)));
        const k = LERP_MIN + (LERP_MAX - LERP_MIN) * t*t*(3-2*t);
        s.x += dx*k; s.y += dy*k; s.z += dz*k;
      }
      return smoothed;
    },
  };
}

/* ─────────────────────── трекинг по боксам ────────────────────────
   boxes и tracks — [{cx, cy, size}] в пикселях кадра. Возвращает массив длиной
   boxes: индекс трека или -1. Пары разбираются по глобально минимальной
   дистанции, но не дальше порога: далёкий бокс — другой человек, маска к нему
   не перескакивает. */
export function matchBoxes(boxes, tracks, distK = MATCH_DIST_K){
  const pairs = [];
  tracks.forEach((tr, t) => boxes.forEach((b, i) => {
    const d = Math.hypot(b.cx - tr.cx, b.cy - tr.cy);
    if (d <= distK * Math.max(b.size, tr.size)) pairs.push({ t, i, d });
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

// Маска полностью погасла, риг свободен. faceLostAt проверяем отдельно: у
// только что вернувшегося лица opacity на первом кадре fade-in тоже 0.
const isDormant = rig => rig.faceLostAt !== null && rig.maskOpacity <= 0;

/* Пул ригов на один прогон. Бокс проходит путь: кандидат -> FILE_CONFIRM_FRAMES
   кадров подряд -> риг. Кандидат, пропустивший кадр, забывается, поэтому
   одиночные ложные срабатывания масок не дают.

   Подтверждённое лицо сначала занимает ближайший погасший риг и только потом
   просит новый: вернувшийся в кадр человек получает прежнюю маску, а число
   ригов не растёт с каждой монтажной склейкой.

   locate(det) -> { lms, blend } вызывается только для лиц с ригом: кандидатам
   и лицам сверх лимита лендмарки не нужны. */
export function createFaceCrowd(host, locate){
  const rigs = [];       // { rig, cx, cy, size }
  let candidates = [];   // { cx, cy, size, hits }

  return {
    get size(){ return rigs.length; },

    update(detections, now){
      let boxes = detections.map(det => ({
        det, cx: det.x + det.w/2, cy: det.y + det.h/2, size: Math.max(det.w, det.h) }));
      const boxOf = new Map(); // запись рига -> бокс этого кадра
      const take = (entry, b) => {
        entry.cx = b.cx; entry.cy = b.cy; entry.size = b.size;
        boxOf.set(entry, b);
      };

      // показанные лица выбирают первыми, остаток — кандидатам
      const live = rigs.filter(e => !isDormant(e.rig));
      const toLive = matchBoxes(boxes, live);
      boxes.forEach((b, i) => { if (toLive[i] !== -1) take(live[toLive[i]], b); });
      boxes = boxes.filter((_, i) => toLive[i] === -1);

      const toCand = matchBoxes(boxes, candidates);
      candidates = boxes.map((b, i) => ({ ...b, hits: (candidates[toCand[i]]?.hits || 0) + 1 }));

      // при нехватке мест важнее крупные лица; порядок выдачи — слева направо,
      // он определяет, кто "первое лицо" и берёт сид rig1
      const ready = candidates.filter(c => c.hits >= FILE_CONFIRM_FRAMES)
        .sort((a, b) => b.size - a.size)
        .slice(0, FILE_MAX_FACES - live.length)
        .sort((a, b) => a.cx - b.cx);
      candidates = candidates.filter(c => !ready.includes(c));

      const free = rigs.filter(e => isDormant(e.rig));
      const pairs = ready.flatMap(c => free.map(e => ({ c, e, d: Math.hypot(c.cx - e.cx, c.cy - e.cy) })))
        .sort((a, b) => a.d - b.d);
      const placed = new Set();
      for (const { c, e } of pairs){
        if (placed.has(c) || boxOf.has(e)) continue;
        take(e, c); placed.add(c);
      }
      for (const c of ready){
        if (placed.has(c)) continue;
        const entry = { rig: host.createRig(rigs.length) };
        rigs.push(entry);
        take(entry, c);
      }

      for (const entry of rigs){
        const b = boxOf.get(entry);
        host.updateRig(entry.rig, b ? locate(b.det) : null, now);
      }
    },

    dispose(){
      for (const { rig } of rigs) host.disposeRig(rig);
      rigs.length = 0;
    },
  };
}

/* ─────────────────────── лендмарки по кропу ─────────────────────── */
const CROP_MARGIN = 1.8;              // сторона квадрата в долях бокса
const CROP_SIZES = [256, 512];        // мелкие увеличиваем до 256, крупные уменьшаем до 512
const MAX_NOSE_OFFSET = 0.35;         // в долях бокса, см. isSameFace

export function cropSquare(det){
  const side = Math.max(det.w, det.h) * CROP_MARGIN;
  return { x: det.x + det.w/2 - side/2, y: det.y + det.h/2 - side/2, side };
}

// Лендмарки кропа -> нормализованные координаты кадра. z у MediaPipe в
// масштабе x, то есть в долях ширины картинки, поэтому делится тоже на ширину.
export function cropToFrame(lms, { x, y, side }, frameW, frameH){
  return lms.map(p => ({
    x: (x + p.x*side) / frameW,
    y: (y + p.y*side) / frameH,
    z: p.z*side / frameW,
  }));
}

// В кроп с запасом попадает и соседняя голова, а numFaces: 1 может выбрать её.
// Сверяем нос с носом YuNet, иначе две маски сели бы на одного человека.
export function isSameFace(lms, det, frameW, frameH){
  const [nx, ny] = det.points[2];
  return Math.hypot(lms[1].x*frameW - nx, lms[1].y*frameH - ny) <= MAX_NOSE_OFFSET * Math.max(det.w, det.h);
}

// Имена, которые читает processFaceFrame в main.js. Нули передаём явно:
// сглаживатель без категорий оставил бы последнюю мимику.
const ZERO_BLEND = ['jawOpen', 'jawLeft', 'jawRight', 'mouthFunnel', 'mouthPucker', 'mouthLeft', 'mouthRight',
  'eyeBlinkLeft', 'eyeBlinkRight', 'browDownLeft', 'browDownRight'].map(categoryName => ({ categoryName, score: 0 }));

function createLocator(landmarker, frameCanvas, W, H){
  const [small, large] = CROP_SIZES.map(size => {
    const c = document.createElement('canvas');
    c.width = c.height = size;
    return { size, canvas: c, ctx: c.getContext('2d', { alpha: false, willReadFrequently: true }) };
  });

  // willReadFrequently: кадр тоже на CPU, иначе каждый кроп гнал бы его целиком в GPU
  return det => {
    const crop = cropSquare(det);
    const { size, canvas, ctx } = crop.side <= small.size ? small : large;
    const k = size / crop.side;
    ctx.fillRect(0, 0, size, size); // за краем кадра — чёрное
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(frameCanvas, -crop.x*k, -crop.y*k, W*k, H*k);

    const res = landmarker.detect(canvas);
    if (res.faceLandmarks?.length){
      const lms = cropToFrame(res.faceLandmarks[0], crop, W, H);
      if (isSameFace(lms, det, W, H)) return { lms, blend: res.faceBlendshapes?.[0]?.categories || ZERO_BLEND };
    }
    return { lms: fitCanonicalFace(det.points, W, H), blend: ZERO_BLEND };
  };
}

/* ─────────────────────── ошибки ───────────────────────────────────── */
// message показывается пользователю как есть
export class VideoFileError extends Error {}
export class VideoFileCanceled extends Error {}

function describeDiscard(reason, codec){
  const name = codec || 'unknown';
  switch (reason){
    case 'unknown_source_codec':
    case 'undecodable_source_codec':
      return `This browser cannot decode the video codec of this file (${name}). Try Chrome or Safari, or convert the file to H.264 mp4.`;
    case 'no_encodable_target_codec':
      return 'This browser cannot encode H.264 at this resolution. Try Chrome or Safari, or use a smaller video.';
    default:
      return `This video track cannot be processed (${reason}).`;
  }
}

/* ─────────────────────── обработка ────────────────────────────────── */
async function createFileLandmarker(){
  const { FaceLandmarker, FilesetResolver } = await import(`${MP_BASE}/vision_bundle.mjs`);
  const fileset = await FilesetResolver.forVisionTasks(`${MP_BASE}/wasm`);
  return FaceLandmarker.createFromOptions(fileset, {
    baseOptions: { modelAssetPath: MODEL_URL, delegate: 'GPU' },
    runningMode: 'IMAGE', numFaces: 1, outputFaceBlendshapes: true,
  });
}

async function createFileDetector(){
  const ort = await import('onnxruntime-web');
  // Pages не отдаёт COOP/COEP, без них многопоточный wasm недоступен
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.wasmPaths = { wasm: ORT_WASM };
  const res = await fetch(YUNET_URL);
  if (!res.ok) throw new Error(`could not load the face detector (HTTP ${res.status})`);
  const session = await ort.InferenceSession.create(new Uint8Array(await res.arrayBuffer()), { executionProviders: ['wasm'] });
  return createYunet(ort, session);
}

// MessageChannel, а не setTimeout: таймеры в фоновой вкладке урезаются до
// одного срабатывания в секунду, и обработка там почти встала бы.
function yieldToPage(){
  return new Promise(resolve => {
    const ch = new MessageChannel();
    ch.port1.onmessage = () => { ch.port1.close(); resolve(); };
    ch.port2.postMessage(0);
  });
}

// H.264 (4:2:0) требует чётных сторон
const toEven = v => Math.max(2, Math.ceil(v / 2) * 2);

// canvas   — 2D-канвас композита, он же превью: стоит в DOM, показывает
//            ровно тот кадр, который уходит в кодер.
// glCanvas — канвас рендерера.
// signal   — AbortSignal кнопки cancel.
// Возвращает { blob, audioDropped }.
export async function processVideoFile({ file, canvas, glCanvas, host, signal, onStage, onProgress }){
  if (typeof VideoEncoder === 'undefined' || typeof VideoDecoder === 'undefined'){
    throw new VideoFileError('This browser does not support WebCodecs, which video processing needs. Use a recent Chrome, Edge or Safari.');
  }
  const checkCanceled = () => { if (signal.aborted) throw new VideoFileCanceled(); };

  let input = null, landmarker = null, detector = null, conversion = null, crowd = null;
  let finished = false; // хук может ещё висеть на yield, когда execute() уже упал
  const onAbort = () => { conversion?.cancel().catch(() => {}); };
  signal.addEventListener('abort', onAbort);

  try {
    onStage?.('reading file…');
    const MB = await import('mediabunny');
    checkCanceled();

    input = new MB.Input({ source: new MB.BlobSource(file), formats: MB.ALL_FORMATS });
    if (!await input.canRead()) throw new VideoFileError('This file is not a video format the browser can read.');
    const track = await input.getPrimaryVideoTrack();
    if (!track) throw new VideoFileError('There is no video track in this file.');

    // display-размеры уже учитывают rotation и пропорции пикселя
    const W = toEven(await track.getDisplayWidth());
    const H = toEven(await track.getDisplayHeight());
    checkCanceled();

    onStage?.('loading models…');
    detector = await createFileDetector();
    checkCanceled();
    landmarker = await createFileLandmarker();
    checkCanceled();

    canvas.width = W; canvas.height = H;
    const ctx = canvas.getContext('2d', { alpha: false });
    host.begin(W, H);

    // Чистый кадр живёт отдельно от композита: поиск лиц отдаёт управление
    // странице, и превью мигало бы кадрами без масок.
    const frame = document.createElement('canvas');
    frame.width = W; frame.height = H;
    const frameCtx = frame.getContext('2d', { alpha: false, willReadFrequently: true });

    // уменьшенный кадр для крупных лиц, не помещающихся в тайл
    const smallK = YUNET_SIZE / Math.max(W, H);
    const small = document.createElement('canvas');
    small.width = Math.max(1, Math.round(W*smallK)); small.height = Math.max(1, Math.round(H*smallK));
    const smallCtx = small.getContext('2d', { alpha: false, willReadFrequently: true });
    smallCtx.imageSmoothingQuality = 'high';
    const pixels = (c, w, h) => ({ rgba: c.getImageData(0, 0, w, h).data, w, h });

    crowd = createFaceCrowd(host, createLocator(landmarker, frame, W, H));

    let lastYield = performance.now();
    const keepGoing = async () => {
      if (performance.now() - lastYield > YIELD_EVERY_MS){
        await yieldToPage();
        lastYield = performance.now();
      }
      return !signal.aborted && !finished;
    };
    const processFrame = async sample => {
      sample.draw(frameCtx, 0, 0, W, H); // сам учитывает rotation
      let smallPixels = null;
      if (smallK < 1){
        smallCtx.drawImage(frame, 0, 0, small.width, small.height);
        smallPixels = pixels(smallCtx, small.width, small.height);
      }
      const faces = await detector.detect(pixels(frameCtx, W, H), smallPixels, keepGoing);
      if (signal.aborted || finished) return null;

      crowd.update(faces, sample.timestamp * 1000);
      host.render();

      ctx.drawImage(frame, 0, 0);

      // Маски отрисованы как в лайве, то есть зеркально (см. toWorld).
      // Кадр не отражён, поэтому отражаем обратно только слой масок.
      ctx.save();
      ctx.setTransform(-1, 0, 0, 1, W, 0);
      ctx.drawImage(glCanvas, 0, 0, W, H);
      ctx.restore();
      return canvas;
    };

    const output = new MB.Output({ format: new MB.Mp4OutputFormat(), target: new MB.BufferTarget() });
    conversion = await MB.Conversion.init({
      input, output,
      tracks: 'primary',
      showWarnings: false,
      // frameRate не задаём: метки кадров остаются исходными, в том числе у
      // видео с переменной частотой (телефоны).
      video: {
        codec: 'avc', quality: new MB.Quality('high'), forceTranscode: true,
        allowTransformationMetadata: false,
        process: processFrame, processedWidth: W, processedHeight: H,
      },
      // audio не трогаем: пакеты копируются как есть, перекодируются, только
      // если кодек не помещается в mp4.
    });
    checkCanceled();

    const dropped = conversion.discardedTracks;
    const droppedVideo = dropped.find(d => d.track.isVideoTrack());
    if (droppedVideo){
      throw new VideoFileError(describeDiscard(droppedVideo.reason, await droppedVideo.track.getCodec()));
    }
    if (!conversion.isValid) throw new VideoFileError('This file cannot be converted to mp4.');

    onStage?.('processing…');
    conversion.onProgress = p => onProgress?.(p);
    await conversion.execute();
    checkCanceled();

    return {
      blob: new Blob([output.target.buffer], { type: 'video/mp4' }),
      audioDropped: dropped.some(d => d.track.isAudioTrack()),
    };
  } catch (err){
    if (signal.aborted) throw new VideoFileCanceled();
    throw err;
  } finally {
    finished = true;
    signal.removeEventListener('abort', onAbort);
    crowd?.dispose();
    landmarker?.close();
    input?.dispose();
    host.end();
    await detector?.dispose().catch(() => {});
  }
}
