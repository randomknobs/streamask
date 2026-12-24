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
// Два прохода. Первый находит на всех кадрах лица (YuNet), их мимику и позу
// крупных лиц (FaceLandmarker на увеличенном кропе), узнаёт людей (SFace) и строит гладкие треки,
// второй рисует маски по готовым трекам и кодирует. Поэтому сглаживание видит и
// будущее, и прошлое и маска не отстаёт.

import { YUNET_SIZE, FRAME_PAD, TILE_PAD, SCORE_NEW, createYunet } from './yunet.js';
import { placeCanonicalFace, meshPose } from './canonical.js';
import { estimateShift, toGray } from './motion.js';
import { createSface } from './sface.js';
import { createEmbedSchedule } from './people.js';
import { BLEND_KEYS, CUT_MIN, buildTracks, sampleTrack, frameSignature, signatureDiff } from './facetracks.js';
import { maskRegion, faceRegion, meanLuma, finishLayer, createGain } from './masklayer.js';

const MP_BASE = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.12'; // та же версия и модель, что в tracking.js
const MP_MODEL = 'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task';
const ORT_WASM = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/ort-wasm-simd-threaded.wasm'; // та же версия, что в importmap
const YUNET_URL = new URL('../models/face_detection_yunet_2023mar.onnx', import.meta.url).href;
const SFACE_URL = new URL('../models/face_recognition_sface_2021dec_int8.onnx', import.meta.url).href;

const FIND_SHARE = 0.85; // доля первого прохода в общем прогрессе: поиск лиц дольше рендера
const THUMB_SIZE = 320;               // копия кадра для склеек и движения камеры
const CROP_MARGIN = 1.8;              // кроп для мимики, доли бокса
const CROP_SIZES = [256, 512];        // мелкие увеличиваем до 256, крупные уменьшаем до 512
const MAX_NOSE_OFFSET = 0.35;         // доли бокса, см. createFaceReader
const MIN_OTHER_DIST = 0.3;           // ближе этого к центру лица — не сосед, а вторая детекция его же
const MESH_MIN_SIZE = 150;            // px: на лицах мельче позе FaceLandmarker верить нельзя
const MESH_MAX_ERROR = 0.05;          // меш не похож на лицо в такой позе, доли размера
const MESH_MAX_OUTSIDE = 0.3;         // доля точек за краем кадра: там модель их додумывает
const MAX_FACES = 12;                 // на кадр, для мимики и узнавания: самые крупные: масок всё равно не больше 10
const MASK_KEEP_S = 0.5;
const YIELD_EVERY_MS = 60; // как часто отдавать управление странице (cancel, превью, прогресс)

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
// Детектор лиц (YuNet) и вектора для узнавания (SFace)
async function createFaceModels(){
  const ort = await import('onnxruntime-web');
  // Pages не отдаёт COOP/COEP, без них многопоточный wasm недоступен
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.wasmPaths = { wasm: ORT_WASM };
  const load = async (url, name) => {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`could not load the ${name} (HTTP ${res.status})`);
    // logSeverityLevel: у SFace сотни безобидных предупреждений о формате графа
    return ort.InferenceSession.create(new Uint8Array(await res.arrayBuffer()), { executionProviders: ['wasm'], logSeverityLevel: 3 });
  };
  const detector = createYunet(ort, await load(YUNET_URL, 'face detector'));
  try {
    return { detector, sface: createSface(ort, await load(SFACE_URL, 'face recognition model')) };
  } catch (err){
    await detector.dispose().catch(() => {});
    throw err;
  }
}

async function createFileLandmarker(){
  const { FaceLandmarker, FilesetResolver } = await import(`${MP_BASE}/vision_bundle.mjs`);
  const fileset = await FilesetResolver.forVisionTasks(`${MP_BASE}/wasm`);
  return FaceLandmarker.createFromOptions(fileset, {
    baseOptions: { modelAssetPath: MP_MODEL, delegate: 'GPU' },
    runningMode: 'IMAGE', numFaces: 1, outputFaceBlendshapes: true,
  });
}

// Поза крупного лица по мешу или null, если меш ей не соответствует
function readMesh(landmarks, toFrame, det, frame){
  const box = Math.max(det.w, det.h);
  if (box <= MESH_MIN_SIZE) return null;
  const points = landmarks.map(toFrame);
  const outside = points.filter(([x, y]) => x < 0 || y < 0 || x > frame.w || y > frame.h).length;
  if (outside > MESH_MAX_OUTSIDE*points.length) return null;
  const mesh = meshPose(points);
  return mesh.error < MESH_MAX_ERROR && mesh.size > box*0.6 && mesh.size < box*1.6 ? mesh : null;
}

