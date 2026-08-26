import { isMobileDevice } from './responsive.js';

const $ = id => document.getElementById(id);

// Одна панель — один вызов. suffix='' для левой/первой панели (id как есть:
// #skin, #reroll, ...), suffix='2' для правой/второй (#skin2, #reroll2, ...,
// см. index.html #ui2, фаза 9). Общие контролы (камера/микрофон/хромакей/
// запись/коллекция/2 faces) сюда не входят — один раз в setupGlobalControls,
// панели их не дублируют. auto-тумблер и интервал — СВОИ на каждую панель
// (часть B): у каждого лица независимый таймер и своё значение интервала,
// не разделяемое с другой панелью.
export function setupFacePanel(suffix, { onReroll, onAutoTick, onToggleSkin, onToggleShards, onToggleCrown,
                           onToggleEyes, onToggleBrows, onToggleMouth, onToggleFreeze,
                           onScale, onSkinExtension, onSkinWidth,
                           onDensity, onMouthReaction, onSave }){
  const id = base => $(base + suffix);
  let autoTimer = null;
  let autoInterval = +id('autoInterval').value;

  id('reroll').onclick = () => onReroll();
  id('auto').onclick = e => {
    if(autoTimer){ clearInterval(autoTimer); autoTimer=null; e.target.classList.remove('on'); }
    else { autoTimer = setInterval(()=>onAutoTick(), autoInterval); e.target.classList.add('on'); }
  };
  id('autoInterval').oninput = e => {
    autoInterval = +e.target.value;
    id('autoIntervalVal').textContent = autoInterval + ' ms';
    // подхватываем новый интервал сразу, не дожидаясь текущего тика —
    // пересоздаём setInterval, а не просто меняем переменную для next run.
    if (autoTimer){
      clearInterval(autoTimer);
      autoTimer = setInterval(()=>onAutoTick(), autoInterval);
    }
  };
  id('skin').onclick   = e => { const on = onToggleSkin();   e.target.classList.toggle('on', on); };
  id('shards').onclick = e => { const on = onToggleShards(); e.target.classList.toggle('on', on); };
  id('crown').onclick  = e => { const on = onToggleCrown();  e.target.classList.toggle('on', on); };
  id('eyes').onclick   = e => { const on = onToggleEyes();   e.target.classList.toggle('on', on); };
  id('brows').onclick  = e => { const on = onToggleBrows();  e.target.classList.toggle('on', on); };
  id('mouth').onclick  = e => { const on = onToggleMouth();  e.target.classList.toggle('on', on); };
  ['skin','shards','crown','eyes','brows','mouth'].forEach(base => id(base).classList.add('on'));
  id('freeze').onclick = e => { const on = onToggleFreeze(); e.target.classList.toggle('on', on); };
  id('scale').oninput  = e => onScale(+e.target.value);
  id('skinExtension').oninput = e => onSkinExtension(+e.target.value);
  id('skinWidth').oninput = e => onSkinWidth(+e.target.value);
  id('density').oninput = e => onDensity(+e.target.value);
  id('mouthReaction').oninput = e => onMouthReaction(+e.target.value);
  id('save').onclick = () => onSave();

  return {
    // main.js вызывает при выключении "2 faces" — иначе таймер второй панели
    // продолжал бы тикать вхолостую на скрытую панель, реролля лицо, которое
    // никто не видит.
    stopAuto(){
      if (autoTimer){ clearInterval(autoTimer); autoTimer=null; id('auto').classList.remove('on'); }
    },
  };
}

// H и хамбургер-кнопка (фаза 10, п.2 — H недоступна без клавиатуры) делают
// ровно одно и то же: скрывают/показывают ОБЕ панели разом.
function togglePanelsHidden(){
  document.querySelectorAll('.panel').forEach(p => p.classList.toggle('hidden'));
  // курсор прячется вместе с панелями — иначе стрелка мыши болтается
  // посреди чистого кадра, который H/хамбургер должны были расчистить целиком.
  document.body.classList.toggle('hide-cursor');
}

