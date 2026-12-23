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
// Два прохода. Первый находит лица (YuNet) на всех кадрах и строит по ним
// гладкие треки, второй рисует маски по готовым трекам и кодирует. Поэтому
// сглаживание видит и будущее, и прошлое и маска не отстаёт.

import { YUNET_SIZE, createYunet } from './yunet.js';
import { placeCanonicalFace } from './canonical.js';
import { buildTracks, sampleTrack, frameSignature, signatureDiff } from './facetracks.js';
import { maskRegion, faceRegion, meanLuma, finishLayer, createGain } from './masklayer.js';

const ORT_WASM = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/ort-wasm-simd-threaded.wasm'; // та же версия, что в importmap
const YUNET_URL = new URL('../models/face_detection_yunet_2023mar.onnx', import.meta.url).href;

const FIND_SHARE = 0.75; // доля первого прохода в общем прогрессе: поиск лиц дольше рендера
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

// Первый проход: боксы лиц и отличие от предыдущего кадра для каждого кадра.
async function findFaces({ sink, detector, W, H, start, duration, preview, keepGoing, onProgress }){
  const full = createCpuCanvas(W, H);
  // уменьшенный кадр — для крупных лиц, не помещающихся в тайл
  const k = Math.min(1, YUNET_SIZE / Math.max(W, H));
  const small = createCpuCanvas(Math.max(1, Math.round(W*k)), Math.max(1, Math.round(H*k)));

  const frames = [];
  let signature = null;
  for await (const { canvas, timestamp, duration: d } of sink.canvases(start)){
    if (!await keepGoing()) break;
    full.ctx.drawImage(canvas, 0, 0, W, H);
    preview.drawImage(full.canvas, 0, 0);
    small.ctx.drawImage(full.canvas, 0, 0, small.w, small.h);
    const smallPixels = small.pixels();

    const next = frameSignature(smallPixels);
    const diff = signature ? signatureDiff(signature, next) : 0;
    signature = next;
    const faces = await detector.detect(full.pixels(), k < 1 ? smallPixels : null, keepGoing);
    // первый кадр мог начаться до start: Conversion подрезает его так же
    frames.push({ t: Math.max(start, timestamp), duration: d, faces, diff });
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
  const masks = []; // по номеру маски: { rig, gain, track }

  return {
    paint(sample, ctx, t){
      sample.draw(frame.ctx, 0, 0, W, H); // сам учитывает rotation
      ctx.drawImage(frame.canvas, 0, 0);

      const faces = tracks.map(track => ({ track, pose: sampleTrack(track, t) }))
        .filter(f => f.pose && f.pose.opacity > 0)
        .sort((a, b) => a.pose.size - b.pose.size); // крупные ближе к камере, рисуем последними
      for (const { track, pose } of faces){
        const region = maskRegion(pose, host.maxRadius, W, H), face = faceRegion(pose, W, H);
        if (!region || !face) continue;
        const mask = masks[track.rig] ??= { rig: host.createRig(track.rig), gain: createGain(), track: null };
        if (mask.track !== track){ mask.track = track; mask.gain.reset(); }

        const pixels = host.renderFace(mask.rig, { lms: placeCanonicalFace(pose, W, H), pose, region, t });
        const faceLuma = meanLuma(frame.ctx.getImageData(face.x, face.y, face.w, face.h).data);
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

  let input = null, detector = null, conversion = null, painter = null;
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

    onStage?.('loading face detector…');
    detector = await createFileDetector();
    checkCanceled();

    onStage?.('step 1 of 2: finding faces…');
    const sink = new MB.CanvasSink(track, { width: W, height: H, fit: 'fill', poolSize: 2 });
    const frames = await findFaces({
      sink, detector, W, H, start, preview: ctx, keepGoing,
      duration: await track.computeDuration() - start,
      onProgress: p => onProgress?.(p*FIND_SHARE),
    });
    checkCanceled();
    const tracks = buildTracks(frames);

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
    await detector?.dispose().catch(() => {});
  }
}