// Закрасить на кропе соседние лица, чтобы FaceLandmarker не взял чужое. Если
// боксы пересекаются, закрашиваем только сторону соседа: граница делит отрезок
// между центрами пропорционально размерам. at — координаты кадра -> кроп.
function hideOthers(ctx, det, others, at){
  const c = f => [f.x + f.w/2, f.y + f.h/2], size = f => Math.max(f.w, f.h), [cx, cy] = c(det);
  for (const o of others){
    const [ox, oy] = c(o), dx = ox - cx, dy = oy - cy, d = Math.hypot(dx, dy);
    if (o.score < SCORE_NEW || d < MIN_OTHER_DIST*size(det)) continue; // ложная детекция на самом лице
    ctx.save();
    if (o.x < det.x + det.w && o.x + o.w > det.x && o.y < det.y + det.h && o.y + o.h > det.y){
      const k = size(det)/(size(det) + size(o)), mx = cx + dx*k, my = cy + dy*k, r = 4*size(o)/d;
      ctx.beginPath(); // полуплоскость соседа, большим прямоугольником
      [[-dy, dx], [dy, -dx], [dy + dx, -dx + dy], [-dy + dx, dx + dy]].forEach(([x, y], i) => {
        const p = at(mx + x*r, my + y*r);
        if (i) ctx.lineTo(...p); else ctx.moveTo(...p);
      });
      ctx.clip();
    }
    const [x0, y0] = at(o.x, o.y), [x1, y1] = at(o.x + o.w, o.y + o.h);
    ctx.fillRect(x0, y0, x1 - x0, y1 - y0);
    ctx.restore();
  }
}

