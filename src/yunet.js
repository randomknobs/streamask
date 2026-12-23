// YuNet (face_detection_yunet_2023mar) — детектор мелких лиц для режима файла.
// Декодирование и NMS повторяют FaceDetectorYN из OpenCV
// (modules/objdetect/src/face_detect.cpp). Модуль без DOM: на входе RGBA-массив
// и сессия onnxruntime, поэтому проверяется в node.

export const YUNET_SIZE = 640; // вход модели фиксирован: [1, 3, 640, 640]
const STRIDES = [8, 16, 32];
export const SCORE_NEW = 0.6;  // с такой уверенностью начинается новый трек
export const SCORE_KEEP = 0.3; // а такой хватает, чтобы продолжить существующий (см. facetracks.js)
const NMS_IOU = 0.3;
const TOP_K = 5000;

// Перекрытие тайлов. Лицо не больше него целиком попадает хотя бы в один тайл,
// более крупные находит дополнительный проход по уменьшенному кадру.
const TILE_OVERLAP = 160;
// Поля вокруг кадра, чтобы находились лица, обрезанные краем. Уменьшенный
// проход берёт поля целиком. В тайлах ищутся только лица до TILE_OVERLAP, им
// хватает половины этого размера: видимое хотя бы наполовину лицо помещается
// целиком, а лишние тайлы замедлили бы 1080p втрое.
export const FRAME_PAD = 0.25;
export const TILE_PAD = TILE_OVERLAP / 2;
const EDGE_K = 0.05; // бокс ближе этого к границе тайла — лицо разрезано, доли размера
// Из уменьшенного прохода берём только лица, которые тайл мог разрезать: мелкие
// тайлы уже нашли точнее, а в уменьшенном кадре на них больше ложных.
const SMALL_PASS_MIN = TILE_OVERLAP * 0.8;

function tileStarts(len){
  if (len <= YUNET_SIZE) return [0];
  const n = Math.ceil((len - TILE_OVERLAP) / (YUNET_SIZE - TILE_OVERLAP));
  return Array.from({ length: n }, (_, i) => Math.round(i * (len - YUNET_SIZE) / (n - 1)));
}

export function makeTiles(w, h){
  return tileStarts(h).flatMap(y => tileStarts(w).map(x => ({ x, y })));
}

// RGBA -> вход модели: BGR, 0..255 без нормализации, планарно, справа и снизу
// нули (как blobFromImage и padWithDivisor в OpenCV).
export function fillInput(out, rgba, w, h, x0, y0){
  const plane = YUNET_SIZE * YUNET_SIZE;
  out.fill(0);
  const cols = Math.min(YUNET_SIZE, w - x0), rows = Math.min(YUNET_SIZE, h - y0);
  for (let y=0; y<rows; y++){
    let s = ((y0 + y) * w + x0) * 4, d = y * YUNET_SIZE;
    for (let x=0; x<cols; x++, s+=4, d++){
      out[d] = rgba[s+2];
      out[d + plane] = rgba[s+1];
      out[d + 2*plane] = rgba[s];
    }
  }
}

const clamp01 = v => Math.min(1, Math.max(0, v));

// outputs: { cls_8: Float32Array, ... }. Возвращает [{x, y, w, h, score, points}],
// points — 5 точек [x, y]: правый глаз, левый глаз, нос, правый и левый угол
// рта ("правый" — у человека, в кадре он слева).
export function decode(outputs, scoreMin = SCORE_KEEP){
  const faces = [];
  for (const s of STRIDES){
    const cls = outputs['cls_'+s], obj = outputs['obj_'+s], box = outputs['bbox_'+s], kps = outputs['kps_'+s];
    const cols = YUNET_SIZE / s;
    for (let i=0; i<cls.length; i++){
      const score = Math.sqrt(clamp01(cls[i]) * clamp01(obj[i]));
      if (score < scoreMin) continue;
      const c = i % cols, r = (i - c) / cols;
      const w = Math.exp(box[i*4+2]) * s, h = Math.exp(box[i*4+3]) * s;
      const points = [];
      for (let n=0; n<5; n++) points.push([(kps[i*10+2*n] + c) * s, (kps[i*10+2*n+1] + r) * s]);
      faces.push({ x: (c + box[i*4]) * s - w/2, y: (r + box[i*4+1]) * s - h/2, w, h, score, points });
    }
  }
  return faces;
}