// фаза 10, п.4: на мобильном при двух лицах панели не показываются рядом —
// таб переключает, какая из #ui/#ui2 сейчас видна (см. body.mobile.two-faces
// .panel.tab-inactive в index.html — на десктопе этот класс ни на что не
// влияет, обе панели остаются side-by-side как раньше).
let activeFaceTab = 1;
function setActiveFaceTab(n){
  activeFaceTab = n;
  $('ui').classList.toggle('tab-inactive', n !== 1);
  $('ui2').classList.toggle('tab-inactive', n !== 2);
  $('faceTab1').classList.toggle('on', n === 1);
  $('faceTab2').classList.toggle('on', n === 2);
}

// Общие контролы — камера/микрофон/хромакей/запись/коллекция/"2 faces"/
// "collide" — живут только в левой панели, не дублируются (фаза 9 п.5).
// H/C — хоткеи на ОБЕ панели разом (класс .panel, не конкретный #ui/#ui2).
export function setupGlobalControls({ onChroma, onOpenCollection, onToggleRecord, onShare, onToggleTwoFaces, onToggleCollide }){
  $('chroma').onclick = e => {
    const on = document.body.style.background !== 'rgb(0, 255, 0)';
    document.body.style.background = on ? '#00ff00' : 'var(--bg)';
    onChroma(on);
    e.target.classList.toggle('on', on);
  };

  $('collectionBtn').onclick = () => onOpenCollection();
  $('record').onclick = () => onToggleRecord();
  $('share').onclick = () => onShare();
  $('twoFacesToggle').onchange = e => onToggleTwoFaces(e.target.checked);
  $('collideToggle').onchange = e => onToggleCollide(e.target.checked);

  // фаза 10, п.1/2: мобильный режим — узкая ширина ИЛИ тач (см.
  // responsive.js), одна и та же проверка, что использует main.js для
  // разрешения видео. Пересчитываем на resize/поворот экрана — переворот
  // телефона landscape/portrait не должен требовать перезагрузки страницы.
  const applyMobileClass = () => document.body.classList.toggle('mobile', isMobileDevice());
  applyMobileClass();
  addEventListener('resize', applyMobileClass);

  $('menuToggle').onclick = () => togglePanelsHidden();

  // п.3: реролл/заморозка — видные тач-кнопки вне сворачиваемой панели,
  // работают на ТУ панель, что сейчас выбрана табом (face 1 в одноличном
  // режиме — единственный вариант, activeFaceTab тогда всегда 1).
  $('quickReroll').onclick = () => $(activeFaceTab === 1 ? 'reroll' : 'reroll2').click();
  $('quickFreeze').onclick = () => $(activeFaceTab === 1 ? 'freeze' : 'freeze2').click();

  $('faceTab1').onclick = () => setActiveFaceTab(1);
  $('faceTab2').onclick = () => setActiveFaceTab(2);
  setActiveFaceTab(1); // изначально видна только левая панель — до этого .tab-inactive ещё не выставлен ни на кого

  addEventListener('keydown', e => {
    // R — реролл только левой/первой панели (та же клавиша, что и раньше в
    // одноличном режиме до фазы 9; своя же панель у второго лица рероллится
    // только своей кнопкой/своим auto, не хоткеем).
    if(e.key==='r'||e.key==='R'||e.key==='к'||e.key==='К') $('reroll').click();
    if(e.key==='v'||e.key==='V'||e.key==='м'||e.key==='М') onToggleRecord();
    if(e.key==='h'||e.key==='H'||e.key==='р'||e.key==='Р') togglePanelsHidden();
    // компактный режим — чистое CSS-состояние на классе панели (см. index.html
    // .panel.compact), на обе панели разом; реролл/сид его не видят и не трогают.
    if(e.key==='c'||e.key==='C'||e.key==='с'||e.key==='С'){
      document.querySelectorAll('.panel').forEach(p => p.classList.toggle('compact'));
    }
  });
}

// Вызывается из main.js при включении/выключении "2 faces" — синхронизирует
// body.two-faces (таб-бар на мобильном виден только когда лиц реально два,
// см. index.html) и сбрасывает таб на face 1 при выключении, чтобы не
// оставлять таб на face 2 в момент, когда её панель вот-вот уйдёт в .off.
export function setTwoFacesActive(on){
  document.body.classList.toggle('two-faces', on);
  if (!on) setActiveFaceTab(1);
}
