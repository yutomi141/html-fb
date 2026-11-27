// ===========================================================
// ページに差し込まれる「指摘の画面」
//
// できること:
//   - 文字をなぞって選ぶ      → その文字へのダメ出しを書く
//   - ドラッグして範囲を囲む  → 囲んだ範囲（図・余白・並び）へのダメ出しを書く
//   - 文章をその場で打ち直す  → 前後の差分が右の欄に出る
//   - 「Claude に送る」       → 溜めた分をまとめてサーバーへ送る
//   - 「これまでの送信」      → このページに送った分を見返す
//
// ページ側の見た目を壊さないよう、画面は Shadow DOM の中に作る。
// ===========================================================
(() => {
  'use strict';
  if (window.__htmlFb) return;
  // このスクリプトは、外側のページ（/__fb/view/…）の枠の中でだけ動く。
  // ページをじかに開いたときは、外側のページへ移る。ページの中の別の枠では動かない
  if (window.top === window.self) {
    location.replace(`/__fb/view${location.pathname}${location.search}${location.hash}`);
    return;
  }
  let shell = null;
  try {
    shell = window.parent.__htmlFbShell || null;
  } catch {
    shell = null;
  }
  if (!shell) return;
  window.__htmlFb = true;
  const outer = window.parent.document; // 外側のページ。指摘の欄はこちらに作る

  const me = document.currentScript;
  const TOKEN = (me && me.dataset.fbToken) || '';
  const NONCE = (me && me.nonce) || '';

  const POLL_MS = 2000;
  const DRAFT_SAVE_MS = 300;
  const TOAST_MS = 4200;
  const FLASH_MS = 900;
  const MIN_REGION_PX = 8;
  const POP_W = 328;
  const INSP_W = 300;
  const CHANGED_SHOW_MS = 12000;
  const QUICK_RELOAD_MS = 15000;
  const SOURCE_KEY = 'html-fb:source:';
  const POP_GAP = 10;
  const PANEL_W = 360;
  const EDGE_GAP = 12;
  const PIN_SIZE = 20;
  const CONTEXT_CHARS = 24;
  const QUOTE_SHOWN = 30;
  const RAW_MAX = 2000;
  const REGION_TEXT_MAX = 400;
  const REGION_IMAGES_MAX = 6;
  const DIFF_CELL_MAX = 4_000_000;
  const UNDO_MAX = 60;
  const RECOMPUTE_MS = 120;
  const TYPING_QUIET_MS = 1500;
  const HEADINGS = 'h1, h2, h3, h4, h5, h6';
  const MEDIA = 'img, svg, video, canvas';
  const SKIP_TAGS = new Set(['script', 'style', 'template', 'noscript', 'svg']);
  const PANEL_KEY = 'html-fb:panel';
  const RELOADED_KEY = 'html-fb:reloaded';
  // ページ本体に当てる色（Shadow DOM の外なので overlay.css の変数は届かない。値は同じ）
  const MARK_RGB = '240, 138, 0';
  const MAIN_RGB = '31, 79, 209';
  const INK_RGB = '22, 35, 59';
  const INS_RGB = '30, 130, 70'; // 足した文字の色（右の欄の差分の緑に合わせる）
  const DEL_RGB = '179, 38, 30'; // 消した所の色（右の欄の差分の赤と同じ）

  const docEl = document.documentElement;
  const CLICK_SLOP = 4; // これより動かさずに離したら「クリック」とみなす
  const TEXT_HIT_PAD = 4;
  // 押したときに、そのページ本来の動きをさせるもの（リンク・ボタン・入力欄）
  const CONTROLS = 'a[href], button, input, textarea, select, summary, label, [role="button"]';

  // ---------- 状態 ----------
  let items = []; // 今回ぶん（まだ送っていない指摘）
  let history = []; // これまでの送信（新しい順）
  let others = []; // ほかのページに溜めてある分 [{ page, path, count }]
  let tab = 'now';
  let waiting = false;
  let online = true;
  let sending = false;
  let panelOpen = true;
  let pop = null; // 開いている入力欄 { item, isNew, el, ta }
  let drag = null; // 範囲を囲んでいる最中の情報
  let reloadSeen = null;
  let currentPage = location.pathname;
  let seq = 0;
  const ranges = new Map(); // 指摘の id → 選んだ文字の Range
  const undoStack = []; // 「ひとつ戻す」で取り消せる、文字入力以外の操作 { label, run, at }
  let down = null; // 文字の上でマウスを押し始めたときの情報 { x, y, clicks }

  try {
    panelOpen = localStorage.getItem(PANEL_KEY) !== 'closed';
  } catch {
    // 保存場所が使えないページでは、開いた状態から始める
  }

  // ---------- 小さい道具 ----------
  function el(tag, props = {}, ...kids) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
      if (value === false || value == null) continue;
      if (key === 'class') node.className = value;
      else if (key === 'text') node.textContent = value;
      else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
      else node.setAttribute(key, value === true ? '' : value);
    }
    for (const kid of kids.flat()) if (kid != null && kid !== false) node.append(kid);
    return node;
  }
  const newId = () => `i${Date.now().toString(36)}${(seq++).toString(36)}`;
  const clip = (s, n) => (s.length > n ? `${s.slice(0, n)}…` : s);
  const oneLine = (s) => String(s).replace(/\s+/g, ' ').trim();
  const composing = (e) => e.isComposing || e.keyCode === 229;

  async function api(method, name, body) {
    const res = await fetch(`/__fb/api/${name}?page=${encodeURIComponent(location.pathname)}`, {
      method, cache: 'no-store',
      headers: { 'x-fb-token': TOKEN, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
    return json;
  }

  // ---------- ページの中の場所を言葉にする ----------

  // 文字が入っている、いちばん内側の段落・項目・見出しなど
  function blockOf(node) {
    let e = node && node.nodeType === Node.ELEMENT_NODE ? node : node && node.parentElement;
    while (e && e !== document.body) {
      const display = getComputedStyle(e).display;
      if (!display.startsWith('inline') && display !== 'contents') return e;
      e = e.parentElement;
    }
    return document.body;
  }

  // 「直前の見出し ／ 項目 2」のような場所の名前
  // coarse が true のとき（囲んだ範囲）は、項目やセルの番号までは付けない
  function crumbOf(target, coarse = false, headings = null) {
    const parts = [];
    let heading = null;
    for (const h of headings || document.querySelectorAll(HEADINGS)) {
      const pos = h.compareDocumentPosition(target);
      const before = h === target || (pos & Node.DOCUMENT_POSITION_FOLLOWING && !(pos & Node.DOCUMENT_POSITION_CONTAINS));
      if (!before) break;
      heading = h;
    }
    // 見出しを書き換えていても、ソースを探せるよう、書き換える前の見出しで言う
    if (heading) parts.push(clip(oneLine(orig.has(heading) ? orig.get(heading).text : heading.textContent), 40));
    const li = !coarse && target.closest('li');
    if (li && li.parentElement) {
      const n = [...li.parentElement.children].filter((c) => c.localName === 'li' && !added.has(c)).indexOf(li) + 1;
      parts.push(`項目 ${n}`);
    }
    const cell = target.closest('td, th');
    if (cell && cell.parentElement) parts.push(coarse ? '表' : `表の ${cell.parentElement.rowIndex + 1} 行目・${cell.cellIndex + 1} 列目`);
    if (target.closest('figure')) parts.push('図');
    if (heading === target) parts.push('見出し');
    return parts.join(' ／ ');
  }

  function cssPath(target) {
    const parts = [];
    let e = target;
    while (e && e.nodeType === Node.ELEMENT_NODE && e !== document.body && e !== docEl) {
      if (e.id && /^[A-Za-z][\w-]*$/.test(e.id) && document.querySelectorAll(`#${CSS.escape(e.id)}`).length === 1) {
        parts.unshift(`#${e.id}`);
        return parts.join(' > ');
      }
      const same = [...e.parentElement.children].filter((c) => c.localName === e.localName && !added.has(c));
      parts.unshift(same.length > 1 ? `${e.localName}:nth-of-type(${same.indexOf(e) + 1})` : e.localName);
      e = e.parentElement;
    }
    return ['body', ...parts].join(' > ');
  }

  // 開始タグだけ（ソースを探す手がかり）
  function tagOpen(target) {
    const shell = target.cloneNode(false);
    for (const name of ['contenteditable', 'spellcheck']) shell.removeAttribute(name);
    return shell.outerHTML.replace(/<\/[^>]+>$/, '').slice(0, 240);
  }

  const metaOf = (target) => ({ crumb: crumbOf(target), path: cssPath(target), tagOpen: tagOpen(target) });

  // ---------- 文字の位置を覚えておく・探し直す ----------

  // body の中の文字を全部つないだもの（Range.toString() と同じ並び）
  function textIndex() {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const nodes = [];
    let text = '';
    while (walker.nextNode()) {
      nodes.push([walker.currentNode, text.length]);
      text += walker.currentNode.nodeValue;
    }
    return { nodes, text };
  }

  function rangeAt(index, start, length) {
    const end = start + length;
    const range = document.createRange();
    let startSet = false;
    for (const [node, at] of index.nodes) {
      const len = node.nodeValue.length;
      if (!startSet && start < at + len) {
        range.setStart(node, start - at);
        startSet = true;
      }
      if (startSet && end <= at + len) {
        range.setEnd(node, end - at);
        return range;
      }
    }
    return null;
  }

  // 読み込み直したあと、覚えていた文字を探して Range に戻す
  function reanchor(item, index) {
    if (!item.raw) return null;
    let start = index.text.substr(item.start, item.raw.length) === item.raw ? item.start : index.text.indexOf(item.raw);
    if (start < 0) return null;
    // 同じ文字が何か所もあるときは、覚えていた位置にいちばん近いものを使う
    for (let at = start; at >= 0; at = index.text.indexOf(item.raw, at + 1)) {
      if (Math.abs(at - item.start) < Math.abs(start - item.start)) start = at;
    }
    return rangeAt(index, start, item.raw.length);
  }

  // ---------- 文字の差分（書き換えの前後） ----------
  function diffChars(before, after) {
    const a = [...before];
    const b = [...after];
    let head = 0;
    while (head < a.length && head < b.length && a[head] === b[head]) head++;
    let tail = 0;
    while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
    const ma = a.slice(head, a.length - tail);
    const mb = b.slice(head, b.length - tail);
    const ops = [];
    const push = (op, s) => {
      if (!s) return;
      if (ops.length && ops[ops.length - 1][0] === op) ops[ops.length - 1][1] += s;
      else ops.push([op, s]);
    };
    push('eq', a.slice(0, head).join(''));
    if (ma.length * mb.length > DIFF_CELL_MAX) {
      // 長すぎる文は、違うところをまとめて前後で見せる
      push('del', ma.join(''));
      push('ins', mb.join(''));
    } else {
      const w = mb.length + 1;
      const table = new Uint16Array((ma.length + 1) * w);
      for (let i = ma.length - 1; i >= 0; i--) {
        for (let j = mb.length - 1; j >= 0; j--) {
          table[i * w + j] = ma[i] === mb[j] ? table[(i + 1) * w + j + 1] + 1 : Math.max(table[(i + 1) * w + j], table[i * w + j + 1]);
        }
      }
      let i = 0;
      let j = 0;
      while (i < ma.length && j < mb.length) {
        if (ma[i] === mb[j]) push('eq', ma[i++]), j++;
        else if (table[(i + 1) * w + j] >= table[i * w + j + 1]) push('del', ma[i++]);
        else push('ins', mb[j++]);
      }
      push('del', ma.slice(i).join(''));
      push('ins', mb.slice(j).join(''));
    }
    push('eq', a.slice(a.length - tail).join(''));
    return ops;
  }

  function diffNode(before, after) {
    const box = el('p', { class: 'diff' });
    for (const [op, s] of diffChars(before, after)) {
      box.append(op === 'eq' ? document.createTextNode(s) : el(op === 'del' ? 'del' : 'ins', { text: s }));
    }
    return box;
  }

  // ---------- 画面の骨組み ----------
  // 枠の中（元のページ）に置くもの: 番号の丸・囲んだ枠・ダメ出しの入力欄
  const host = el('div', { id: 'html-fb-host' });
  host.style.cssText = 'all: initial; position: absolute; top: 0; left: 0; width: 0; height: 0; z-index: 2147483647; visibility: hidden;';
  const root = host.attachShadow({ mode: 'open' });
  const css = el('link', { rel: 'stylesheet', href: '/__fb/overlay.css' });
  if (NONCE) css.nonce = NONCE;
  css.addEventListener('load', () => {
    host.style.visibility = 'visible';
    layoutMarks();
  });
  // 外側のページに置くもの: 右の欄・たたんだときの帯・知らせ。
  // 前のページが作った欄が残っていれば、先に取り除く
  for (const old of outer.querySelectorAll('#html-fb-panel')) old.remove();
  const panelHost = outer.createElement('div');
  panelHost.id = 'html-fb-panel';
  panelHost.style.cssText = 'all: initial; visibility: hidden;';
  const panelRoot = panelHost.attachShadow({ mode: 'open' });
  const panelCss = el('link', { rel: 'stylesheet', href: '/__fb/overlay.css' });
  panelCss.addEventListener('load', () => {
    panelHost.style.visibility = 'visible';
  });

  const marks = el('div', { class: 'marks' });
  const band = el('div', { class: 'band', hidden: true });
  const popLayer = el('div', { class: 'pop-layer' });
  const toast = el('div', { class: 'toast', role: 'status', hidden: true });

  const statusDot = el('span', { class: 'dot' });
  const statusText = el('span', { class: 'status-text' });
  const tabNow = el('button', { type: 'button', class: 'tab', role: 'tab', text: '今回', onclick: () => setTab('now') });
  const tabPast = el('button', { type: 'button', class: 'tab', role: 'tab', text: 'これまでの送信', onclick: () => setTab('past') });
  const list = el('div', { class: 'list' });
  const note = el('textarea', { class: 'note', rows: '2', placeholder: '全体へのひとこと（書かなくてもよい）', 'aria-label': '全体へのひとこと' });
  note.addEventListener('input', () => renderSend());
  const sendButton = el('button', { type: 'button', class: 'send', onclick: () => send() });
  const sendHelp = el('p', { class: 'send-help' });
  const footer = el('div', { class: 'footer' }, note, sendButton, sendHelp);
  const undoButton = el('button', { type: 'button', class: 'fold', text: 'ひとつ戻す', onmousedown: (e) => e.preventDefault(), onclick: () => undo() });
  // ページの出し方（幅と縮尺）。幅を選ぶと、その幅のときの並びで出る
  const WIDTHS = [
    { label: 'PC', width: null }, // いま開いている窓の幅のまま
    { label: 'タブレット', width: 768 },
    { label: 'スマホ', width: 390 },
  ];
  const widthButtons = WIDTHS.map((w) => el('button', {
    type: 'button', class: 'view-btn', text: w.label, title: `${w.label}の幅での並びで出す`,
    onclick: () => shell.setWidth(w.width),
  }));
  const viewRow = el('div', { class: 'view-row' },
    el('div', { class: 'view-group', role: 'group', 'aria-label': 'ページの幅' }, widthButtons),
    el('div', { class: 'view-group', role: 'group', 'aria-label': 'ページの大きさ' },
      el('button', { type: 'button', class: 'view-btn', text: '−', title: '小さくする', 'aria-label': '小さくする', onclick: () => shell.zoomBy(-1) }),
      el('button', { type: 'button', class: 'view-btn', text: '＋', title: '大きくする', 'aria-label': '大きくする', onclick: () => shell.zoomBy(1) })));
  function renderScale() {
    WIDTHS.forEach((w, i) => {
      const on = (shell.state.width || null) === w.width;
      widthButtons[i].classList.toggle('is-on', on);
      widthButtons[i].setAttribute('aria-pressed', String(on));
    });
    queueLayout();
  }
  // 押しても文章のカーソルが外れないよう、mousedown を止める（文字入力の取り消しに要る）
  const keepFocus = (e) => e.preventDefault();
  const panel = el('aside', { class: 'panel', 'aria-label': 'HTML への指摘' },
    el('div', { class: 'head' },
      el('div', { class: 'status' }, statusDot, statusText),
      el('div', { class: 'head-actions' }, undoButton,
        el('button', { type: 'button', class: 'fold', text: 'たたむ', onclick: () => setPanel(false) }))),
    viewRow,
    el('div', { class: 'tabs', role: 'tablist' }, tabNow, tabPast),
    list, footer);
  // 右の欄をたたんだときの小さい帯（道具の切り替えと、欄をひらくボタン）
  const miniDot = el('span', { class: 'dot' });
  const miniUndo = el('button', { type: 'button', class: 'link', text: 'ひとつ戻す', onmousedown: keepFocus, onclick: () => undo() });
  const miniOpen = el('button', { type: 'button', class: 'link', onclick: () => setPanel(true) });
  const opener = el('div', { class: 'mini' }, miniDot, miniUndo, miniOpen);

  root.append(css, marks, band, popLayer);
  docEl.append(host);
  panelRoot.append(panelCss, panel, opener, toast);
  outer.body.append(panelHost);

  // ページ本体に当てる見た目（選んだ文字の色・書き換え中の枠・カーソル）
  const pageSheet = new CSSStyleSheet();
  pageSheet.replaceSync(`
    ::highlight(html-fb-note) { background-color: rgba(${MARK_RGB}, 0.3); }
    ::highlight(html-fb-pending) { background-color: rgba(${INK_RGB}, 0.16); }
    ::highlight(html-fb-changed) { background-color: rgba(46, 155, 87, 0.28); }
    ::highlight(html-fb-edit) { background-color: rgba(${INS_RGB}, 0.26); color: rgb(${INS_RGB}); }
    ::highlight(html-fb-edit-cut) { background-color: rgba(${DEL_RGB}, 0.22); }
    body[contenteditable]:focus, body[contenteditable]:focus-visible { outline: none !important; }
    html[data-fb-drag], html[data-fb-drag] * { cursor: crosshair !important; user-select: none !important; -webkit-user-select: none !important; }
  `);
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, pageSheet];

  const highlights = typeof Highlight === 'function' && CSS.highlights
    ? { note: new Highlight(), pending: new Highlight(), changed: new Highlight(), edit: new Highlight(), cut: new Highlight() }
    : null;
  if (highlights) {
    CSS.highlights.set('html-fb-note', highlights.note);
    CSS.highlights.set('html-fb-pending', highlights.pending);
    CSS.highlights.set('html-fb-changed', highlights.changed);
    CSS.highlights.set('html-fb-edit', highlights.edit);
    CSS.highlights.set('html-fb-edit-cut', highlights.cut);
  }

  const inHost = (e) => e.composedPath().includes(host);
  const notes = () => items.filter((i) => i.type === 'text' || i.type === 'region');
  const rewrites = () => items.filter((i) => ['rewrite', 'insert', 'delete'].includes(i.type));

  // ---------- 印（番号の丸・囲んだ枠）を置き直す ----------
  function docRect(r) {
    return { left: r.left + scrollX, top: r.top + scrollY, right: r.right + scrollX, bottom: r.bottom + scrollY };
  }

  // 囲んだ範囲は、囲んだときと同じ幅で見ているときだけ、ページの上に出せる
  const regionFits = (item) => !item.view || item.view.w === docEl.clientWidth;

  function rectOfItem(item) {
    if (item.type === 'region') {
      if (!regionFits(item)) return null;
      return { left: item.rect.x, top: item.rect.y, right: item.rect.x + item.rect.w, bottom: item.rect.y + item.rect.h };
    }
    if (item.type === 'text') {
      const range = ranges.get(item.id);
      const rects = range ? range.getClientRects() : [];
      return rects.length ? docRect(rects[rects.length - 1]) : null;
    }
    // 見た目・書き換え・書き足しはその要素、削除は消えた要素があった親の位置
    let node = item.type === 'style' ? styledEl(item) : elOf(item);
    if (node && !node.isConnected) node = removed.has(node) ? removed.get(node).parent : null;
    return node && node.isConnected && node.nodeType === Node.ELEMENT_NODE ? docRect(node.getBoundingClientRect()) : null;
  }

  function layoutMarks() {
    marks.replaceChildren();
    if (highlights) {
      highlights.note.clear();
      for (const item of items) {
        const range = item.type === 'text' && ranges.get(item.id);
        if (range) highlights.note.add(range);
      }
    }
    const shown = notes();
    if (pop && pop.isNew) shown.push(pop.item);
    shown.forEach((item, i) => {
      const r = rectOfItem(item);
      if (!r) return;
      const pending = pop && pop.isNew && pop.item === item;
      if (item.type === 'region') {
        const box = el('div', { class: `region${pending ? ' is-pending' : ''}`, 'data-id': item.id });
        box.style.left = `${r.left}px`;
        box.style.top = `${r.top}px`;
        box.style.width = `${r.right - r.left}px`;
        box.style.height = `${r.bottom - r.top}px`;
        marks.append(box);
      }
      if (pending) return;
      const pin = el('button', {
        type: 'button', class: 'pin', text: String(i + 1), 'data-id': item.id,
        'aria-label': `ダメ出し ${i + 1} を直す`, onclick: () => openPop(item, false),
      });
      // 囲んだ枠は左上の角、選んだ文字は終わりの右上（文字に重ならない側）に置く
      const x = item.type === 'region' ? r.left : r.right;
      const y = item.type === 'region' ? r.top : r.top - PIN_SIZE / 4;
      pin.style.left = `${Math.max(0, x - PIN_SIZE / 2)}px`;
      pin.style.top = `${Math.max(0, y - PIN_SIZE / 2)}px`;
      marks.append(pin);
    });
  }

  let layoutQueued = false;
  function queueLayout() {
    if (layoutQueued) return;
    layoutQueued = true;
    requestAnimationFrame(() => {
      layoutQueued = false;
      layoutMarks();
      if (pop) placePop();
    });
  }

  function jumpTo(item) {
    const r = rectOfItem(item);
    if (!r) return;
    window.scrollTo({ top: Math.max(0, r.top - innerHeight / 3), behavior: 'smooth' });
    const mark = marks.querySelector(`[data-id="${item.id}"]`);
    if (mark) {
      mark.classList.add('is-flash');
      setTimeout(() => mark.classList.remove('is-flash'), FLASH_MS);
    }
    let range = ranges.get(item.id);
    const node = elOf(item);
    if (!range && node && node.isConnected) {
      range = document.createRange();
      range.selectNodeContents(node);
    }
    if (highlights && range) {
      highlights.pending.add(range);
      setTimeout(() => highlights.pending.delete(range), FLASH_MS);
    }
  }

  // ---------- 入力欄（ダメ出しを書く小さい窓） ----------
  function anchorOf(item) {
    if (item.type === 'region') return rectOfItem(item);
    const range = ranges.get(item.id);
    if (!range) return null;
    const box = docRect(range.getBoundingClientRect());
    const last = rectOfItem(item);
    return { left: last ? last.left : box.left, right: box.right, top: box.top, bottom: box.bottom };
  }

  function placePop() {
    const anchor = anchorOf(pop.item);
    if (!anchor) return;
    const usable = Math.min(docEl.clientWidth, shell.state.room / shell.state.scale);
    const left = Math.max(scrollX + EDGE_GAP, Math.min(anchor.left, scrollX + usable - POP_W - EDGE_GAP));
    const height = pop.el.offsetHeight;
    let top = anchor.bottom + POP_GAP;
    const overflows = top + height > scrollY + innerHeight - EDGE_GAP;
    if (overflows && anchor.top - POP_GAP - height > scrollY) top = anchor.top - POP_GAP - height;
    pop.el.style.left = `${left}px`;
    pop.el.style.top = `${top}px`;
  }

  function openPop(item, isNew) {
    closePop(true);
    const title = item.type === 'region' ? '囲んだ範囲へのダメ出し' : `「${clip(oneLine(item.quote), QUOTE_SHOWN)}」へのダメ出し`;
    const ta = el('textarea', { class: 'pop-text', rows: '3', placeholder: 'ダメ出しを書く', 'aria-label': title });
    ta.value = item.comment || '';
    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !composing(e)) {
        e.preventDefault();
        if (ta.value.trim()) closePop(true);
      } else if (e.key === 'Escape' && !composing(e)) {
        e.preventDefault();
        closePop(false, true);
      }
      e.stopPropagation();
    });
    const box = el('div', { class: 'pop', role: 'dialog', 'aria-label': title },
      el('p', { class: 'pop-title', text: title }), ta,
      el('div', { class: 'pop-foot' },
        el('span', { class: 'pop-keys', text: 'Enter で保存・Shift+Enter で改行・Esc で閉じる' }),
        !isNew && el('button', { type: 'button', class: 'link is-danger', text: '消す', onclick: () => removeItem(item) })));
    box.style.width = `${POP_W}px`;
    popLayer.append(box);
    pop = { item, isNew, el: box, ta };
    if (highlights && item.type === 'text' && ranges.get(item.id)) highlights.pending.add(ranges.get(item.id));
    layoutMarks();
    placePop();
    ta.focus({ preventScroll: true });
    ta.setSelectionRange(ta.value.length, ta.value.length);
  }

  // save が true で文字が入っていれば保存する。新しい指摘で空なら捨てる
  function closePop(save, reselect = false) {
    if (!pop) return;
    const { item, isNew, el: box, ta } = pop;
    const text = ta.value.trim();
    pop = null;
    box.remove();
    if (highlights) highlights.pending.clear();
    if (save && text) {
      const old = item.comment;
      item.comment = text;
      if (isNew) {
        items.push(item);
        pushUndo('ダメ出し', () => removeItem(item, false));
        if (item.type === 'region') requestPreview(item);
      } else if (old !== text) {
        pushUndo('ダメ出しの直し', () => {
          item.comment = old;
          changed();
        });
      }
      changed();
    } else {
      const range = ranges.get(item.id);
      if (isNew) ranges.delete(item.id);
      if (isNew && reselect && range) {
        document.body.focus({ preventScroll: true });
        const sel = getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
      }
      layoutMarks();
    }
  }

  // ダメ出しを消す。undoable が true のときは「ひとつ戻す」で消す前に戻せる
  function removeItem(item, undoable = true) {
    if (pop && pop.item === item) {
      pop.el.remove();
      pop = null;
      if (highlights) highlights.pending.clear();
    }
    const range = ranges.get(item.id);
    ranges.delete(item.id);
    items = items.filter((i) => i !== item);
    if (undoable) {
      pushUndo('消したダメ出し', () => {
        if (range) ranges.set(item.id, range);
        items.push(item);
        changed();
      });
    }
    changed();
  }

  // ---------- ひとつ戻す ----------
  // 文字入力はブラウザ自身の取り消し（command+Z と同じ）に任せ、
  // ダメ出しや右の欄での操作は、こちらで覚えた分を戻す。新しいほうから戻す
  function pushUndo(label, run) {
    undoStack.push({ label, run, at: Date.now() });
    if (undoStack.length > UNDO_MAX) undoStack.shift();
    renderUndo();
  }

  function undo() {
    if (pop) {
      closePop(false);
      return;
    }
    const top = undoStack[undoStack.length - 1];
    if (top && top.at >= lastEditAt) {
      undoStack.pop();
      top.run();
      showToast(`ひとつ戻しました（${top.label}）。`);
    } else if (lastEditAt) {
      if (document.activeElement !== document.body) document.body.focus({ preventScroll: true });
      observer.takeRecords();
      const done = document.execCommand('undo');
      if (!done && top) {
        undoStack.pop();
        top.run();
      }
      if (!done && !top) lastEditAt = 0;
    }
    renderUndo();
  }

  function renderUndo() {
    const can = undoStack.length > 0 || lastEditAt > 0;
    for (const button of [undoButton, miniUndo]) button.disabled = !can;
  }

  // ---------- 文字を選ぶ ----------
  function onSelection() {
    const sel = getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount || !sel.toString().trim()) return;
    const range = sel.getRangeAt(0).cloneRange();
    const common = range.commonAncestorContainer;
    const owner = common.nodeType === Node.ELEMENT_NODE ? common : common.parentElement;
    if (!owner || !document.body.contains(owner) || owner.closest('input, textarea')) return;
    const quote = sel.toString();
    sel.removeAllRanges();
    makeNote(range, quote);
  }

  // 選んだ文字（Range）から、ダメ出しの入力欄を開く
  function makeNote(range, quote) {
    const raw = range.toString();
    const lead = document.createRange();
    lead.setStart(document.body, 0);
    lead.setEnd(range.startContainer, range.startOffset);
    const start = lead.toString().length;
    const block = blockOf(range.startContainer);
    const blockText = block.textContent;
    const lead2 = document.createRange();
    lead2.setStart(block, 0);
    lead2.setEnd(range.startContainer, range.startOffset);
    const at = lead2.toString().length;
    // 太字やリンクの中を選んだときは、そのタグも伝える（「太字を外す」のような指摘のため）
    const startEl = range.startContainer.nodeType === Node.ELEMENT_NODE ? range.startContainer : range.startContainer.parentElement;
    const wrap = startEl && startEl !== block && block.contains(startEl) ? tagOpen(startEl) : '';
    const item = {
      id: newId(), type: 'text', quote: quote.trim().slice(0, RAW_MAX), comment: '',
      raw: raw.slice(0, RAW_MAX), start,
      before: oneLine(blockText.slice(Math.max(0, at - CONTEXT_CHARS), at)),
      after: oneLine(blockText.slice(at + raw.length, at + raw.length + CONTEXT_CHARS)),
      wrap, ...metaOf(block),
    };
    ranges.set(item.id, range);
    openPop(item, true);
  }

  // ---------- 範囲を囲む ----------
  function describeRegion(rect) {
    const view = { left: rect.x - scrollX, top: rect.y - scrollY, right: rect.x + rect.w - scrollX, bottom: rect.y + rect.h - scrollY };
    const overlaps = (r) => r.width > 0 && r.height > 0 && r.left < view.right && r.right > view.left && r.top < view.bottom && r.bottom > view.top;
    // 文字は、行の真ん中の高さが範囲に入っているものだけを数える（端が少し掛かっただけの行は入れない）
    const lineInside = (r) => overlaps(r) && (r.top + r.bottom) / 2 > view.top && (r.top + r.bottom) / 2 < view.bottom;
    // 範囲の中心にある要素から、範囲をまるごと含む要素まで上る
    const center = document.elementFromPoint((view.left + view.right) / 2, (view.top + view.bottom) / 2) || document.body;
    let box = center;
    while (box !== document.body && box.parentElement) {
      const r = box.getBoundingClientRect();
      if (r.left <= view.left + 2 && r.top <= view.top + 2 && r.right >= view.right - 2 && r.bottom >= view.bottom - 2) break;
      box = box.parentElement;
    }
    const texts = [];
    const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
    const probe = document.createRange();
    let total = 0;
    while (walker.nextNode() && total < REGION_TEXT_MAX) {
      const text = oneLine(walker.currentNode.nodeValue);
      if (!text) continue;
      probe.selectNodeContents(walker.currentNode);
      if (![...probe.getClientRects()].some(lineInside)) continue;
      texts.push(text);
      total += text.length;
    }
    const images = [];
    for (const media of box.querySelectorAll('img, svg, video, canvas')) {
      if (images.length >= REGION_IMAGES_MAX || !overlaps(media.getBoundingClientRect())) continue;
      if (media.localName === 'img') images.push(`${media.getAttribute('src') || ''}${media.alt ? `（alt: ${media.alt}）` : ''}`);
      else images.push(`<${media.localName}>${media.getAttribute('aria-label') ? `（${media.getAttribute('aria-label')}）` : ''}`);
    }
    // 場所の名前は中心にある要素から取る（箱から取ると、箱の中の見出しを拾えない）
    return { texts: clip(texts.join(' ／ '), REGION_TEXT_MAX), images, ...metaOf(box), crumb: crumbOf(center, true) };
  }

  function startDrag(e) {
    drag = { x: e.pageX, y: e.pageY, alt: e.altKey, target: e.target };
    docEl.setAttribute('data-fb-drag', '');
    band.hidden = false;
    moveDrag(e);
    window.addEventListener('mousemove', moveDrag, true);
    window.addEventListener('mouseup', endDrag, true);
  }

  function dragRect(e) {
    return { x: Math.min(drag.x, e.pageX), y: Math.min(drag.y, e.pageY), w: Math.abs(e.pageX - drag.x), h: Math.abs(e.pageY - drag.y) };
  }

  function moveDrag(e) {
    const r = dragRect(e);
    band.style.left = `${r.x}px`;
    band.style.top = `${r.y}px`;
    band.style.width = `${r.w}px`;
    band.style.height = `${r.h}px`;
  }

  function stopDrag() {
    drag = null;
    band.hidden = true;
    docEl.removeAttribute('data-fb-drag');
    window.removeEventListener('mousemove', moveDrag, true);
    window.removeEventListener('mouseup', endDrag, true);
  }

  function endDrag(e) {
    const rect = dragRect(e);
    const { alt, target } = drag;
    stopDrag();
    if (rect.w < MIN_REGION_PX || rect.h < MIN_REGION_PX) {
      // 動かさずに離した。option を押していたら、その要素の見た目を変える欄をひらく。
      // 押していなければ、余白をクリックしただけ（文章のカーソルはそのままにする）
      if (alt && target instanceof Element && target !== document.body && target !== docEl) openInsp(target);
      return;
    }
    // ドラッグのあとに出るクリックで、ページ側の何かが動かないようにする
    const swallow = (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
    };
    window.addEventListener('click', swallow, { capture: true, once: true });
    setTimeout(() => window.removeEventListener('click', swallow, true), 60);
    const round = { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.w), h: Math.round(rect.h) };
    const item = {
      id: newId(), type: 'region', rect: round, scrollY: Math.round(scrollY), comment: '',
      view: { w: docEl.clientWidth, h: innerHeight }, ...describeRegion(round),
    };
    openPop(item, true);
  }

  // ---------- ページをそのまま打てるようにする ----------
  //
  // body 全体を編集できる状態にして、文書のソフトのようにそのまま打てるようにする。
  // 打つ前の姿（orig）を覚えておき、今の姿と比べて、右の欄に出す差分を作る。
  //   文が変わった                  → 書き換え
  //   打っている間に増えたかたまり   → 書き足し
  //   打っている間に消えたかたまり   → 削除
  // ページ自身のスクリプトによる変化を拾わないよう、数えるのは入力の最中に起きた変化だけ。
  //
  // 「かたまり」は、自分の直下に文字を持つブロック要素（段落・箇条書きの項目・見出し・表のセルなど）。

  const orig = new Map(); // 元からあるかたまり → { text, parts, path, meta }
  const touched = new Set(); // 入力が当たった、元からあるかたまり
  const added = new Set(); // 入力の最中に増えた要素
  const removed = new Map(); // 入力の最中に消えた要素 → { node, parent, next, media, meta }
  const itemOf = new Map(); // 要素 → 右の欄に出す記録（id を保つ）
  let staleEdits = []; // 読み込み直したあと、当て直せなかった記録
  let lastEditAt = 0;
  let recomputeTimer = 0;

  function kindOf(node) {
    const display = getComputedStyle(node).display;
    if (display === 'none') return 'none';
    return display.startsWith('inline') || display === 'contents' ? 'inline' : 'block';
  }

  // かたまり自身の文字（中にある別のかたまりの文字は含めない）
  function unitText(unit) {
    let out = '';
    for (const node of unit.childNodes) {
      if (node.nodeType === Node.TEXT_NODE) out += node.nodeValue.replace(/\s+/g, ' ');
      else if (node.nodeType !== Node.ELEMENT_NODE || SKIP_TAGS.has(node.localName)) continue;
      else if (node.localName === 'br') out += '\n';
      else if (kindOf(node) === 'inline') out += node.innerText;
    }
    return out.replace(/ /g, ' ').replace(/ *\n */g, '\n').replace(/ {2,}/g, ' ').trim();
  }

  function unitsIn(top) {
    const out = [];
    const check = (node) => {
      if (kindOf(node) === 'block' && unitText(node)) out.push(node);
    };
    if (top.nodeType !== Node.ELEMENT_NODE || SKIP_TAGS.has(top.localName)) return out;
    check(top);
    const walker = document.createTreeWalker(top, NodeFilter.SHOW_ELEMENT, {
      acceptNode: (node) => (SKIP_TAGS.has(node.localName) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
    });
    while (walker.nextNode()) check(walker.currentNode);
    return out;
  }

  const escapeHtml = (text) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

  // かたまりの中身を、あとで戻せる形にする。中にある別のかたまりは「何番目か」だけ覚える
  // （戻すときに作り直さず、今ある要素をそのまま使うため）
  function partsOf(unit) {
    const parts = [];
    let blockIndex = 0;
    for (const node of unit.childNodes) {
      if (node.nodeType === Node.ELEMENT_NODE && kindOf(node) === 'block') {
        parts.push({ b: blockIndex++ });
        continue;
      }
      const html = node.nodeType === Node.ELEMENT_NODE ? node.outerHTML : node.nodeType === Node.TEXT_NODE ? escapeHtml(node.nodeValue) : '';
      if (!html) continue;
      const last = parts[parts.length - 1];
      if (last && 'h' in last) last.h += html;
      else parts.push({ h: html });
    }
    return parts;
  }

  function applyParts(unit, parts) {
    const blocks = [...unit.children].filter((c) => kindOf(c) === 'block');
    const used = new Set();
    const fragment = document.createDocumentFragment();
    const template = document.createElement('template');
    for (const part of parts) {
      if ('b' in part) {
        const block = blocks[part.b];
        if (block) {
          used.add(block);
          fragment.append(block);
        }
      } else {
        template.innerHTML = part.h;
        fragment.append(template.content);
      }
    }
    for (const block of blocks) if (!used.has(block)) fragment.append(block);
    unit.replaceChildren(fragment);
  }

  // ページの変化を見張る。入力の最中の変化だけを取り出して使う
  const observer = new MutationObserver(() => {});

  // いまの姿を「打つ前の姿」として覚え直す
  function snapshot() {
    orig.clear();
    touched.clear();
    added.clear();
    removed.clear();
    itemOf.clear();
    staleEdits = [];
    for (const unit of unitsIn(document.body)) {
      orig.set(unit, { text: unitText(unit), parts: partsOf(unit), path: cssPath(unit), meta: null });
    }
    observer.takeRecords();
  }

  function metaFor(unit, headings) {
    const o = orig.get(unit);
    if (!o.meta) o.meta = { crumb: crumbOf(unit, false, headings), tagOpen: tagOpen(unit) };
    return { crumb: o.meta.crumb, path: o.path, tagOpen: o.meta.tagOpen };
  }

  function touch(unit, headings) {
    if (!orig.has(unit)) return;
    metaFor(unit, headings);
    touched.add(unit);
  }

  const inAdded = (node) => {
    for (let e = node; e && e !== docEl; e = e.parentElement) if (added.has(e)) return true;
    return false;
  };

  // 文字のある場所から、それを持つかたまりを探す。あとから現れた要素は、その場で覚える
  function unitFor(node) {
    const block = blockOf(node);
    if (!block || inAdded(block)) return null;
    if (!orig.has(block)) orig.set(block, { text: unitText(block), parts: partsOf(block), path: cssPath(block), meta: null });
    return block;
  }

  function touchRange(range) {
    const first = unitFor(range.startContainer);
    const last = unitFor(range.endContainer);
    if (first) touch(first);
    if (last) touch(last);
    if (first === last) return;
    // 複数のかたまりにまたがる入力（まとめて消す・つなげるなど）は、間のかたまりも全部覚える
    const live = document.createRange();
    live.setStart(range.startContainer, range.startOffset);
    live.setEnd(range.endContainer, range.endOffset);
    const headings = [...document.querySelectorAll(HEADINGS)];
    for (const unit of orig.keys()) if (unit.isConnected && live.intersectsNode(unit)) touch(unit, headings);
  }

  function describeMedia(node) {
    if (node.localName === 'img') return `<img src="${node.getAttribute('src') || ''}"${node.alt ? ` alt="${node.alt}"` : ''}>`;
    return `<${node.localName}>${node.getAttribute('aria-label') ? `（${node.getAttribute('aria-label')}）` : ''}`;
  }

  // 入力の最中に起きた、要素の出入りを覚える
  function collect(records) {
    for (const rec of records) {
      for (const node of rec.addedNodes) {
        // 元からある要素が戻ってきたとき（取り消し）は、書き足しに数えない
        if (node.nodeType === Node.ELEMENT_NODE && node !== host && !orig.has(node)) added.add(node);
      }
      for (const node of rec.removedNodes) {
        if (node.nodeType !== Node.ELEMENT_NODE || added.has(node)) continue;
        const at = { node, parent: rec.target, next: rec.nextSibling };
        for (const one of [node, ...node.querySelectorAll('*')]) {
          if (orig.has(one)) removed.set(one, at);
          else if (one.matches(MEDIA)) {
            const parent = rec.target.nodeType === Node.ELEMENT_NODE ? rec.target : document.body;
            removed.set(one, { ...at, media: describeMedia(one), meta: { crumb: parent.isConnected ? crumbOf(parent, true) : '', path: '', tagOpen: tagOpen(one) } });
          }
        }
      }
    }
  }

  // 文書の順でひとつ前にある、元からあるかたまり（書き足した場所を言うため）
  function prevOrig(unit) {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT);
    walker.currentNode = unit;
    while (walker.previousNode()) if (orig.has(walker.currentNode)) return walker.currentNode;
    return null;
  }

  // 覚えた変化から、右の欄に出す記録（書き換え・書き足し・削除）を作り直す
  function recompute() {
    const out = [];
    const keep = (key, type) => {
      let item = itemOf.get(key);
      if (!item || item.type !== type) {
        item = { id: newId(), type };
        itemOf.set(key, item);
      }
      return item;
    };
    for (const unit of touched) {
      if (!unit.isConnected) continue;
      const o = orig.get(unit);
      const after = unitText(unit);
      if (after === o.text) continue;
      out.push(Object.assign(keep(unit, 'rewrite'), { before: o.text, after, afterParts: partsOf(unit) }, metaFor(unit)));
    }
    for (const [node, at] of removed) {
      if (node.isConnected) continue;
      if (at.media) out.push(Object.assign(keep(node, 'delete'), { before: at.media, media: true }, at.meta));
      else if (orig.get(node).text) out.push(Object.assign(keep(node, 'delete'), { before: orig.get(node).text }, metaFor(node)));
    }
    const fresh = new Set();
    for (const node of added) {
      if (!node.isConnected) continue;
      for (const unit of unitsIn(node)) if (!orig.has(unit)) fresh.add(unit);
    }
    for (const unit of fresh) {
      const anchor = prevOrig(unit);
      const item = Object.assign(keep(unit, 'insert'), { tag: unit.localName, cls: unit.className || '', text: unitText(unit), html: unit.innerHTML });
      if (anchor) {
        const meta = metaFor(anchor);
        const above = orig.get(anchor).text;
        const inside = anchor.contains(unit);
        Object.assign(item, meta, {
          crumb: `${meta.crumb ? `${meta.crumb} ／ ` : ''}「${clip(oneLine(above), 20)}」の${inside ? '中' : '下'}`,
          afterText: clip(oneLine(above), 80), inside, noAnchor: false,
        });
      } else Object.assign(item, { crumb: 'ページの先頭', path: '', tagOpen: '', afterText: '', inside: false, noAnchor: true });
      out.push(item);
    }
    items = [...notes(), ...styles(), ...out, ...staleEdits];
    markEdits(fresh);
  }

  // かたまり自身の文字を、unitText と同じ整え方で 1 文字ずつたどり、
  // 「整えたあとの何文字目が、どの文字ノードの何文字目か」を返す
  function textMap(unit) {
    let text = '';
    const at = []; // 整えたあとの i 文字目 → [文字ノード, その中の位置]
    const visit = (node) => {
      if (node.nodeType === Node.TEXT_NODE) {
        const value = node.nodeValue;
        for (let i = 0; i < value.length; i++) {
          const ch = value[i];
          if (/\s|\u00a0/.test(ch)) {
            // 空白は 1 つにまとめ、行の頭の空白は捨てる
            if (!text || text.endsWith(' ') || text.endsWith('\n')) continue;
            text += ' ';
          } else text += ch;
          at.push([node, i]);
        }
      } else if (node.nodeType === Node.ELEMENT_NODE && !SKIP_TAGS.has(node.localName)) {
        if (node.localName === 'br') {
          if (text.endsWith(' ')) {
            text = text.slice(0, -1);
            at.pop();
          }
          text += '\n';
          at.push([node, 0]);
        } else if (node === unit || kindOf(node) === 'inline') for (const child of node.childNodes) visit(child);
      }
    };
    visit(unit);
    while (text.endsWith(' ') || text.endsWith('\n')) {
      text = text.slice(0, -1);
      at.pop();
    }
    return { text, at };
  }

  // 編集した所に、ページの上で色を付ける。足した文字は緑、消した所はその前後 1 文字ずつを赤
  function markEdits(fresh) {
    if (!highlights) return;
    highlights.edit.clear();
    highlights.cut.clear();
    const span = (map, from, to, into) => {
      const a = map.at[from];
      const b = map.at[to - 1];
      if (!a || !b || a[0].nodeType !== Node.TEXT_NODE || b[0].nodeType !== Node.TEXT_NODE) return;
      const range = document.createRange();
      range.setStart(a[0], a[1]);
      range.setEnd(b[0], b[1] + 1);
      into.add(range);
    };
    for (const unit of touched) {
      if (!unit.isConnected) continue;
      const before = orig.get(unit).text;
      const map = textMap(unit);
      if (map.text === before) continue;
      if (map.text !== unitText(unit)) {
        // 文字の位置をたどれない作りのかたまりは、全体に色を付ける
        const range = document.createRange();
        range.selectNodeContents(unit);
        highlights.edit.add(range);
        continue;
      }
      let pos = 0;
      for (const [op, part] of diffChars(before, map.text)) {
        const length = [...part].reduce((sum, ch) => sum + ch.length, 0);
        if (op === 'ins') span(map, pos, pos + length, highlights.edit);
        else if (op === 'del') span(map, Math.max(0, pos - 1), Math.min(map.text.length, pos + 1), highlights.cut);
        if (op !== 'del') pos += length;
      }
    }
    // 書き足したかたまりは、全体が足した文字
    for (const unit of fresh) {
      if (!unitText(unit)) continue;
      const range = document.createRange();
      range.selectNodeContents(unit);
      highlights.edit.add(range);
    }
  }

  function scheduleRecompute() {
    clearTimeout(recomputeTimer);
    recomputeTimer = setTimeout(refresh, RECOMPUTE_MS);
  }

  // こちらで要素を動かしたあとに呼ぶ（その変化を、次の入力のものと取り違えないよう捨てる）
  function refresh() {
    clearTimeout(recomputeTimer);
    observer.takeRecords();
    recompute();
    renderUndo();
    changed();
  }

  const elOf = (item) => {
    for (const [node, one] of itemOf) if (one === item) return node;
    return null;
  };
  const putBack = (node, parent, next) => {
    if (parent && parent.isConnected) parent.insertBefore(node, next && next.parentNode === parent ? next : null);
  };

  // 右の欄の「元に戻す」「取り消す」。書き換えは元の文に、書き足しは取り除き、削除は戻す
  function revertItem(item) {
    const node = elOf(item);
    if (!node) {
      staleEdits = staleEdits.filter((i) => i !== item);
    } else if (item.type === 'rewrite') {
      const after = partsOf(node);
      applyParts(node, orig.get(node).parts);
      pushUndo('元に戻した書き換え', () => {
        applyParts(node, after);
        refresh();
      });
    } else if (item.type === 'insert') {
      const parent = node.parentNode;
      const next = node.nextSibling;
      node.remove();
      pushUndo('取り消した書き足し', () => {
        putBack(node, parent, next);
        refresh();
      });
    } else {
      const at = removed.get(node);
      putBack(at.node, at.parent, at.next);
      pushUndo('元に戻した削除', () => {
        at.node.remove();
        refresh();
      });
    }
    refresh();
  }

  const isPageInput = (e) => !inHost(e) && !(e.target instanceof Element && e.target.closest('input, textarea, select'));

  document.addEventListener('beforeinput', (e) => {
    if (!isPageInput(e)) return;
    // 太字・斜体などの書式の操作は受けない（文字の中身だけを直す道具なので）
    if (e.inputType.startsWith('format')) {
      e.preventDefault();
      return;
    }
    const sel = getSelection();
    // カーソルがどこにも無いときに打つと、ページの先頭に入ってしまうので受けない
    if (!sel || !sel.rangeCount || !document.body.contains(sel.anchorNode)) {
      if (!e.inputType.startsWith('history')) e.preventDefault();
      return;
    }
    observer.takeRecords();
    const targets = e.getTargetRanges();
    if (targets.length) for (const range of targets) touchRange(range);
    else if (sel && sel.rangeCount) touchRange(sel.getRangeAt(0));
  }, true);

  document.addEventListener('input', (e) => {
    if (!isPageInput(e)) return;
    collect(observer.takeRecords());
    // 入力の前の合図（beforeinput）が来ない入力もあるので、打ったあとのカーソルの場所でも覚える
    const sel = getSelection();
    if (sel && sel.rangeCount && document.body.contains(sel.anchorNode)) touchRange(sel.getRangeAt(0));
    if (!e.inputType.startsWith('history')) lastEditAt = Date.now();
    scheduleRecompute();
  }, true);

  // 貼り付けは文字だけを入れる（よそのページの書式や要素を持ち込まない）
  document.addEventListener('paste', (e) => {
    if (!isPageInput(e) || !e.clipboardData) return;
    e.preventDefault();
    document.execCommand('insertText', false, e.clipboardData.getData('text/plain'));
  }, true);

  // 画像をうっかりつかんで動かさないようにする
  document.addEventListener('dragstart', (e) => {
    if (!inHost(e) && e.target instanceof Element && e.target.closest(MEDIA)) e.preventDefault();
  }, true);

  function enableEditing() {
    document.body.setAttribute('contenteditable', 'true');
    document.body.setAttribute('spellcheck', 'false');
    try {
      document.execCommand('defaultParagraphSeparator', false, 'p');
    } catch {
      // 効かない環境では、改行で足される要素が div になるだけ
    }
    observer.observe(document.body, { childList: true, subtree: true });
  }

  // ---------- 見た目の値をその場で変える ----------
  // option を押しながら要素をクリックすると、その要素の文字の大きさ・余白・色などを変える欄が出る。
  // 変えた値は、その要素にじかに当てて見せ、「前の値 → 後の値」を右の欄に出す。

  const STYLE_FIELDS = [
    { prop: 'font-size', label: '文字の大きさ', kind: 'px' },
    { prop: 'font-weight', label: '文字の太さ', kind: 'weight' },
    { prop: 'line-height', label: '行の高さ', kind: 'px' },
    { prop: 'letter-spacing', label: '字の間', kind: 'px' },
    { prop: 'color', label: '文字の色', kind: 'color' },
    { prop: 'background-color', label: '背景の色', kind: 'color' },
    { prop: 'margin-top', label: '上の余白', kind: 'px' },
    { prop: 'margin-bottom', label: '下の余白', kind: 'px' },
    { prop: 'padding-top', label: '内側の余白（上）', kind: 'px' },
    { prop: 'padding-bottom', label: '内側の余白（下）', kind: 'px' },
    { prop: 'padding-left', label: '内側の余白（左）', kind: 'px' },
    { prop: 'padding-right', label: '内側の余白（右）', kind: 'px' },
    { prop: 'border-radius', label: '角の丸み', kind: 'px' },
  ];
  const WEIGHTS = ['300', '400', '500', '600', '700', '900'];
  const styled = new Map(); // 要素 → { item, attr（当てる前の style 属性）, before: { prop: 値 }, set（自分で変えた項目） }
  let insp = null; // 開いている「見た目を変える」欄 { target, el, startAttr }

  const styles = () => items.filter((i) => i.type === 'style');
  const styledEl = (item) => {
    for (const [node, rec] of styled) if (rec.item === item) return node;
    return null;
  };

  // rgb(…) を、色を選ぶ入力欄が受け取れる #rrggbb にする（透明は白として出す）
  function toHex(color) {
    const m = /rgba?\(([^)]+)\)/.exec(color);
    if (!m) return '#ffffff';
    const [r, g, b, a] = m[1].split(/[,\s/]+/).filter(Boolean).map(Number);
    if (a === 0) return '#ffffff';
    return `#${[r, g, b].map((n) => Math.round(n).toString(16).padStart(2, '0')).join('')}`;
  }

  const readStyle = (node, prop) => getComputedStyle(node).getPropertyValue(prop).trim();

  // いま当たっている値から、記録（前 → 後）を作り直す
  function syncStyle(node) {
    const rec = styled.get(node);
    if (!rec) return;
    const changes = [];
    // 出すのは、自分で変えた項目だけ（文字の大きさを変えると、行の高さや余白もつられて変わるが、それは出さない）
    for (const field of STYLE_FIELDS) {
      if (!rec.set.has(field.prop) || !node.style.getPropertyValue(field.prop)) continue;
      const after = readStyle(node, field.prop);
      if (after !== rec.before[field.prop]) changes.push({ prop: field.prop, label: field.label, before: rec.before[field.prop], after });
    }
    items = items.filter((i) => i !== rec.item);
    if (changes.length) {
      rec.item.changes = changes;
      items.push(rec.item);
    }
  }

  function trackStyle(node) {
    if (!styled.has(node)) {
      const before = {};
      for (const field of STYLE_FIELDS) before[field.prop] = readStyle(node, field.prop);
      styled.set(node, { item: { id: newId(), type: 'style', changes: [], ...metaOf(node) }, attr: node.getAttribute('style'), before, set: new Set() });
    }
    return styled.get(node);
  }

  const setStyleAttr = (node, attr) => {
    if (attr === null) node.removeAttribute('style');
    else node.setAttribute('style', attr);
  };

  // 見た目を、変える前に戻す
  function revertStyle(item) {
    const node = styledEl(item);
    if (!node) {
      items = items.filter((i) => i !== item);
      changed();
      return;
    }
    if (insp && insp.target === node) closeInsp(false);
    const rec = styled.get(node);
    const applied = node.getAttribute('style');
    setStyleAttr(node, rec.attr);
    syncStyle(node);
    pushUndo('元に戻した見た目', () => {
      setStyleAttr(node, applied);
      syncStyle(node);
      changed();
    });
    changed();
  }

  function openInsp(target) {
    closePop(true);
    closeInsp();
    const rec = trackStyle(target);
    const rows = STYLE_FIELDS.map((field) => {
      const now = readStyle(target, field.prop);
      let input = null;
      // 値を変えても、欄は開いた場所から動かさない（打っている途中で入力欄が逃げないように）
      const apply = (value) => {
        rec.set.add(field.prop);
        if (value === '') target.style.removeProperty(field.prop);
        else target.style.setProperty(field.prop, value, 'important');
        syncStyle(target);
        changed();
      };
      if (field.kind === 'px') {
        const n = parseFloat(now);
        input = el('input', { type: 'number', class: 'insp-input', step: '1', placeholder: Number.isFinite(n) ? '' : '自動', 'aria-label': field.label });
        if (Number.isFinite(n)) input.value = String(Math.round(n * 10) / 10);
        input.addEventListener('input', () => apply(input.value === '' ? '' : `${input.value}px`));
      } else if (field.kind === 'weight') {
        input = el('select', { class: 'insp-input', 'aria-label': field.label }, WEIGHTS.map((w) => el('option', { value: w, text: w, selected: w === now })));
        input.addEventListener('change', () => apply(input.value));
      } else {
        input = el('input', { type: 'color', class: 'insp-color', value: toHex(now), 'aria-label': field.label });
        input.addEventListener('input', () => apply(input.value));
      }
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') closeInsp();
        e.stopPropagation();
      });
      return el('label', { class: 'insp-row' }, el('span', { class: 'insp-label', text: field.label }), input);
    });
    const box = el('div', { class: 'pop is-insp', role: 'dialog', 'aria-label': '見た目を変える' },
      el('p', { class: 'pop-title', text: `見た目を変える：${rec.item.tagOpen}` }),
      el('div', { class: 'insp-grid' }, rows),
      el('div', { class: 'pop-foot' },
        el('button', { type: 'button', class: 'link is-danger', text: '元に戻す', onclick: () => revertStyle(rec.item) }),
        el('button', { type: 'button', class: 'link', text: '閉じる', onclick: () => closeInsp() })));
    box.style.width = `${INSP_W}px`;
    popLayer.append(box);
    insp = { target, el: box, startAttr: target.getAttribute('style') };
    if (highlights) {
      const range = document.createRange();
      range.selectNodeContents(target);
      highlights.pending.add(range);
    }
    placeInsp();
  }

  function placeInsp() {
    if (!insp) return;
    const r = docRect(insp.target.getBoundingClientRect());
    const usable = Math.min(docEl.clientWidth, shell.state.room / shell.state.scale);
    const height = insp.el.offsetHeight;
    let top = r.bottom + POP_GAP;
    if (top + height > scrollY + innerHeight - EDGE_GAP) top = Math.max(scrollY + EDGE_GAP, r.top - POP_GAP - height);
    insp.el.style.left = `${Math.max(scrollX + EDGE_GAP, Math.min(r.left, scrollX + usable - INSP_W - EDGE_GAP))}px`;
    insp.el.style.top = `${top}px`;
  }

  // undoable が true で、ひらいてから値が変わっていれば「ひとつ戻す」で戻せるようにする
  function closeInsp(undoable = true) {
    if (!insp) return;
    const { target, el: box, startAttr } = insp;
    insp = null;
    box.remove();
    if (highlights) highlights.pending.clear();
    const applied = target.getAttribute('style');
    if (undoable && applied !== startAttr) {
      pushUndo('見た目', () => {
        setStyleAttr(target, startAttr);
        syncStyle(target);
        changed();
      });
    }
    layoutMarks();
  }

  // ---------- 前に読み込んだときから変わった所を光らせる ----------
  // Claude が直してページが読み込み直されたときに、どこが変わったかを探さなくて済むようにする。
  // 文は「前の読み込みのときに同じ文があったか」で比べる（場所で比べると、1 行足しただけで後ろが全部ずれる）

  let changesShown = false; // この読み込みで「変わった所」の知らせを出したか

  function sourceState() {
    return {
      texts: [...orig.values()].map((o) => o.text),
      images: [...document.images].map((img) => img.getAttribute('src') || ''),
    };
  }

  function showChanges(prev) {
    const left = (list2) => {
      const counts = new Map();
      for (const one of list2) counts.set(one, (counts.get(one) || 0) + 1);
      return counts;
    };
    const texts = left(prev.texts || []);
    const images = left(prev.images || []);
    const take = (counts, key) => {
      const n = counts.get(key) || 0;
      if (n > 0) counts.set(key, n - 1);
      return n > 0;
    };
    const changedNodes = [];
    for (const [unit, o] of orig) if (!take(texts, o.text)) changedNodes.push(unit);
    for (const img of document.images) if (!take(images, img.getAttribute('src') || '')) changedNodes.push(img);
    if (!changedNodes.length) return;
    const boxes = [];
    for (const node of changedNodes) {
      if (node.localName === 'img' || !highlights) {
        const r = docRect(node.getBoundingClientRect());
        const box = el('div', { class: 'changed-box' });
        box.style.left = `${r.left}px`;
        box.style.top = `${r.top}px`;
        box.style.width = `${r.right - r.left}px`;
        box.style.height = `${r.bottom - r.top}px`;
        popLayer.append(box);
        boxes.push(box);
      } else {
        const range = document.createRange();
        range.selectNodeContents(node);
        highlights.changed.add(range);
      }
    }
    const clear = () => {
      if (highlights) highlights.changed.clear();
      for (const box of boxes) box.remove();
    };
    setTimeout(clear, CHANGED_SHOW_MS);
    const first = changedNodes[0];
    changesShown = true;
    showToast(`前に読み込んだときから ${changedNodes.length} か所が変わりました。押すと最初の所へ移ります。`, () => {
      const r = docRect(first.getBoundingClientRect());
      window.scrollTo({ top: Math.max(0, r.top - innerHeight / 3), behavior: 'smooth' });
    }, CHANGED_SHOW_MS);
  }

  // 読み込んだ直後（下書きを当てる前）に呼ぶ。
  // 続けて 2 回読み込み直されたとき（サーバーの起こし直しと、待ち受けのやり直しが重なったとき）は、
  // 2 回目も、1 回目と同じ「前の姿」と比べる。そうしないと、2 回目で光らなくなる
  function compareWithLastLoad() {
    const key = `${SOURCE_KEY}${location.pathname}`;
    const state = sourceState();
    try {
      const saved = JSON.parse(sessionStorage.getItem(key) || 'null');
      const quick = saved && saved.base && Date.now() - saved.at < QUICK_RELOAD_MS;
      const base = saved ? (quick ? saved.base : saved.state || (saved.texts ? saved : null)) : null;
      sessionStorage.setItem(key, JSON.stringify({ state, base, at: Date.now() }));
      if (base) showChanges(base);
    } catch {
      // 保存場所が使えないとき・大きすぎて入らないときは、比べない
    }
  }

  // ---------- ページ全体で受けるマウスとキー ----------
  //   文字の上でクリック           → そこにカーソルが入る（そのまま打てる）
  //   文字の上でなぞる             → 選んだ文字へのダメ出し
  //   図・余白から（または option を押して）ドラッグ → 囲んでダメ出し
  //   リンク・ボタン・入力欄        → ページ本来の動き

  // マウスの位置に文字があるか（文字の近くの余白は「無い」とする）
  function onText(e) {
    if (!(e.target instanceof Element) || e.target.closest('img, svg, video, canvas, picture, iframe')) return false;
    const caret = document.caretRangeFromPoint(e.clientX, e.clientY);
    if (!caret || caret.startContainer.nodeType !== Node.TEXT_NODE) return false;
    const node = caret.startContainer;
    const probe = document.createRange();
    probe.setStart(node, Math.max(0, caret.startOffset - 1));
    probe.setEnd(node, Math.min(node.length, caret.startOffset + 1));
    // 行の文字の終わりより右の余白も、その行の文字として扱う（押すと行末にカーソルが入る）
    const lineEnd = caret.startOffset === node.length && e.target.contains(node);
    return [...probe.getClientRects()].some((r) => e.clientY >= r.top - TEXT_HIT_PAD && e.clientY <= r.bottom + TEXT_HIT_PAD
      && e.clientX >= r.left - TEXT_HIT_PAD && (e.clientX <= r.right + TEXT_HIT_PAD || lineEnd));
  }

  // スクロールバーの上か（ここで押したときは何もしない）
  function onScrollbar(e) {
    const t = e.target;
    if (!(t instanceof Element)) return false;
    if (e.clientX >= docEl.clientWidth || e.clientY >= docEl.clientHeight) return true;
    const r = t.getBoundingClientRect();
    return e.clientX > r.left + t.clientLeft + t.clientWidth || e.clientY > r.top + t.clientTop + t.clientHeight;
  }

  document.addEventListener('mousedown', (e) => {
    if (inHost(e) || e.button !== 0) return;
    if (pop) closePop(true);
    if (insp) closeInsp();
    down = null;
    const target = e.target instanceof Element ? e.target : null;
    if (!target || onScrollbar(e)) return;
    const control = target.closest(CONTROLS);
    if (e.altKey || (!control && !onText(e))) {
      e.preventDefault();
      startDrag(e);
      return;
    }
    if (!control) down = { x: e.clientX, y: e.clientY, clicks: e.detail };
  }, true);

  // ページの上で押し始めたなら、右の欄の上や窓の外で離しても拾う
  window.addEventListener('mouseup', (e) => {
    if (!down || e.button !== 0) return;
    const start = down;
    down = null;
    if (drag) return;
    // なぞって選んだときだけ、ダメ出しの欄を出す。
    // ダブルクリックで言葉を選んだときは出さない（そのまま打って置き換えられるように）
    const dragged = Math.hypot(e.clientX - start.x, e.clientY - start.y) > CLICK_SLOP;
    if (!dragged || start.clicks > 1) return;
    setTimeout(() => {
      if (!pop && !drag) onSelection();
    }, 0);
  }, true);

  // 編集できる状態のページでは、リンクを押してもブラウザが開かないので、こちらで開く
  window.addEventListener('click', (e) => {
    if (inHost(e) || e.defaultPrevented || e.button !== 0 || !(e.target instanceof Element)) return;
    const link = e.target.closest('a[href]');
    const sel = getSelection();
    if (!link || !link.isContentEditable || (sel && !sel.isCollapsed)) return;
    if (/^\s*javascript:/i.test(link.getAttribute('href'))) return;
    if (link.target === '_blank' || e.metaKey || e.ctrlKey) window.open(link.href, '_blank', 'noopener');
    else location.assign(link.href);
  });

  document.addEventListener('keydown', (e) => {
    // 文字を打っていないときの command+Z（Windows は ctrl+Z）は「ひとつ戻す」
    const typing = e.target instanceof Element && e.target.closest('input, textarea, select, [contenteditable]');
    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === 'z' && !typing && !inHost(e) && (undoStack.length || lastEditAt)) {
      e.preventDefault();
      undo();
      return;
    }
    if (e.key === 'Escape' && !composing(e) && drag) stopDrag();
  }, true);

  addEventListener('resize', queueLayout);
  new ResizeObserver(queueLayout).observe(document.body);
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(queueLayout);

  // ---------- 右の欄 ----------
  function setTab(name) {
    tab = name;
    render();
  }

  function setPanel(open) {
    panelOpen = open;
    try {
      localStorage.setItem(PANEL_KEY, open ? 'open' : 'closed');
    } catch {
      // 保存できなくても動きは変えない
    }
    shell.setPanel(open);
    renderScale();
    render();
  }

  function setStatus() {
    statusDot.className = `dot${!online ? ' is-off' : waiting ? ' is-on' : ''}`;
    statusText.textContent = !online ? 'サーバーにつながっていません' : waiting ? 'Claude が待っています' : 'Claude は待っていません';
    renderSend();
    renderOpener();
  }

  function renderOpener() {
    miniDot.className = `dot${!online ? ' is-off' : waiting ? ' is-on' : ''}`;
    miniDot.title = statusText.textContent;
    miniOpen.textContent = items.length ? `開く（${items.length}）` : '開く';
  }

  const otherCount = () => others.reduce((sum, o) => sum + o.count, 0);

  function renderSend() {
    const n = items.length;
    const more = otherCount();
    const ready = n > 0 || more > 0 || note.value.trim() !== '';
    sendButton.disabled = sending || !ready || !online;
    const count = more ? `（${n}件＋ほかのページ ${more}件）` : n ? `（${n}件）` : '';
    sendButton.textContent = sending ? '送っています…' : `Claude に送る${count}`;
    sendHelp.textContent = waiting || !online ? '' : 'いま送ると溜めておき、Claude が待ち受けを始めたときに届けます。';
    sendHelp.hidden = sendHelp.textContent === '';
  }

  const EDIT_MARK = { rewrite: '直', insert: '足', delete: '消' };
  const editDiff = (item) => diffNode(item.type === 'insert' ? '' : item.before, item.type === 'insert' ? item.text : item.type === 'delete' ? '' : item.after);

  // ごみ箱の絵（消すボタン用）
  function trashIcon() {
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', '14');
    svg.setAttribute('height', '14');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(NS, 'path');
    // ふた・取っ手・本体・中の 2 本の線
    path.setAttribute('d', 'M2.5 4.5h11M6 4.5V3h4v1.5M4 4.5l.6 8.5h6.8l.6-8.5M6.7 7v4M9.3 7v4');
    path.setAttribute('fill', 'none');
    path.setAttribute('stroke', 'currentColor');
    path.setAttribute('stroke-width', '1.3');
    path.setAttribute('stroke-linecap', 'round');
    path.setAttribute('stroke-linejoin', 'round');
    svg.append(path);
    return svg;
  }

  // 囲んだ所の画像を、サーバーに撮ってもらう。撮れたら右の欄に出す（撮れなくても、指摘は送れる）
  async function requestPreview(item) {
    try {
      await api('POST', 'preview', {
        id: item.id, path: location.pathname + location.search,
        item: { rect: item.rect, scrollY: item.scrollY, view: item.view },
      });
      if (!items.includes(item)) return;
      item.preview = true;
      changed();
    } catch {
      // 画像は出さずに、文字だけの行のままにする
    }
  }

  function itemRow(item, number) {
    const body = el('div', { class: 'item-body is-jump', onclick: () => jumpTo(item) });
    if (item.crumb) body.append(el('p', { class: 'crumb', text: item.crumb }));
    let action = null;
    if (EDIT_MARK[item.type]) {
      body.append(editDiff(item));
      action = el('button', { type: 'button', class: 'link', text: item.stale ? '消す' : item.type === 'insert' ? '取り消す' : '元に戻す', onclick: () => revertItem(item) });
    } else {
      // 文字を選んだものは選んだ文字、囲んだものは囲んだ所の画像で、どこの話かを示す
      if (item.type === 'text') body.append(el('p', { class: 'quote is-text', text: `「${clip(oneLine(item.quote), 60)}」` }));
      else if (item.preview) {
        body.append(el('img', {
          class: 'shot', alt: '囲んだ範囲',
          src: `/__fb/api/preview?id=${encodeURIComponent(item.id)}&t=${encodeURIComponent(TOKEN)}`,
          // 撮っておいた画像が無くなっていたら、撮り直す
          onerror: () => {
            item.preview = false;
            requestPreview(item);
          },
        }));
      } else body.append(el('p', { class: 'quote is-region', text: '囲んだ範囲' }));
      body.append(el('p', { class: 'comment', text: item.comment }));
      action = el('div', { class: 'item-actions' },
        el('button', { type: 'button', class: 'link', text: '直す', onclick: () => {
          jumpTo(item);
          openPop(item, false);
        } }),
        el('button', { type: 'button', class: 'icon-btn', title: '消す', 'aria-label': 'このダメ出しを消す', onclick: () => removeItem(item) }, trashIcon()));
    }
    if (item.stale) body.append(el('p', { class: 'stale', text: 'ページが変わったため、場所を示せません。指摘はそのまま送れます。' }));
    return el('li', { class: 'item' },
      number ? el('span', { class: 'num', text: String(number) }) : el('span', { class: 'num is-edit', text: EDIT_MARK[item.type] }),
      body, action);
  }

  const styleLines = (item) => el('ul', { class: 'style-lines' },
    item.changes.map((c) => el('li', {}, `${c.label} `, el('del', { text: c.before }), ' → ', el('ins', { text: c.after }))));

  function renderNow() {
    const ns = notes();
    const rs = rewrites();
    const ss = styles();
    if (!ns.length && !rs.length && !ss.length && !others.length) {
      list.append(el('p', { class: 'empty', text: 'まだありません。' }));
      return;
    }
    if (ns.length) {
      list.append(el('h2', { class: 'group' }, 'ダメ出し', el('span', { class: 'group-count', text: `${ns.length} 件` })),
        el('ol', { class: 'items' }, ns.map((item, i) => itemRow(item, i + 1))));
    }
    if (rs.length) {
      list.append(el('h2', { class: 'group' }, '文章の直し', el('span', { class: 'group-count', text: `${rs.length} 件` })),
        el('ol', { class: 'items' }, rs.map((item) => itemRow(item, 0))));
    }
    if (ss.length) {
      list.append(el('h2', { class: 'group' }, '見た目の直し', el('span', { class: 'group-count', text: `${ss.length} 件` })),
        el('ol', { class: 'items' }, ss.map((item) => el('li', { class: 'item' },
          el('span', { class: 'num is-edit', text: '見' }),
          el('div', { class: 'item-body is-jump', onclick: () => jumpTo(item) },
            item.crumb ? el('p', { class: 'crumb', text: item.crumb }) : null,
            el('p', { class: 'quote', text: item.tagOpen }), styleLines(item)),
          el('button', { type: 'button', class: 'link', text: '元に戻す', onclick: () => revertStyle(item) })))));
    }
    if (others.length) {
      // ほかのページに溜めてある分。送るときに一緒に送られる。押すとそのページへ移る
      list.append(el('h2', { class: 'group' }, 'ほかのページ', el('span', { class: 'group-count', text: `${otherCount()} 件` })),
        el('ol', { class: 'items' }, others.map((o) => el('li', { class: 'item' },
          el('span', { class: 'num is-past', text: String(o.count) }),
          el('div', { class: 'item-body is-jump', onclick: () => location.assign(o.path) }, el('p', { class: 'comment', text: o.page })),
          null))));
    }
  }

  // ---------- Markdown を画面の部品にする（Claude が書いた「どう直したか」用） ----------
  // 見出し・箇条書き・番号つきの箇条書き・太字・コード・リンク・段落だけを扱う。
  // 文字列を HTML として流し込まず、要素を 1 つずつ作る
  function mdInline(text) {
    const out = [];
    for (const part of text.split(/(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\([^)\s]+\))/g)) {
      if (!part) continue;
      const link = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(part);
      if (part.startsWith('`')) out.push(el('code', { text: part.slice(1, -1) }));
      else if (part.startsWith('**')) out.push(el('strong', { text: part.slice(2, -2) }));
      else if (link && /^(https?:|\/|\.|#)/.test(link[2])) out.push(el('a', { href: link[2], target: '_blank', rel: 'noopener', text: link[1] }));
      else out.push(document.createTextNode(link ? link[1] : part));
    }
    return out;
  }

  function mdBlock(markdown) {
    const box = el('div', { class: 'md' });
    let listEl = null;
    let para = [];
    let code = null;
    const flush = () => {
      if (para.length) box.append(el('p', {}, para.flatMap((line, i) => (i ? [el('br'), ...mdInline(line)] : mdInline(line)))));
      para = [];
    };
    for (const line of markdown.split('\n')) {
      if (/^\s*```/.test(line)) {
        if (code) {
          box.append(el('pre', { text: code.join('\n') }));
          code = null;
        } else {
          flush();
          listEl = null;
          code = [];
        }
        continue;
      }
      if (code) {
        code.push(line);
        continue;
      }
      const heading = /^#{1,6}\s+(.*)$/.exec(line);
      const bullet = /^\s*[-*・]\s+(.*)$/.exec(line);
      const numbered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
      if (!line.trim()) {
        flush();
        listEl = null;
      } else if (heading) {
        flush();
        listEl = null;
        box.append(el('p', { class: 'md-head' }, mdInline(heading[1])));
      } else if (bullet || numbered) {
        flush();
        const tag = bullet ? 'ul' : 'ol';
        if (!listEl || listEl.localName !== tag) {
          listEl = el(tag);
          box.append(listEl);
        }
        listEl.append(el('li', {}, mdInline((bullet || numbered)[1])));
      } else if (listEl && /^\s+\S/.test(line)) {
        // 字下げした続きの行は、直前の項目につなげる
        listEl.lastElementChild.append(el('br'), ...mdInline(line.trim()));
      } else {
        listEl = null;
        para.push(line.trim());
      }
    }
    if (code) box.append(el('pre', { text: code.join('\n') }));
    flush();
    return box;
  }

  const shortTime = (stamp) => String(stamp || '').slice(5, 16).replace('-', '/');
  const openRounds = new Set(); // ひらいている回（送信の番号）
  let roundsTouched = false; // 使う人が自分で開け閉めしたか

  // これまでの送信を、回ごとの折りたたみで出す。中に、送った中身と、Claude がどう直したかを入れる
  function renderPast() {
    if (!history.length) {
      list.append(el('p', { class: 'empty', text: 'まだ送信していません。' }));
      return;
    }
    // 何も触っていないあいだは、いちばん新しい回だけをひらいておく
    if (!roundsTouched) {
      openRounds.clear();
      openRounds.add(history[0].id);
    }
    for (const sub of history) {
      const rows = sub.items.map((item) => {
        const body = el('div', { class: 'item-body' });
        if (item.crumb) body.append(el('p', { class: 'crumb', text: item.crumb }));
        if (EDIT_MARK[item.type]) body.append(editDiff(item));
        else if (item.type === 'style') body.append(el('p', { class: 'quote', text: item.tagOpen }), styleLines(item));
        else {
          body.append(el('p', { class: `quote is-${item.type}`, text: item.type === 'text' ? `「${clip(oneLine(item.quote), 60)}」` : '囲んだ範囲' }));
          if (item.image) {
            body.append(el('img', {
              class: 'shot', alt: '囲んだ範囲の画像', loading: 'lazy',
              src: `/__fb/api/shot?f=${encodeURIComponent(item.image)}&t=${encodeURIComponent(TOKEN)}`,
            }));
          }
          body.append(el('p', { class: 'comment', text: item.comment }));
        }
        const mark = item.type === 'style' ? '見' : EDIT_MARK[item.type];
        return el('li', { class: 'item' }, el('span', { class: `num is-past${mark ? ' is-edit' : ''}`, text: mark || String(item.n) }), body);
      });
      const round = el('details', { class: 'round', open: openRounds.has(sub.id) },
        el('summary', { class: 'round-head' },
          el('span', { class: 'round-n', text: `${sub.round} 回目` }),
          el('span', { class: 'round-at', text: `${shortTime(sub.sentAt)}・${sub.items.length} 件` }),
          el('span', { class: `round-state${sub.answer ? ' is-done' : ''}`, text: sub.answer ? '直しあり' : '' })),
        // 先に「どう直したか」、その下に送った中身
        sub.answer ? el('div', { class: 'answer' },
          el('p', { class: 'answer-label' }, 'Claude の直し', el('span', { class: 'group-count', text: shortTime(sub.answer.at) })),
          mdBlock(sub.answer.markdown)) : null,
        sub.note ? el('p', { class: 'sent-note', text: sub.note }) : null,
        rows.length ? el('ol', { class: 'items' }, rows) : null);
      round.addEventListener('toggle', () => {
        roundsTouched = true;
        if (round.open) openRounds.add(sub.id);
        else openRounds.delete(sub.id);
      });
      list.append(round);
    }
  }

  function render() {
    panel.hidden = !panelOpen;
    opener.hidden = panelOpen;
    tabNow.classList.toggle('is-on', tab === 'now');
    tabPast.classList.toggle('is-on', tab === 'past');
    tabNow.setAttribute('aria-selected', String(tab === 'now'));
    tabPast.setAttribute('aria-selected', String(tab === 'past'));
    tabNow.textContent = items.length ? `今回（${items.length}）` : '今回';
    const keep = list.scrollTop;
    list.replaceChildren();
    if (tab === 'now') renderNow();
    else renderPast();
    list.scrollTop = keep;
    footer.hidden = tab !== 'now';
    renderSend();
    renderOpener();
    layoutMarks();
  }

  // ページの上から下への順に並べる（番号の丸・右の欄・届く文章が同じ順になる）
  function sortByPlace() {
    const place = new Map(items.map((item) => {
      const r = rectOfItem(item);
      return [item, r ? [r.top, r.left] : [Infinity, 0]];
    }));
    items.sort((a, b) => place.get(a)[0] - place.get(b)[0] || place.get(a)[1] - place.get(b)[1]);
  }

  let saveTimer = 0;
  function saveDrafts(leaving = false) {
    clearTimeout(saveTimer);
    saveTimer = 0;
    // ページを離れるときは、離れたあとも送り切れる形で送る
    fetch(`/__fb/api/drafts?page=${encodeURIComponent(currentPage)}`, {
      method: 'PUT', keepalive: leaving, cache: 'no-store',
      headers: { 'x-fb-token': TOKEN, 'content-type': 'application/json' },
      body: JSON.stringify({ items, path: location.pathname + location.search, url: location.href }),
    }).catch(() => {});
  }

  function changed() {
    sortByPlace();
    render();
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => saveDrafts(), DRAFT_SAVE_MS);
  }

  let toastTimer = 0;
  function showToast(text, onClick = null, ms = TOAST_MS) {
    toast.textContent = text;
    toast.onclick = onClick;
    toast.classList.toggle('is-link', Boolean(onClick));
    toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast.hidden = true;
    }, ms);
  }

  // ---------- 送る ----------
  async function send() {
    if (sending) return;
    closePop(true);
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
    const payload = {
      path: location.pathname + location.search, url: location.href,
      viewport: { w: docEl.clientWidth, h: innerHeight },
      note: note.value,
      items: [...notes(), ...rewrites(), ...styles()].map(({ afterParts, html, cls, inside, noAnchor, media, raw, start, stale, preview, id, ...rest }) => (
        rest.type === 'region' && preview ? { ...rest, pid: id } : rest)),
    };
    if (!payload.items.length && !payload.note.trim() && !otherCount()) return;
    sending = true;
    renderSend();
    try {
      const result = await api('POST', 'submit', payload);
      // 送ったあとの姿を、次の「打つ前の姿」にする
      items = [];
      ranges.clear();
      snapshot();
      markEdits(new Set());
      styled.clear();
      undoStack.length = 0;
      lastEditAt = 0;
      renderUndo();
      note.value = '';
      const fresh = await api('GET', 'state');
      history = fresh.history;
      others = fresh.others || [];
      tab = 'past';
      showToast(`${result.delivered ? 'Claude に送りました。' : '溜めました。Claude が待ち受けを始めると届きます。'}${result.shotNote ? ` ${result.shotNote}` : ''}`);
    } catch (e) {
      showToast(`送れませんでした（${e.message}）。もう一度押してください。`);
    } finally {
      sending = false;
      render();
    }
  }

  // ---------- 読み込みと、サーバーとの定期的なやりとり ----------
  function restore(drafts) {
    if (insp) closeInsp(false);
    styled.clear();
    snapshot();
    compareWithLastLoad();
    ranges.clear();
    undoStack.length = 0;
    lastEditAt = 0;
    const find = (path) => {
      try {
        return path ? document.querySelector(path) : null;
      } catch {
        return null;
      }
    };
    // 先に全部の場所を探してから当てる（当てると、あとの場所の数え方がずれるため）
    const plans = drafts.filter((d) => EDIT_MARK[d.type]).map((item) => {
      const node = item.noAnchor ? null : find(item.path);
      const o = node && orig.get(node);
      let ok = false;
      if (item.type === 'rewrite') ok = Boolean(o && o.text === item.before && Array.isArray(item.afterParts));
      else if (item.type === 'insert') ok = Boolean(item.noAnchor || o) && /^[a-z][a-z0-9]*$/.test(item.tag || '');
      else ok = Boolean(!item.media && o && o.text === item.before);
      return { item, node, ok };
    });
    for (const { item, node, ok } of plans) {
      item.stale = !ok;
      if (!ok) {
        staleEdits.push(item);
      } else if (item.type === 'rewrite') {
        touch(node);
        applyParts(node, item.afterParts);
        itemOf.set(node, item);
      } else if (item.type === 'insert') {
        const unit = document.createElement(item.tag);
        if (item.cls) unit.className = item.cls;
        unit.innerHTML = item.html || '';
        if (!node) document.body.prepend(unit);
        else if (item.inside) node.append(unit);
        else {
          // 同じ文の下に続けて書き足したものは、足した順に並べる
          let ref = node;
          while (ref.nextElementSibling && added.has(ref.nextElementSibling)) ref = ref.nextElementSibling;
          ref.after(unit);
        }
        added.add(unit);
        itemOf.set(unit, item);
      } else {
        touch(node);
        removed.set(node, { node, parent: node.parentNode, next: node.nextSibling });
        node.remove();
        itemOf.set(node, item);
      }
    }
    observer.takeRecords();
    // ダメ出しの場所は、書き換えを当てたあとの文章から探し直す
    items = [];
    const index = drafts.some((d) => d.type === 'text') ? textIndex() : null;
    for (const item of drafts) {
      if (item.type === 'text') {
        const range = reanchor(item, index);
        if (range) ranges.set(item.id, range);
        item.stale = !range;
        items.push(item);
      } else if (item.type === 'region') {
        items.push(item);
        if (!item.preview) requestPreview(item);
      } else if (item.type === 'style') {
        // 見た目の値は、同じ要素が見つかれば当て直す
        const node = find(item.path);
        item.stale = !node;
        if (node) {
          const rec = trackStyle(node);
          rec.item = item;
          for (const c of item.changes || []) {
            rec.set.add(c.prop);
            rec.before[c.prop] = c.before;
            node.style.setProperty(c.prop, c.after, 'important');
          }
        }
        items.push(item);
      }
    }
    recompute();
    renderUndo();
    sortByPlace();
  }

  async function load() {
    try {
      const state = await api('GET', 'state');
      online = true;
      waiting = state.waiting;
      reloadSeen = state.reload;
      history = state.history;
      others = state.others || [];
      restore(state.drafts);
    } catch {
      online = false;
    }
    setStatus();
    render();
  }

  async function poll() {
    if (location.pathname !== currentPage) {
      // 画面遷移なしでアドレスが変わるサイトでは、ページごとに溜め直す
      currentPage = location.pathname;
      closePop(false);
      await load();
      return;
    }
    try {
      const status = await api('GET', 'status');
      online = true;
      waiting = status.waiting;
      if (reloadSeen === null) reloadSeen = status.reload;
      else if (status.reload !== reloadSeen && !pop && Date.now() - lastEditAt > TYPING_QUIET_MS) {
        // Claude が直して待ち受けを始め直した合図。直した中身を読み込む
        try {
          sessionStorage.setItem(RELOADED_KEY, '1');
        } catch {
          // 保存できなければ、知らせを出さずに読み込み直す
        }
        location.reload();
        return;
      }
    } catch {
      online = false;
    }
    setStatus();
  }

  enableEditing();
  shell.setPanel(panelOpen);
  renderScale();
  shell.hooks.onLayout = renderScale; // 窓の大きさが変わったときにも、縮尺の表示を直す
  renderUndo();
  load().then(() => {
    try {
      if (sessionStorage.getItem(RELOADED_KEY)) {
        sessionStorage.removeItem(RELOADED_KEY);
        // 変わった所の知らせを出しているときは、そちらを残す
        if (!changesShown) showToast('Claude が待ち受けを始めたので、ページを読み込み直しました。');
        if (history[0] && history[0].answer && !items.length) setTab('past');
      }
    } catch {
      // 知らせは出さない
    }
  });
  setInterval(poll, POLL_MS);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) poll();
  });
  addEventListener('pagehide', () => {
    // まだ保存していない下書きがあれば、離れる前に保存する
    if (saveTimer || recomputeTimer) {
      clearTimeout(recomputeTimer);
      recompute();
      saveDrafts(true);
    }
    navigator.sendBeacon(`/__fb/api/bye?page=${encodeURIComponent(location.pathname)}&t=${encodeURIComponent(TOKEN)}`);
  });
})();