// Мимика и поза лица по боксу YuNet: { blend, mesh }. blend — { jawOpen, ... } или
// null, если FaceLandmarker не сработал, mesh — см. readMesh.
function createFaceReader(landmarker, frame){
  const crops = CROP_SIZES.map(size => createCpuCanvas(size, size));
  return (det, faces) => {
    const others = faces.filter(f => f !== det);
    const box = Math.max(det.w, det.h), side = box*CROP_MARGIN;
    const x = det.x + det.w/2 - side/2, y = det.y + det.h/2 - side/2;
    const crop = side <= CROP_SIZES[0] ? crops[0] : crops[1], k = crop.w/side;
    crop.ctx.fillRect(0, 0, crop.w, crop.h); // за краем кадра — чёрное
    crop.ctx.drawImage(frame.canvas, -x*k, -y*k, frame.w*k, frame.h*k);
    hideOthers(crop.ctx, det, others, (X, Y) => [(X-x)*k, (Y-y)*k]);
    const res = landmarker.detect(crop.canvas);
    const landmarks = res.faceLandmarks?.[0], scores = res.faceBlendshapes?.[0]?.categories;
    if (!landmarks || !scores) return { blend: null, mesh: null };
    const toFrame = p => [x + p.x*side, y + p.y*side];
    // и всё же проверяем по носу, что это не соседняя голова
    const nose = toFrame(landmarks[1]), away = f => Math.hypot(nose[0] - f.points[2][0], nose[1] - f.points[2][1]);
    if (away(det) > MAX_NOSE_OFFSET*box || others.some(o => away(o) <= away(det))) return { blend: null, mesh: null };
    const blend = Object.fromEntries(BLEND_KEYS.map(key => [key, 0]));
    for (const { categoryName, score } of scores) if (categoryName in blend) blend[categoryName] = score;
    return { blend, mesh: readMesh(landmarks, toFrame, det, frame) };
  };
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

// Кадр с полями под вход детектора, см. createYunet().detect
function createPadded(W, H, padX, padY, scale){
  const pad = [Math.round(padX*scale), Math.round(padY*scale)];
  const w = Math.max(1, Math.round(W*scale)), h = Math.max(1, Math.round(H*scale));
  const c = createCpuCanvas(w + 2*pad[0], h + 2*pad[1]); // поля остаются чёрными
  return source => {
    c.ctx.drawImage(source, pad[0], pad[1], w, h);
    return { ...c.pixels(), pad, scale: 1/scale };
  };
}

// Фон без людей: лицо с запасом по бокам и всё, что под ним.
function behindPeople(faces, W, H){
  const boxes = faces.filter(f => f.score >= SCORE_NEW).map(f => {
    const s = Math.max(f.w, f.h);
    return { x0: (f.x - s*0.75)/W, x1: (f.x + f.w + s*0.75)/W, y0: (f.y - s*0.3)/H };
  });
  return (x, y) => boxes.some(b => x > b.x0 && x < b.x1 && y > b.y0);
}

// Первый проход: лица, мимика, движение фона и отличие от предыдущего кадра.
async function findFaces({ sink, detector, sface, landmarker, W, H, start, duration, preview, keepGoing, onProgress }){
  const frame = createCpuCanvas(W, H);
  const padFull = createPadded(W, H, TILE_PAD, TILE_PAD, 1);
  // уменьшенный кадр — для крупных лиц, не помещающихся в тайл
  const k = Math.min(1, YUNET_SIZE / (Math.max(W, H)*(1 + 2*FRAME_PAD) + 2));
  const padSmall = Math.max(W, H) + 2*TILE_PAD > YUNET_SIZE ? createPadded(W, H, W*FRAME_PAD, H*FRAME_PAD, k) : null;
  const tk = Math.min(1, THUMB_SIZE / Math.max(W, H));
  const thumb = createCpuCanvas(Math.max(1, Math.round(W*tk)), Math.max(1, Math.round(H*tk)));
  const readFace = createFaceReader(landmarker, frame), toEmbed = createEmbedSchedule(SCORE_NEW);

  const frames = [];
  let prev = null;
  for await (const { canvas, timestamp, duration: d } of sink.canvases(start)){
    if (!await keepGoing()) break;
    frame.ctx.drawImage(canvas, 0, 0, W, H);
    preview.drawImage(frame.canvas, 0, 0);
    thumb.ctx.drawImage(frame.canvas, 0, 0, thumb.w, thumb.h);
    const thumbPixels = thumb.pixels();
    const next = { signature: frameSignature(thumbPixels), gray: toGray(thumbPixels) };

    const diff = prev ? signatureDiff(prev.signature, next.signature) : 0;

    const full = padFull(frame.canvas);
    next.faces = await detector.detect(full, padSmall?.(frame.canvas) ?? null, keepGoing);
    const bySize = [...next.faces].sort((a, b) => Math.max(b.w, b.h) - Math.max(a.w, a.h));
    for (const det of bySize.slice(0, MAX_FACES)){
      if (!await keepGoing()) break;
      Object.assign(det, readFace(det, next.faces));
    }
    for (const det of toEmbed(bySize, timestamp, diff > CUT_MIN).slice(0, MAX_FACES)){
      if (!await keepGoing()) break;
      det.embedding = await sface.embed(full, det.points);
    }

    const shift = prev ? estimateShift(prev.gray, next.gray, behindPeople(prev.faces, W, H)) : { x: 0, y: 0 };
    // первый кадр мог начаться до start: Conversion подрезает его так же
    frames.push({
      t: Math.max(start, timestamp), duration: d, faces: next.faces, diff,
      shift: { x: shift.x*W/thumb.w, y: shift.y*H/thumb.h },
    });
    prev = next;
    onProgress(Math.min(1, (timestamp - start) / Math.max(1e-3, duration)));
  }
  return frames;
}

function createCpuCanvas(w, h){
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext('2d', { alpha: false, willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high';
  return { canvas, ctx, w, h, pixels: () => ({ rgba: ctx.getImageData(0, 0, w, h).data, w, h }) };
}

// Второй проход: рисует маски всех треков поверх кадра.
function createPainter({ host, tracks, W, H }){
  const frame = createCpuCanvas(W, H);
  const layer = document.createElement('canvas');
  layer.width = W; layer.height = H;
  const layerCtx = layer.getContext('2d');
  const masks = []; // по номеру человека: { rig, gain, track }
  const lastTime = []; // когда он виден в последний раз: потом его маску можно освободить
  for (const tr of tracks) lastTime[tr.rig] = Math.max(lastTime[tr.rig] ?? -Infinity, tr.times.at(-1));

  return {
    paint(sample, ctx, t){
      sample.draw(frame.ctx, 0, 0, W, H); // сам учитывает rotation
      ctx.drawImage(frame.canvas, 0, 0);
      masks.forEach((m, n) => {
        if (!m || lastTime[n] > t - MASK_KEEP_S) return;
        host.disposeRig(m.rig);
        masks[n] = null;
      });

      const faces = tracks.map(track => ({ track, pose: sampleTrack(track, t) }))
        .filter(f => f.pose && f.pose.opacity > 0)
        .sort((a, b) => a.pose.size - b.pose.size); // крупные ближе к камере, рисуем последними
      for (const { track, pose } of faces){
        const region = maskRegion(pose, host.maxRadius, W, H), face = faceRegion(pose, W, H);
        if (!region) continue;
        const mask = masks[track.rig] ??= { rig: host.createRig(track.rig), gain: createGain(), track: null };
        if (mask.track !== track){ mask.track = track; mask.gain.reset(); }

        const pixels = host.renderFace(mask.rig, {
          lms: placeCanonicalFace(pose, W, H, { blend: pose.blend }),
          neutral: placeCanonicalFace(pose, W, H, { depth: 1 }),
          frontal: () => placeCanonicalFace({ ...pose, yaw: 0, pitch: 0 }, W, H, { depth: 1 }),
          pose, region, t,
        });
        const faceLuma = face && meanLuma(frame.ctx.getImageData(face.x, face.y, face.w, face.h).data);
        const image = new ImageData(region.w, region.h);
        finishLayer(pixels, region, pose, maskLuma => mask.gain.update(faceLuma, maskLuma, t), image.data);
        layerCtx.putImageData(image, 0, 0);
        ctx.drawImage(layer, 0, 0, region.w, region.h, region.x, region.y, region.w, region.h);
      }
    },
    dispose(){
      for (const m of masks) if (m) host.disposeRig(m.rig);
      masks.length = 0;
    },
  };
}

// canvas — 2D-канвас композита, он же превью: стоит в DOM.
// signal — AbortSignal кнопки cancel.
// Возвращает { blob, audioDropped, faceCount }.
export async function processVideoFile({ file, canvas, host, signal, onStage, onProgress }){
  if (typeof VideoEncoder === 'undefined' || typeof VideoDecoder === 'undefined'){
    throw new VideoFileError('This browser does not support WebCodecs, which video processing needs. Use a recent Chrome, Edge or Safari.');
  }
  const checkCanceled = () => { if (signal.aborted) throw new VideoFileCanceled(); };

  let input = null, detector = null, sface = null, landmarker = null, conversion = null, painter = null;
  let finished = false; // хук может ещё висеть на yield, когда execute() уже упал
  const onAbort = () => { conversion?.cancel().catch(() => {}); };
  signal.addEventListener('abort', onAbort);

  let lastYield = performance.now();
  const keepGoing = async () => {
    if (performance.now() - lastYield > YIELD_EVERY_MS){
      await yieldToPage();
      lastYield = performance.now();
    }
    return !signal.aborted && !finished;
  };

  try {
    onStage?.('reading file…');
    const MB = await import('mediabunny');
    checkCanceled();

    input = new MB.Input({ source: new MB.BlobSource(file), formats: MB.ALL_FORMATS });
    if (!await input.canRead()) throw new VideoFileError('This file is not a video format the browser can read.');
    const track = await input.getPrimaryVideoTrack();
    if (!track) throw new VideoFileError('There is no video track in this file.');
    const audio = await input.getPrimaryAudioTrack();

    // display-размеры уже учитывают rotation и пропорции пикселя
    const W = toEven(await track.getDisplayWidth());
    const H = toEven(await track.getDisplayHeight());
    // Начало выходного файла задаём явно (по умолчанию было бы оно же): по
    // нему метки второго прохода переводятся во время исходника, где живут треки.
    const firsts = await Promise.all([track, audio].filter(Boolean).map(tr => tr.getFirstTimestamp()));
    const start = Math.max(0, Math.min(...firsts));
    checkCanceled();

    canvas.width = W; canvas.height = H;
    const ctx = canvas.getContext('2d', { alpha: false });

    const processFrame = async sample => {
      if (!await keepGoing()) return null;
      painter.paint(sample, ctx, sample.timestamp + start);
      return canvas;
    };
    // Готовим кодирование до поиска лиц: неподдерживаемый файл должен
    // отказать сразу, а не после нескольких минут первого прохода.
    const output = new MB.Output({ format: new MB.Mp4OutputFormat(), target: new MB.BufferTarget() });
    conversion = await MB.Conversion.init({
      input, output,
      tracks: 'primary',
      trim: { start },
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

    onStage?.('loading face models…');
    ({ detector, sface } = await createFaceModels());
    landmarker = await createFileLandmarker();
    checkCanceled();

    onStage?.('step 1 of 2: finding faces…');
    const sink = new MB.CanvasSink(track, { width: W, height: H, fit: 'fill', poolSize: 2 });
    const frames = await findFaces({
      sink, detector, sface, landmarker, W, H, start, preview: ctx, keepGoing,
      duration: await track.computeDuration() - start,
      onProgress: p => onProgress?.(p*FIND_SHARE),
    });
    checkCanceled();
    const tracks = buildTracks(frames, { W, H, maxRadius: host.maxRadius });

    onStage?.('step 2 of 2: drawing masks…');
    host.begin(W, H);
    painter = createPainter({ host, tracks, W, H });
    conversion.onProgress = p => onProgress?.(FIND_SHARE + p*(1 - FIND_SHARE));
    await conversion.execute();
    checkCanceled();

    return {
      blob: new Blob([output.target.buffer], { type: 'video/mp4' }),
      audioDropped: dropped.some(d => d.track.isAudioTrack()),
      faceCount: new Set(tracks.map(tr => tr.rig)).size,
    };
  } catch (err){
    if (signal.aborted) throw new VideoFileCanceled();
    throw err;
  } finally {
    finished = true;
    signal.removeEventListener('abort', onAbort);
    painter?.dispose();
    input?.dispose();
    host.end();
    landmarker?.close();
    await detector?.dispose().catch(() => {});
    await sface?.dispose().catch(() => {});
  }
}