export function iou(a, b){
  const iw = Math.min(a.x+a.w, b.x+b.w) - Math.max(a.x, b.x);
  const ih = Math.min(a.y+a.h, b.y+b.h) - Math.max(a.y, b.y);
  if (iw <= 0 || ih <= 0) return 0;
  return iw*ih / (a.w*a.h + b.w*b.h - iw*ih);
}

// Как в OpenCV, перекрытие считается по боксам, усечённым до целых пикселей.
export function nms(faces, iouMax = NMS_IOU){
  const keep = [];
  for (const f of [...faces].sort((a, b) => b.score - a.score).slice(0, TOP_K)){
    const r = { x: Math.trunc(f.x), y: Math.trunc(f.y), w: Math.trunc(f.w), h: Math.trunc(f.h) };
    if (keep.every(k => iou(k.r, r) <= iouMax)) keep.push({ f, r });
  }
  return keep.map(k => k.f);
}

function toFrame(f, scale, dx, dy){
  return { x: f.x*scale + dx, y: f.y*scale + dy, w: f.w*scale, h: f.h*scale, score: f.score,
           points: f.points.map(([x, y]) => [x*scale + dx, y*scale + dy]) };
}

// Лицо упёрлось во внутреннюю границу тайла, то есть разрезано: соседний тайл
// или проход по целому кадру видит его полностью, а этот бокс дал бы вторую
// маску на том же человеке.
// Бокс ужимается до видимой части, поэтому до границы может чуть не доставать.
function isCut(f, tile, w, h){
  const m = Math.max(f.w, f.h) * EDGE_K;
  return (tile.x > 0 && f.x < m)
      || (tile.y > 0 && f.y < m)
      || (tile.x + YUNET_SIZE < w && f.x + f.w > YUNET_SIZE - m)
      || (tile.y + YUNET_SIZE < h && f.y + f.h > YUNET_SIZE - m);
}

export function createYunet(ort, session){
  const data = new Float32Array(3 * YUNET_SIZE * YUNET_SIZE);

  async function run(rgba, w, h, x, y){
    fillInput(data, rgba, w, h, x, y);
    const res = await session.run({ input: new ort.Tensor('float32', data, [1, 3, YUNET_SIZE, YUNET_SIZE]) });
    return decode(Object.fromEntries(Object.entries(res).map(([k, t]) => [k, t.data])));
  }

  return {
    // full, small — кадр с полями: { rgba, w, h, pad: [x, y], scale }, где pad —
    // поля в пикселях картинки, scale — пикселей кадра в её пикселе. full в
    // исходном масштабе, small целиком помещается в 640 (или null, если и full
    // помещается). Координаты лиц — в пикселях кадра, могут выходить за край.
    // beforeRun вызывается перед каждым запуском модели; false прерывает.
    async detect(full, small, beforeRun = async () => true){
      const { rgba, w, h, pad } = full;
      const found = [];
      for (const tile of makeTiles(w, h)){
        if (!await beforeRun()) return [];
        for (const f of await run(rgba, w, h, tile.x, tile.y)){
          // крупнее перекрытия — может быть куском лица, целым его даст small
          if (small && Math.max(f.w, f.h) > TILE_OVERLAP) continue;
          if (!isCut(f, tile, w, h)) found.push(toFrame(f, 1, tile.x - pad[0], tile.y - pad[1]));
        }
      }
      if (small){
        if (!await beforeRun()) return [];
        const k = small.scale;
        for (const f of await run(small.rgba, small.w, small.h, 0, 0)){
          if (Math.max(f.w, f.h) * k >= SMALL_PASS_MIN) found.push(toFrame(f, k, -small.pad[0]*k, -small.pad[1]*k));
        }
      }
      const W = w - 2*pad[0], H = h - 2*pad[1];
      return nms(found).filter(f => f.x < W && f.y < H && f.x + f.w > 0 && f.y + f.h > 0);
    },
    dispose(){ return session.release(); },
  };
}
