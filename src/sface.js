// SFace (opencv_zoo, face_recognition_sface_2021dec_int8): вектор лица, по
// которому людей можно отличить друг от друга. Только режим видеофайла; векторы
// живут в памяти, пока идёт обработка. Выравнивание и вход — как в
// FaceRecognizerSF из OpenCV: RGB 0..255 без нормализации.

const SIZE = 112;
// куда должны попасть пять точек YuNet: правый глаз, левый глаз, нос, углы рта
const TEMPLATE = [[38.2946, 51.6963], [73.5318, 51.5014], [56.0252, 71.7366], [41.5493, 92.3655], [70.7299, 92.2041]];

// Подобие кадр -> эталон методом наименьших квадратов: [a, b, tx, ty],
// x' = a*x - b*y + tx, y' = b*x + a*y + ty
export function alignTransform(points){
  const mean = (p, k) => p.reduce((s, q) => s + q[k], 0) / p.length;
  const sx = mean(points, 0), sy = mean(points, 1), dx = mean(TEMPLATE, 0), dy = mean(TEMPLATE, 1);
  let a = 0, b = 0, v = 0;
  points.forEach(([x, y], i) => {
    const X = x - sx, Y = y - sy, U = TEMPLATE[i][0] - dx, V = TEMPLATE[i][1] - dy;
    a += X*U + Y*V; b += X*V - Y*U; v += X*X + Y*Y;
  });
  a /= Math.max(1e-9, v); b /= Math.max(1e-9, v);
  return [a, b, dx - a*sx + b*sy, dy - b*sx - a*sy];
}

// Вырезать выровненное лицо в out (планарный RGB). rgba — кадр с полями, pad —
// их размер; за краем картинки чёрное.
export function alignFace(out, { rgba, w, h, pad }, points){
  const [a, b, tx, ty] = alignTransform(points), n = a*a + b*b, plane = SIZE*SIZE;
  if (!(n > 0)) return out.fill(0);
  for (let v=0; v<SIZE; v++) for (let u=0; u<SIZE; u++){
    const x = (a*(u-tx) + b*(v-ty))/n + pad[0], y = (a*(v-ty) - b*(u-tx))/n + pad[1];
    const x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0;
    for (let c=0; c<3; c++){
      let s = 0;
      for (let j=0; j<2; j++) for (let i=0; i<2; i++){
        const X = x0+i, Y = y0+j;
        if (X < 0 || Y < 0 || X >= w || Y >= h) continue;
        s += rgba[(Y*w + X)*4 + c] * (i ? fx : 1-fx) * (j ? fy : 1-fy);
      }
      out[c*plane + v*SIZE + u] = s;
    }
  }
  return out;
}

export const dot = (a, b) => { let s = 0; for (let i=0; i<a.length; i++) s += a[i]*b[i]; return s; };
export function normalize(v){
  const n = Math.sqrt(dot(v, v)) || 1;
  return v.map(x => x/n);
}

export function createSface(ort, session){
  const data = new Float32Array(3*SIZE*SIZE);
  return {
    // единичный вектор на 128 чисел; похожесть двух лиц — их скалярное произведение
    async embed(image, points){
      alignFace(data, image, points);
      const res = await session.run({ data: new ort.Tensor('float32', data, [1, 3, SIZE, SIZE]) });
      return normalize(Float32Array.from(res.fc1.data));
    },
    dispose(){ return session.release(); },
  };
}
