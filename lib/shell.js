// ===========================================================
// 外側のページ。左に元のページを入れた枠（iframe）、右に指摘の欄を並べる。
//
// 元のページを枠に入れるのは、欄と重ならないようにするため。
// 枠の幅は、選んだ幅（選んでいなければ窓の幅）にする。元のページは、その幅のときの並びで出る。
// 欄をひらいているあいだは、枠を縮めて左に収める。＋と−で、縮め方を自分で変えられる。
//
// 欄そのものは、枠の中で動く overlay.js が、この外側のページの上に作る。
// ===========================================================
(() => {
  'use strict';
  const VIEW_PREFIX = '/__fb/view';
  const PANEL_W = 360; // overlay.css の --panel-w と同じ
  const PANEL_KEY = 'html-fb:panel';
  const SYNC_MS = 500;
  const MIN_ROOM = 320;
  const ZOOM_STEP = 0.1; // ＋・−を 1 回押したときに変わる大きさ
  const ZOOM_MIN = 0.3;
  const ZOOM_MAX = 2;

  let panelOpen = true;
  try {
    panelOpen = localStorage.getItem(PANEL_KEY) !== 'closed';
  } catch {
    // 保存場所が使えないときは、開いた状態から始める
  }

  // width: 枠の幅（null は窓の幅）。level: ＋・−を押した回数の差（0 は「ちょうど収まる大きさ」）
  const state = { panelOpen, width: null, level: 0, scale: 1, room: window.innerWidth };
  const hooks = { onLayout: null };
  const stage = document.getElementById('stage');
  const frame = document.createElement('iframe');
  frame.id = 'page';
  frame.title = '確認するページ';

  // 枠の大きさ・縮め方・置き場所を決め直す
  function layout() {
    const win = window.innerWidth;
    const room = state.panelOpen ? Math.max(MIN_ROOM, win - PANEL_W) : win;
    const width = state.width || win;
    const fit = Math.min(1, room / width);
    state.room = room;
    // ちょうど収まる大きさを基準に、押した回数ぶんだけ大きく・小さくする（＋と−を同じ回数押せば、元に戻る）
    state.scale = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, fit + state.level * ZOOM_STEP));
    frame.style.width = `${width}px`;
    frame.style.height = `${window.innerHeight / state.scale}px`;
    frame.style.transform = state.scale === 1 ? 'none' : `scale(${state.scale})`;
    // 空きより狭く出るとき（スマホの幅など）は、空いた所の真ん中に置く
    stage.style.left = `${Math.max(0, (room - width * state.scale) / 2)}px`;
    // 枠の中の overlay.js に、縮め方が変わったことを知らせる
    try {
      if (hooks.onLayout) hooks.onLayout();
    } catch {
      hooks.onLayout = null; // 前のページが残した呼び先は、もう使えない
    }
  }

  // 枠の中の overlay.js から呼ぶ
  window.__htmlFbShell = {
    state,
    hooks,
    setPanel(open) {
      state.panelOpen = open;
      layout();
    },
    setWidth(width) {
      state.width = width || null;
      state.level = 0;
      layout();
    },
    // step が正なら大きく、負なら小さく。これ以上変えられない大きさのときは、何もしない
    zoomBy(step) {
      const before = state.scale;
      state.level += step;
      layout();
      if (state.scale === before) state.level -= step;
    },
  };

  // アドレスバーと題名を、枠の中のページに合わせる（読み込み直しても同じページが開くように）
  function sync() {
    let inner = null;
    try {
      inner = frame.contentWindow.location;
      if (frame.contentDocument && frame.contentDocument.title) document.title = frame.contentDocument.title;
    } catch {
      return; // 枠の中が、よその番地のページに移ったときは読めない
    }
    if (!inner || inner.origin !== location.origin) return;
    const want = VIEW_PREFIX + inner.pathname + inner.search + inner.hash;
    if (want !== location.pathname + location.search + location.hash) history.replaceState(null, '', want);
  }

  frame.addEventListener('load', sync);
  setInterval(sync, SYNC_MS);
  window.addEventListener('resize', layout);

  const start = location.pathname.slice(VIEW_PREFIX.length) || '/';
  frame.src = start + location.search + location.hash;
  layout();
  stage.append(frame);
})();
