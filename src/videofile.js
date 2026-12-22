// Обработка видеофайла: маски на все лица, mp4 с исходным звуком.
//
// Офлайн, кадр за кадром: Mediabunny декодирует кадр, ждёт наш process-хук и
// только потом кодирует результат, поэтому кадры не теряются, даже если
// обработка идёт медленнее реального времени.
//
// Модуль ничего не знает про three.js и устройство рига — всё, что касается
// масок, приходит через host (см. createFileMaskHost в main.js). Статических
// импортов нет намеренно: mediabunny весит ~770 КБ и лайву не нужен, а чистые
// функции ниже можно проверять в node.

const MP_VERSION = '0.10.12'; // та же, что в tracking.js
const MP_BASE = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MP_VERSION}`;
const MODEL_URL =
  'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task';

export const FILE_MAX_FACES = 6;
export const FILE_HOLD_MS = 300;
export const FILE_FADE_MS = 150;

// Порог сопоставления в долях размера лица (лоб-подбородок). Соседние головы
// ближе ~0.75 этого размера друг к другу почти не бывают, а сместиться за один
// кадр настолько лицо не успевает.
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

/* ─────────────────────── сопоставление лиц ────────────────────────
   faces  — лица этого кадра [{x, y, size}] в мировых координатах.
   tracks — [{x, y, size, dormant}]: где каждый риг видел своё лицо последний
            раз. dormant — маска уже полностью погасла.
   Возвращает массив длиной faces: индекс трека или -1 (нужен новый риг).

   1) Живые треки разбирают лица по глобально минимальной дистанции, но не
      дальше порога: далёкое лицо — это другой человек, маска к нему не
      перескакивает.
   2) Оставшиеся лица будят погасшие риги, ближайшие первыми и уже без порога:
      вышедший и вернувшийся в кадр человек получает прежнюю маску, а число
      ригов не растёт с каждой монтажной склейкой. */
export function matchFacesToTracks(faces, tracks, distK = MATCH_DIST_K){
  const result = new Array(faces.length).fill(-1);
  const usedTracks = new Set();

  const assign = (wantDormant, limited) => {
    const pairs = [];
    tracks.forEach((tr, t) => {
      if (!!tr.dormant !== wantDormant || usedTracks.has(t)) return;
      faces.forEach((f, i) => {
        if (result[i] !== -1) return;
        const d = Math.hypot(f.x - tr.x, f.y - tr.y);
        if (limited && d > distK * Math.max(f.size, tr.size)) return;
        pairs.push({ t, i, d });
      });
    });
    pairs.sort((a, b) => a.d - b.d || a.t - b.t || a.i - b.i);
    for (const p of pairs){
      if (result[p.i] !== -1 || usedTracks.has(p.t)) continue;
      result[p.i] = p.t;
      usedTracks.add(p.t);
    }
  };
  assign(false, true);
  assign(true, false);
  return result;
}

/* ─────────────────────── пул ригов ────────────────────────────────
   Создаётся на один прогон. host.createRig(n) вызывается лениво, когда лицу
   не хватило рига; n — порядковый номер, по нему host выбирает сид. */
// faceLostAt проверяем отдельно: у только что вернувшегося лица opacity на
// первом кадре fade-in тоже 0, но риг уже снова ведёт человека.
const isDormant = rig => rig.faceLostAt !== null && rig.maskOpacity <= 0;

export function createFaceCrowd(host){
  const rigs = [];

  return {
    get size(){ return rigs.length; },

    update(rawFaces, rawBlend, now){
      const faces = rawFaces.map((lms, i) => ({ ...host.measureFace(lms), lms, blend: rawBlend[i]?.categories }));
      // Мир зеркален по X, поэтому убывание world x — слева направо в самом
      // ролике. Определяет, кто "первое лицо" и берёт сид rig1.
      faces.sort((a, b) => b.x - a.x);

      const match = matchFacesToTracks(faces, rigs.map(r => ({ ...r.track, dormant: isDormant(r.rig) })));
      const faceOf = new Map();
      faces.forEach((f, i) => {
        let entry = rigs[match[i]];
        if (!entry){
          entry = { rig: host.createRig(rigs.length), track: null };
          rigs.push(entry);
        }
        entry.track = { x: f.x, y: f.y, size: f.size };
        faceOf.set(entry, f);
      });

      for (const entry of rigs) host.updateRig(entry.rig, faceOf.get(entry) || null, now);
    },

    dispose(){
      for (const { rig } of rigs) host.disposeRig(rig);
      rigs.length = 0;
    },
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
    runningMode: 'VIDEO', numFaces: FILE_MAX_FACES, outputFaceBlendshapes: true,
  });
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

  let input = null, landmarker = null, conversion = null, crowd = null;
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

    onStage?.('loading model…');
    landmarker = await createFileLandmarker();
    checkCanceled();

    canvas.width = W; canvas.height = H;
    const ctx = canvas.getContext('2d', { alpha: false });
    host.begin(W, H);
    crowd = createFaceCrowd(host);

    let lastMs = -1, lastYield = performance.now();
    const processFrame = async sample => {
      if (performance.now() - lastYield > YIELD_EVERY_MS){
        await yieldToPage();
        lastYield = performance.now();
      }
      if (signal.aborted || finished) return null;

      // MediaPipe требует строго возрастающих меток
      const ms = Math.max(lastMs + 1, sample.timestamp * 1000);
      lastMs = ms;

      sample.draw(ctx, 0, 0, W, H); // сам учитывает rotation
      const res = landmarker.detectForVideo(canvas, ms);
      crowd.update(res.faceLandmarks || [], res.faceBlendshapes || [], ms);
      host.render();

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
  }
}
