const $ = id => document.getElementById(id);

// панель и хоткеи. Само состояние (showSkin, ...) держит main.js —
// сюда приходят только колбэки.
export function setupUI({ onReroll, onAutoTick, onToggleSkin, onToggleShards, onToggleCrown,
                           onToggleEyes, onToggleBrows, onToggleMouth, onToggleFreeze,
                           onScale, onSkinExtension, onSkinWidth,
                           onDensity, onMouthReaction, onChroma, onSave, onOpenCollection,
                           onToggleRecord, onShare }){
  let autoTimer = null;
  let autoInterval = +$('autoInterval').value;

  $('reroll').onclick = () => onReroll();
  $('auto').onclick = e => {
    if(autoTimer){ clearInterval(autoTimer); autoTimer=null; e.target.classList.remove('on'); }
    else { autoTimer = setInterval(()=>onAutoTick(), autoInterval); e.target.classList.add('on'); }
  };
  $('autoInterval').oninput = e => {
    autoInterval = +e.target.value;
    $('autoIntervalVal').textContent = autoInterval + ' ms';
    // подхватываем новый интервал сразу, не дожидаясь текущего тика —
    // пересоздаём setInterval, а не просто меняем переменную для next run.
    if (autoTimer){
      clearInterval(autoTimer);
      autoTimer = setInterval(()=>onAutoTick(), autoInterval);
    }
  };
  $('skin').onclick   = e => { const on = onToggleSkin();   e.target.classList.toggle('on', on); };
  $('shards').onclick = e => { const on = onToggleShards(); e.target.classList.toggle('on', on); };
  $('crown').onclick  = e => { const on = onToggleCrown();  e.target.classList.toggle('on', on); };
  $('eyes').onclick   = e => { const on = onToggleEyes();   e.target.classList.toggle('on', on); };
  $('brows').onclick  = e => { const on = onToggleBrows();  e.target.classList.toggle('on', on); };
  $('mouth').onclick  = e => { const on = onToggleMouth();  e.target.classList.toggle('on', on); };
  ['skin','shards','crown','eyes','brows','mouth'].forEach(id => $(id).classList.add('on'));
  $('freeze').onclick = e => { const on = onToggleFreeze(); e.target.classList.toggle('on', on); };
  $('scale').oninput  = e => onScale(+e.target.value);
  $('skinExtension').oninput = e => onSkinExtension(+e.target.value);
  $('skinWidth').oninput = e => onSkinWidth(+e.target.value);
  $('density').oninput = e => onDensity(+e.target.value);
  $('mouthReaction').oninput = e => onMouthReaction(+e.target.value);
  $('chroma').onclick = e => {
    const on = document.body.style.background !== 'rgb(0, 255, 0)';
    document.body.style.background = on ? '#00ff00' : 'var(--bg)';
    onChroma(on);
    e.target.classList.toggle('on', on);
  };

  $('save').onclick = () => onSave();
  $('collectionBtn').onclick = () => onOpenCollection();
  $('record').onclick = () => onToggleRecord();
  $('share').onclick = () => onShare();

  addEventListener('keydown', e => {
    if(e.key==='r'||e.key==='R'||e.key==='к'||e.key==='К') onReroll();
    if(e.key==='v'||e.key==='V'||e.key==='м'||e.key==='М') onToggleRecord();
    if(e.key==='h'||e.key==='H'||e.key==='р'||e.key==='Р'){
      $('ui').classList.toggle('hidden');
      // курсор прячется вместе с панелью — иначе стрелка мыши болтается
      // посреди чистого кадра, который H должен был расчистить целиком.
      document.body.classList.toggle('hide-cursor');
    }
    // компактный режим — чистое CSS-состояние на классе панели (см. index.html
    // #ui.compact), реролл/сид его не видят и никак не трогают.
    if(e.key==='c'||e.key==='C'||e.key==='с'||e.key==='С') $('ui').classList.toggle('compact');
  });
}
