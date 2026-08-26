// Фаза 10: мобильный режим — определяется шириной экрана ИЛИ наличием
// тач-ввода, НИКОГДА по user-agent (тот легко соврёт в обе стороны: узкое
// окно десктоп-браузера — не телефон по факту использования, а ноутбук с
// тачскрином при полной ширине — почти телефон по способу взаимодействия).
// Один источник истины на оба потребителя: main.js (разрешение видео) и
// ui.js (layout/хамбургер/табы) обязаны видеть одно и то же условие,
// иначе слой рисует мобильный UI, а камера всё ещё просит 720p.
const MOBILE_BREAKPOINT = 820; // px — ниже панель уже не влезает сбоку/в углу, см. index.html body.mobile

// Чистая версия решения — вынесена отдельно от isMobileDevice() ниже
// специально, чтобы её можно было проверить в node (без window/navigator).
export function computeIsMobile({ width, hasTouch }){
  return width <= MOBILE_BREAKPOINT || hasTouch;
}

export function isMobileDevice(){
  return computeIsMobile({
    width: innerWidth,
    hasTouch: 'ontouchstart' in window || navigator.maxTouchPoints > 0,
  });
}
