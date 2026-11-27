#!/usr/bin/env node
// ===========================================================
// html-fb: HTML への指摘をブラウザで書き、待ち受けている Claude Code に届ける
//
//   html-fb <HTML ファイル>                 ファイルを Chrome で開き、送信されるまで待つ
//   html-fb http://localhost:8789/path     開発中のサイトを中継して開き、送信されるまで待つ
//   html-fb reply <履歴ファイル>            どう直したか（Markdown）を履歴に記録する
//   html-fb status                         動いているサーバーの一覧
//   html-fb stop                           サーバーを全部止める
//
// 仕組み:
//   1. 対象ごとにサーバーを1つ裏で動かす（ファイルは git の最上位フォルダごと、サイトは中継先ごと）
//   2. サーバーは HTML に lib/overlay.js を差し込んで返す
//   3. このコマンドはサーバーにつないだまま待ち、ページの「Claude に送る」で指摘が届いたら
//      標準出力に書いて終わる。Claude Code はこのコマンドを裏で走らせておく
//
// 外のパッケージは使わない。Node 22 以上（WebSocket が要る）。
// ===========================================================
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const ASSET_DIR = path.join(path.dirname(SELF), 'lib');
// サーバーの番号・下書き・まだ届けていない分の置き場（どのプロジェクトで使っても同じ場所）
const STATE_DIR = process.env.HTML_FB_STATE || path.join(os.homedir(), '.html-fb', 'state');
// 送信の履歴は、見ているプロジェクトの中の .html-fb/history/ に置く（環境変数 HTML_FB_HISTORY で変えられる）
const HISTORY_SUBDIR = path.join('.html-fb', 'history');
// 出力に書く、このコマンドの呼び方
const INVOKE = path.basename(process.argv[1] || '') === 'html-fb' ? 'html-fb' : `node "${SELF}"`;

const PORT_BASE = 47800;
const PORT_SPAN = 200;
const PORT_TRIES = 20;
const TAB_ALIVE_MS = 75_000; // 隠れたタブは Chrome が通信を1分に1回まで絞るので、それより長く取る
const DAEMON_START_MS = 8_000;
const TAB_RECONNECT_MS = 2_600; // ページは 2 秒おきにサーバーへ問い合わせる
const IDLE_EXIT_MS = 6 * 60 * 60 * 1000;
const IDLE_CHECK_MS = 10 * 60 * 1000;
const BODY_LIMIT = 5 * 1024 * 1024;
const HISTORY_SHOWN = 50;
const REPLY_MAX = 20_000;
const SLUG_MAX_BYTES = 150;
const SHOT_PADDING = 8;
const SHOT_SETTLE_MS = 450;
const SHOT_LOAD_MS = 20_000;
const CHROME_START_MS = 15_000;
const SHOT_UA_MARK = 'html-fb-shot/';
const VIEW_PREFIX = '/__fb/view'; // 外側のページ（欄＋枠）の番地の頭
const CHROME_PATHS = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
];
const MIME = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif', '.ico': 'image/x-icon',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8', '.xml': 'application/xml',
};

class UsageError extends Error {}

// ---------- 小さい道具 ----------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha1 = (s) => crypto.createHash('sha1').update(s).digest('hex');
const pad2 = (n) => String(n).padStart(2, '0');

function localStamp(d = new Date()) {
  return {
    id: `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`,
    text: `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`,
  };
}

function readJsonFile(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonFile(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, file);
}

export function isLocalHost(hostname) {
  const h = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.endsWith('.localhost');
}

// URL のパス（%エンコードつき）を、比べられる形の文字列にする
export function decodePage(raw) {
  let p = String(raw || '/');
  try {
    p = decodeURIComponent(p);
  } catch {
    // 壊れた % はそのまま使う
  }
  return p.normalize('NFC');
}

export function scopeMatches(scope, page) {
  if (!scope || typeof scope.path !== 'string') return false;
  const base = scope.path.normalize('NFC');
  return scope.prefix ? page.startsWith(base) : page === base;
}

// 履歴のファイル名。ファイルは最上位フォルダからのパス、サイトは「ホスト-ポート＋パス」
export function slugFor(cfg, page) {
  let base;
  if (cfg.kind === 'file') {
    base = page.replace(/^\/+/, '');
  } else {
    const host = new URL(cfg.upstream).host.replace(/[:[\]]+/g, '-');
    base = `${host}${page === '/' ? '/_top' : page}`;
  }
  let slug = base.replace(/\/+$/, '').replace(/\/+/g, '__').replace(/[\\:*?"<>|\s]+/g, '_');
  if (!slug) slug = '_top';
  if (Buffer.byteLength(slug) > SLUG_MAX_BYTES) {
    // 長すぎる名前は、頭を切って元のパスのハッシュを付ける
    const chars = [...slug];
    let tail = '';
    while (chars.length && Buffer.byteLength(chars[chars.length - 1] + tail) <= SLUG_MAX_BYTES - 10) {
      tail = chars.pop() + tail;
    }
    slug = `${sha1(base).slice(0, 8)}_${tail}`;
  }
  return slug;
}

// Claude のデスクトップアプリの中のブラウザか（使う人が見ている Chrome と区別する）
export function isAppBrowser(userAgent) {
  return /\b(Claude|Electron)\//.test(String(userAgent || ''));
}

// 履歴のファイルを読む。1 行が 1 回の送信で、「直した内容」の行は、その送信に付けて返す。
// 返すのは古い順。round は何回目の送信か
export function loadHistory(file) {
  let lines = [];
  try {
    lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  } catch {
    return [];
  }
  const subs = [];
  const byId = new Map();
  for (const line of lines) {
    let rec = null;
    try {
      rec = JSON.parse(line);
    } catch {
      continue; // 壊れた行は飛ばす
    }
    if (rec && typeof rec.reply === 'string') {
      const sub = byId.get(rec.reply);
      if (sub) sub.answer = { at: String(rec.repliedAt || ''), markdown: String(rec.markdown || '') };
    } else if (rec && Array.isArray(rec.items)) {
      rec.round = subs.length + 1;
      subs.push(rec);
      byId.set(rec.id, rec);
    }
  }
  return subs;
}

// CSP に nonce があれば、差し込む script にも同じものを付ける
export function cspNonce(header) {
  const m = /'nonce-([^']+)'/.exec(Array.isArray(header) ? header.join(';') : String(header || ''));
  return m ? m[1] : '';
}

// HTML の </body> の直前に指摘の画面のスクリプトを差し込む。
// 文字コードを壊さないよう、バイト列のまま（latin1 として）扱う
export function injectOverlay(buf, token, nonce = '') {
  const tag = `<script src="/__fb/overlay.js" data-fb-token="${token}"${nonce ? ` nonce="${nonce}"` : ''} defer></script>`;
  const html = buf.toString('latin1');
  const at = html.toLowerCase().lastIndexOf('</body>');
  const out = at >= 0 ? html.slice(0, at) + tag + html.slice(at) : html + tag;
  return Buffer.from(out, 'latin1');
}

function gitTop(dir) {
  try {
    const out = execFileSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { stdio: ['ignore', 'pipe', 'ignore'] });
    return fs.realpathSync(out.toString().trim());
  } catch {
    return null;
  }
}

// CSP から「枠に入れるな」の指定（frame-ancestors）だけを外す
export function allowFraming(csp) {
  return String(csp).split(';').filter((part) => !/^\s*frame-ancestors\b/i.test(part)).join(';');
}

// 対象（ファイルか URL）を、サーバーの設定と最初に開くパスに直す
export function resolveTarget(arg) {
  if (/^https?:\/\//i.test(arg)) {
    const u = new URL(arg);
    // 開くのは、このパソコンで動いているサイトだけ。公開中のサイトは、直しても画面が変わらないので扱わない
    if (u.protocol !== 'http:') throw new UsageError('開発中のサイトは http:// のアドレスだけ開けます。');
    if (!isLocalHost(u.hostname)) throw new UsageError(`このパソコンで動いているサイト（localhost）だけ開けます: ${u.hostname}`);
    const here = gitTop(process.cwd()) || process.cwd();
    return {
      kind: 'proxy', upstream: u.origin, history: path.join(here, HISTORY_SUBDIR), startPath: u.pathname + u.search,
      scope: { path: '/', prefix: true }, label: arg, key: sha1(`proxy\n${u.origin}`).slice(0, 12),
    };
  }
  let abs = path.resolve(arg);
  if (!fs.existsSync(abs)) throw new UsageError(`ファイルが見つかりません: ${arg}`);
  abs = fs.realpathSync(abs);
  if (fs.statSync(abs).isDirectory()) abs = path.join(abs, 'index.html');
  if (!fs.existsSync(abs) || !/\.html?$/i.test(abs)) throw new UsageError(`HTML ファイルを渡してください: ${arg}`);
  const root = gitTop(path.dirname(abs)) || path.dirname(abs);
  const parts = path.relative(root, abs).split(path.sep);
  return {
    kind: 'file', root, history: path.join(root, HISTORY_SUBDIR), file: abs, startPath: '/' + parts.map(encodeURIComponent).join('/'),
    scope: { path: ('/' + parts.join('/')).normalize('NFC'), prefix: false },
    label: path.relative(process.cwd(), abs) || abs, key: sha1(`file\n${root}`).slice(0, 12),
  };
}

// ---------- 画像（囲んだ範囲の切り抜き） ----------

function findChrome() {
  if (process.env.HTML_FB_CHROME) return process.env.HTML_FB_CHROME;
  return CHROME_PATHS.find((p) => fs.existsSync(p)) || null;
}

function connectCdp(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let seq = 0;
    const pending = new Map();
    const listeners = [];
    const cdp = {
      send(method, params = {}, sessionId) {
        const id = ++seq;
        ws.send(JSON.stringify({ id, method, params, sessionId }));
        return new Promise((ok, ng) => pending.set(id, { ok, ng }));
      },
      // イベントを1回だけ待つ。時間切れは null を返す（撮影は続ける）
      once(method, sessionId, ms) {
        return new Promise((ok) => {
          const entry = { method, sessionId, ok };
          listeners.push(entry);
          setTimeout(() => {
            const i = listeners.indexOf(entry);
            if (i >= 0) listeners.splice(i, 1);
            ok(null);
          }, ms);
        });
      },
      close() {
        try {
          ws.close();
        } catch {
          // もう閉じている
        }
      },
    };
    ws.onopen = () => resolve(cdp);
    ws.onerror = () => reject(new Error('Chrome につながりませんでした'));
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        if (!p) return;
        if (msg.error) p.ng(new Error(msg.error.message));
        else p.ok(msg.result);
        return;
      }
      for (const entry of [...listeners]) {
        if (entry.method === msg.method && (!entry.sessionId || entry.sessionId === msg.sessionId)) {
          listeners.splice(listeners.indexOf(entry), 1);
          entry.ok(msg.params || {});
        }
      }
    };
  });
}

// 同じ URL を画面を出さない Chrome で開き直し、囲んだ範囲を切り抜いて保存する。
// pages: [{ url, shots: [{ rect:{x,y,w,h}, scrollY, file, view:{w,h} }] }]
// view は、囲んだときの画面の幅と高さ。幅が違うと並びが変わるので、幅ごとにページを開き直して撮る
async function captureRegions({ pages, nonce }) {
  const chrome = findChrome();
  if (!chrome) throw new Error('Chrome が見つかりません');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'html-fb-shot-'));
  const proc = spawn(chrome, [
    '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--hide-scrollbars', '--mute-audio', 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  let cdp = null;
  try {
    const wsUrl = await new Promise((ok, ng) => {
      let seen = '';
      const timer = setTimeout(() => ng(new Error('Chrome の起動を待ちきれませんでした')), CHROME_START_MS);
      proc.stderr.on('data', (d) => {
        seen += d;
        const m = /DevTools listening on (ws:\/\/\S+)/.exec(seen);
        if (m) {
          clearTimeout(timer);
          ok(m[1]);
        }
      });
      proc.on('exit', () => {
        clearTimeout(timer);
        ng(new Error('Chrome が起動しませんでした'));
      });
    });
    cdp = await connectCdp(wsUrl);
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    const { userAgent } = await cdp.send('Browser.getVersion');
    await cdp.send('Emulation.setUserAgentOverride', {
      userAgent: `${userAgent.replace('HeadlessChrome', 'Chrome')} ${SHOT_UA_MARK}${nonce}`,
    }, sessionId);
    await cdp.send('Page.enable', {}, sessionId);
    for (const page of pages) {
      const byView = new Map();
      for (const shot of page.shots) {
        const key = `${shot.view.w}x${shot.view.h}`;
        if (!byView.has(key)) byView.set(key, []);
        byView.get(key).push(shot);
      }
      for (const group of byView.values()) {
        await cdp.send('Emulation.setDeviceMetricsOverride', {
          width: group[0].view.w, height: group[0].view.h, deviceScaleFactor: 1, mobile: false,
        }, sessionId);
        const loaded = cdp.once('Page.loadEventFired', sessionId, SHOT_LOAD_MS);
        await cdp.send('Page.navigate', { url: page.url }, sessionId);
        await loaded;
        await cdp.send('Runtime.evaluate', { expression: 'document.fonts.ready.then(() => true)', awaitPromise: true }, sessionId);
        for (const shot of group) {
          // 囲んだときと同じ位置まで送ってから撮る（送らないと出てこない要素があるため）
          await cdp.send('Runtime.evaluate', { expression: `window.scrollTo(0, ${Math.round(shot.scrollY)})` }, sessionId);
          await sleep(SHOT_SETTLE_MS);
          const x = Math.max(0, shot.rect.x - SHOT_PADDING);
          const y = Math.max(0, shot.rect.y - SHOT_PADDING);
          const { data } = await cdp.send('Page.captureScreenshot', {
            format: 'png', captureBeyondViewport: true,
            clip: { x, y, width: shot.rect.w + SHOT_PADDING * 2, height: shot.rect.h + SHOT_PADDING * 2, scale: 1 },
          }, sessionId);
          fs.mkdirSync(path.dirname(shot.file), { recursive: true });
          fs.writeFileSync(shot.file, Buffer.from(data, 'base64'));
        }
      }
    }
  } finally {
    if (cdp) cdp.close();
    proc.kill('SIGKILL');
    await sleep(150);
    fs.rmSync(profile, { recursive: true, force: true });
  }
}

// ---------- サーバー ----------

const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
const num = (v) => (Number.isFinite(v) ? Math.round(v) : 0);

// ページから届いた指摘を、決まった欄だけにして受け取る
function cleanItem(raw) {
  const base = { type: raw.type, crumb: str(raw.crumb, 200), path: str(raw.path, 400), tagOpen: str(raw.tagOpen, 240) };
  if (raw.type === 'text') {
    return {
      ...base, quote: str(raw.quote, 2000), before: str(raw.before, 80), after: str(raw.after, 80),
      wrap: str(raw.wrap, 240), comment: str(raw.comment, 4000),
    };
  }
  if (raw.type === 'region') {
    const r = raw.rect || {};
    const v = raw.view || {};
    return {
      ...base, rect: { x: num(r.x), y: num(r.y), w: num(r.w), h: num(r.h) }, scrollY: num(raw.scrollY),
      ...(num(v.w) > 0 && num(v.h) > 0 ? { view: { w: num(v.w), h: num(v.h) } } : {}),
      texts: str(raw.texts, 600), images: (Array.isArray(raw.images) ? raw.images : []).slice(0, 8).map((s) => str(s, 300)),
      comment: str(raw.comment, 4000),
    };
  }
  if (raw.type === 'rewrite') {
    return { ...base, before: str(raw.before, 8000), after: str(raw.after, 8000) };
  }
  if (raw.type === 'insert') {
    // base の path・tagOpen は「この下に足す」元の要素のもの
    const tag = /^[a-z][a-z0-9]*$/.test(String(raw.tag)) ? raw.tag : 'p';
    return { ...base, tag, afterText: str(raw.afterText, 200), text: str(raw.text, 8000) };
  }
  if (raw.type === 'delete') {
    return { ...base, before: str(raw.before, 8000) };
  }
  if (raw.type === 'style') {
    // 見た目の値をその場で変えたもの。変えた項目ごとに、前の値と後の値
    const changes = (Array.isArray(raw.changes) ? raw.changes : []).slice(0, 24)
      .map((c) => ({ prop: str(c && c.prop, 40), label: str(c && c.label, 40), before: str(c && c.before, 120), after: str(c && c.after, 120) }))
      .filter((c) => /^[a-z-]+$/.test(c.prop) && c.before !== c.after);
    return changes.length ? { ...base, changes } : null;
  }
  return null;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > BODY_LIMIT) {
        reject(new Error('送信が大きすぎます'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch {
        reject(new Error('JSON として読めません'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}

function sendText(res, status, text) {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
  res.end(text);
}

async function runDaemon(cfg) {
  const historyDir = process.env.HTML_FB_HISTORY || cfg.history || path.join(process.cwd(), HISTORY_SUBDIR);
  // 合い言葉はサーバーを起動し直しても同じものを使う（開いたままのタブがつながり直せるように）
  const tokenFile = path.join(STATE_DIR, `${cfg.key}.token`);
  let token = '';
  try {
    token = fs.readFileSync(tokenFile, 'utf8').trim();
  } catch {
    token = '';
  }
  if (!/^[0-9a-f]{36}$/.test(token)) {
    token = crypto.randomBytes(18).toString('hex');
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.writeFileSync(tokenFile, token, { mode: 0o600 });
  }
  const draftsFile = path.join(STATE_DIR, `${cfg.key}.drafts.json`);
  const queueFile = path.join(STATE_DIR, `${cfg.key}.queue.json`);
  // 囲んだ範囲の画像を、送る前に右の欄へ出すための置き場（送るときは、ここから履歴へ移す）
  const previewDir = path.join(STATE_DIR, `${cfg.key}.previews`);
  const previewFile = (id) => (/^[a-z0-9]{6,40}$/.test(String(id)) ? path.join(previewDir, `${id}.png`) : null);
  let previewChain = Promise.resolve(); // 画像は 1 枚ずつ順に撮る
  const stateFile = path.join(STATE_DIR, `${cfg.key}.json`);
  const drafts = readJsonFile(draftsFile, {});
  let queue = readJsonFile(queueFile, []);
  const waiters = new Set(); // { scope, res }
  const tabs = new Map(); // ページ → 最後に通信が来た時刻（どのブラウザでも）
  const userTabs = new Map(); // ページ → 最後に通信が来た時刻（Claude のアプリの中のブラウザを除く）
  const reloadSeq = new Map(); // ページ → 再読み込みの合図の番号
  const shotCookies = new Map(); // 撮影の合い言葉 → そのとき使う Cookie
  const sentPages = new Map(); // 待つ範囲 → 前の回に一緒に届けたページ
  let lastActive = Date.now();
  let port = 0;
  // 再読み込みの合図。起動のたびに頭が変わるので、起動し直したあとも前の合図と区別できる
  const boot = Date.now().toString(36);
  const reloadMark = (page) => `${boot}:${reloadSeq.get(page) || 0}`;

  const historyFile = (page) => path.join(historyDir, `${slugFor(cfg, page)}.jsonl`);
  const readHistory = (page) => loadHistory(historyFile(page)).slice(-HISTORY_SHOWN).reverse();
  const seen = (req, page) => {
    tabs.set(page, Date.now());
    if (!isAppBrowser(req.headers['user-agent'])) userTabs.set(page, Date.now());
  };
  // このページで待っているコマンドがあるか。ほかのページに溜めた分があり、そのページで待っているコマンドがあれば、
  // ここから送っても一緒に届くので「待っている」とする
  // 待っているコマンドが 1 つだけなら、どのページから送ってもそこへ届ける（届け先に迷いが無いため）
  const isWaiting = (page) => waiters.size === 1 || [...waiters].some((w) => scopeMatches(w.scope, page)
    || Object.entries(drafts).some(([other, entry]) => (draftOf(entry).items || []).length > 0 && scopeMatches(w.scope, other)));
  const tabOpen = (scope) => {
    const now = Date.now();
    // Claude が自分の確認に使うアプリの中のブラウザは数えない（それを「開いている」とみなすと、使う人の Chrome が開かない）
    return [...userTabs].some(([page, seen]) => now - seen < TAB_ALIVE_MS && scopeMatches(scope, page));
  };
  const shotNonce = (req) => {
    const ua = String(req.headers['user-agent'] || '');
    const at = ua.indexOf(SHOT_UA_MARK);
    return at >= 0 ? ua.slice(at + SHOT_UA_MARK.length).trim() : '';
  };
  const hostOk = (req) => {
    const h = String(req.headers.host || '').toLowerCase();
    return h === `localhost:${port}` || h === `127.0.0.1:${port}` || h === `[::1]:${port}`;
  };

  // 待っているコマンドがいれば渡し、いなければ溜める
  // 下書きの置き方（古い形は、指摘の並びだけ）
  const draftOf = (entry) => (Array.isArray(entry) ? { items: entry } : entry || { items: [] });

  // 待っているコマンドがいれば渡し、いなければ溜める。via は、送信を押したページ
  function deliver(subs, via) {
    // 送信を押したページで待っているコマンドを先に探し、無ければ、一緒に送る分のどれかのページで待っているコマンドに渡す
    const waiter = [...waiters].find((w) => scopeMatches(w.scope, via))
      || [...waiters].find((w) => subs.some((sub) => scopeMatches(w.scope, sub.page)))
      || (waiters.size === 1 ? [...waiters][0] : null);
    if (!waiter) {
      queue.push(...subs);
      writeJsonFile(queueFile, queue);
      return false;
    }
    waiters.delete(waiter);
    // 次に同じコマンドが走ったとき、一緒に送ったページも読み込み直させるために覚える
    sentPages.set(JSON.stringify(waiter.scope), new Set([via, ...subs.map((sub) => sub.page)]));
    sendJson(waiter.res, 200, { submissions: subs });
    return true;
  }

  // 1 ページぶんの指摘から、送信の記録を作る。撮る画像があれば shotPages に足す
  function buildSub({ page, pagePath, url, note, rawItems, viewport, via, stamp, shotPages }) {
    const slug = slugFor(cfg, page);
    // pid は、送る前に撮っておいた画像の名前（あれば、撮り直さずにそれを使う）
    const pairs = rawItems.map((raw) => [cleanItem(raw), raw && raw.pid]).filter(([item]) => item);
    const items = pairs.map(([item]) => item);
    // 番号は種類ごとに振る（ダメ出しはページ上の番号の丸と同じ数になる）
    const counts = { note: 0, rewrite: 0, insert: 0, delete: 0, style: 0 };
    const shots = [];
    pairs.forEach(([item, pid]) => {
      const kind = item.type in counts ? item.type : 'note';
      item.n = ++counts[kind];
      if (item.type === 'region' && item.rect.w > 0 && item.rect.h > 0) {
        item.image = `${slug}/${stamp.id}-${item.n}.png`;
        const file = path.join(historyDir, item.image);
        const ready = previewFile(pid);
        if (ready && fs.existsSync(ready)) {
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.renameSync(ready, file);
        } else shots.push({ rect: item.rect, scrollY: item.scrollY, view: item.view || viewport, file, item });
      }
    });
    if (shots.length) shotPages.push({ url: `http://localhost:${port}${pagePath}`, shots });
    return {
      id: stamp.id, sentAt: stamp.text, round: loadHistory(historyFile(page)).length + 1, page, via, url, viewport, note, items,
      ...(cfg.kind === 'file' ? { source: path.join(cfg.root, page) } : { upstream: cfg.upstream }),
      history: historyFile(page),
    };
  }

  async function handleSubmit(req, res) {
    const body = await readBody(req);
    const page = decodePage(String(body.path || '/').split('?')[0]);
    const pagePath = String(body.path || '/');
    if (!pagePath.startsWith('/')) return sendJson(res, 400, { error: 'パスが読めません' });
    const viewport = { w: Math.max(320, num(body.viewport?.w) || 1280), h: Math.max(320, num(body.viewport?.h) || 800) };
    const sets = [{
      page, pagePath, url: str(body.url, 2000), note: str(body.note, 4000).trim(), viewport,
      rawItems: Array.isArray(body.items) ? body.items : [],
    }];
    // ほかのページに溜めてある分も、一緒に送る
    for (const [other, entry] of Object.entries(drafts)) {
      const draft = draftOf(entry);
      if (other === page || !Array.isArray(draft.items) || !draft.items.length) continue;
      const otherPath = typeof draft.path === 'string' && draft.path.startsWith('/') ? draft.path : encodeURI(other);
      sets.push({ page: other, pagePath: otherPath, url: str(draft.url, 2000), note: '', viewport, rawItems: draft.items });
    }
    const stamp = localStamp();
    const shotPages = [];
    const subs = sets.map((set) => buildSub({ ...set, via: page, stamp, shotPages })).filter((sub) => sub.items.length || sub.note);
    if (!subs.length) return sendJson(res, 400, { error: '送るものがありません' });

    let shotNote = '';
    if (shotPages.length) {
      const nonce = crypto.randomBytes(8).toString('hex');
      shotCookies.set(nonce, req.headers.cookie || '');
      try {
        await captureRegions({ pages: shotPages, nonce });
      } catch (e) {
        shotNote = `囲んだ範囲の画像は撮れませんでした（${e.message}）`;
        for (const one of shotPages) for (const shot of one.shots) delete shot.item.image;
        subs[0].shotNote = shotNote;
      } finally {
        shotCookies.delete(nonce);
      }
    }

    fs.mkdirSync(historyDir, { recursive: true });
    for (const sub of subs) {
      fs.appendFileSync(sub.history, JSON.stringify(sub) + '\n');
      delete drafts[sub.page];
    }
    writeJsonFile(draftsFile, drafts);
    const delivered = deliver(subs, page);
    return sendJson(res, 200, { ok: true, delivered, id: stamp.id, pages: subs.length, shotNote });
  }

  async function handleApi(req, res, url) {
    const name = url.pathname.slice('/__fb/api/'.length);
    const given = req.headers['x-fb-token'] || url.searchParams.get('t') || '';
    if (given !== token) return sendJson(res, 403, { error: '合い言葉が違います' });
    const page = decodePage(url.searchParams.get('page') || '/');
    lastActive = Date.now();

    if (req.method === 'GET' && name === 'ping') return sendJson(res, 200, { ok: true, key: cfg.key, pid: process.pid });
    if (req.method === 'GET' && name === 'status') {
      seen(req, page);
      return sendJson(res, 200, { waiting: isWaiting(page), reload: reloadMark(page) });
    }
    if (req.method === 'GET' && name === 'state') {
      seen(req, page);
      // others は、ほかのページに溜めてある分（送るときに一緒に送られる）
      const others = Object.entries(drafts)
        .map(([other, entry]) => ({ page: other, path: draftOf(entry).path || encodeURI(other), count: (draftOf(entry).items || []).length }))
        .filter((o) => o.page !== page && o.count > 0);
      return sendJson(res, 200, {
        drafts: draftOf(drafts[page]).items || [], others, history: readHistory(page),
        waiting: isWaiting(page), reload: reloadMark(page),
      });
    }
    if (req.method === 'POST' && name === 'bye') {
      if (isAppBrowser(req.headers['user-agent'])) tabs.delete(page);
      else userTabs.delete(page);
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === 'PUT' && name === 'drafts') {
      const body = await readBody(req);
      if (Array.isArray(body.items) && body.items.length) drafts[page] = { items: body.items, path: str(body.path, 2000), url: str(body.url, 2000) };
      else delete drafts[page];
      writeJsonFile(draftsFile, drafts);
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === 'POST' && name === 'submit') return handleSubmit(req, res);
    if (req.method === 'GET' && name === 'shot') {
      const file = path.resolve(historyDir, url.searchParams.get('f') || '');
      if (!file.startsWith(historyDir + path.sep) || !file.endsWith('.png') || !fs.existsSync(file)) return sendText(res, 404, '画像がありません');
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'max-age=3600' });
      return fs.createReadStream(file).pipe(res);
    }
    // 囲んだ範囲を、送る前に撮っておく（右の欄に、どこを囲んだかを画像で出すため）
    if (req.method === 'POST' && name === 'preview') {
      const body = await readBody(req);
      const item = cleanItem({ ...body.item, type: 'region' });
      const file = previewFile(body.id);
      const pagePath = String(body.path || '/');
      if (!item || !file || !pagePath.startsWith('/') || !item.view || item.rect.w <= 0 || item.rect.h <= 0) return sendJson(res, 400, { error: '撮る範囲が読めません' });
      const nonce = crypto.randomBytes(8).toString('hex');
      shotCookies.set(nonce, req.headers.cookie || '');
      const job = previewChain.then(() => captureRegions({
        pages: [{ url: `http://localhost:${port}${pagePath}`, shots: [{ rect: item.rect, scrollY: item.scrollY, view: item.view, file }] }], nonce,
      }));
      previewChain = job.catch(() => {});
      try {
        await job;
        return sendJson(res, 200, { ok: true });
      } catch (e) {
        return sendJson(res, 500, { error: e.message });
      } finally {
        shotCookies.delete(nonce);
      }
    }
    if (req.method === 'GET' && name === 'preview') {
      const file = previewFile(url.searchParams.get('id'));
      if (!file || !fs.existsSync(file)) return sendText(res, 404, '画像がありません');
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
      return fs.createReadStream(file).pipe(res);
    }
    // ここから下はコマンドが使う
    if (req.method === 'POST' && name === 'hello') {
      const body = await readBody(req);
      // 前の回に一緒に届けたページも、このコマンドの相手として扱う
      const together = sentPages.get(JSON.stringify(body.scope)) || new Set();
      // open は「使う人のブラウザで開いているか」。false なら、コマンドが Chrome を開く
      const open = tabOpen(body.scope) || [...together].some((p) => tabOpen({ path: p, prefix: false }));
      // 開いているタブ（アプリの中のブラウザも含む）に、直した中身を読み込み直させる
      for (const p of tabs.keys()) {
        if (scopeMatches(body.scope, p) || together.has(p)) reloadSeq.set(p, (reloadSeq.get(p) || 0) + 1);
      }
      const elsewhere = [...new Set(queue.filter((s) => !scopeMatches(body.scope, s.via || s.page)).map((s) => s.page))];
      return sendJson(res, 200, { tabOpen: open, queuedElsewhere: elsewhere });
    }
    if (req.method === 'GET' && name === 'wait') {
      let scope = null;
      try {
        scope = JSON.parse(url.searchParams.get('scope') || '');
      } catch {
        return sendJson(res, 400, { error: '待つ範囲が読めません' });
      }
      // 一緒に送られた分（同じ id・同じ via）は、どれか 1 つが当てはまれば、まとめて渡す
      const batch = (s) => `${s.id}|${s.via || s.page}`;
      const hit = new Set(queue.filter((s) => scopeMatches(scope, s.via || s.page) || scopeMatches(scope, s.page)).map(batch));
      const ready = queue.filter((s) => hit.has(batch(s)));
      if (ready.length) {
        queue = queue.filter((s) => !ready.includes(s));
        writeJsonFile(queueFile, queue);
        return sendJson(res, 200, { submissions: ready });
      }
      const waiter = { scope, res };
      waiters.add(waiter);
      // コマンドが止められたら、待っている人の一覧から外す
      res.on('close', () => waiters.delete(waiter));
      return undefined;
    }
    if (req.method === 'POST' && name === 'stop') {
      sendJson(res, 200, { ok: true });
      setTimeout(() => shutdown(), 50);
      return undefined;
    }
    return sendJson(res, 404, { error: 'そのあて先はありません' });
  }

  // 外側のページ。左に元のページを入れた枠、右に指摘の欄を並べる（中身は shell.js が作る）
  function sendShell(res) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end('<!doctype html><html lang="ja"><head><meta charset="utf-8"><title>html-fb</title>'
      + '<link rel="stylesheet" href="/__fb/shell.css"></head>'
      + '<body><div id="stage"></div><script src="/__fb/shell.js"></script></body></html>');
  }

  function serveAsset(res, name) {
    const file = path.join(ASSET_DIR, name);
    if (!['overlay.js', 'overlay.css', 'shell.js', 'shell.css'].includes(name) || !fs.existsSync(file)) return sendText(res, 404, 'ありません');
    res.writeHead(200, { 'content-type': MIME[path.extname(name)], 'cache-control': 'no-store' });
    return res.end(fs.readFileSync(file));
  }

  // 最上位フォルダの外へ出るパスは返さない
  const inRoot = (file) => file === cfg.root || file.startsWith(cfg.root + path.sep);

  function findFile(rel, req) {
    const direct = path.join(cfg.root, rel);
    if (inRoot(direct) && fs.existsSync(direct)) return direct;
    // 「/css/style.css」のような書き方は、開いているページのフォルダから上へ順に探す
    let refDir = null;
    try {
      refDir = path.dirname(path.join(cfg.root, decodePage(new URL(req.headers.referer).pathname)));
    } catch {
      return null;
    }
    while (refDir && inRoot(refDir)) {
      const candidate = path.join(refDir, rel);
      if (inRoot(candidate) && fs.existsSync(candidate)) return candidate;
      if (refDir === cfg.root) break;
      refDir = path.dirname(refDir);
    }
    return null;
  }

  function serveFile(req, res, url) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendText(res, 405, 'このサーバーは読むだけです');
    let rel = '';
    try {
      rel = decodeURIComponent(url.pathname);
    } catch {
      return sendText(res, 400, 'パスが読めません');
    }
    let file = findFile(rel, req);
    if (file && fs.statSync(file).isDirectory()) {
      if (!url.pathname.endsWith('/')) {
        res.writeHead(302, { location: url.pathname + '/' + url.search });
        return res.end();
      }
      file = path.join(file, 'index.html');
      if (!fs.existsSync(file)) file = null;
    }
    if (!file) return sendText(res, 404, `ファイルがありません: ${rel}`);
    const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
    const headers = { 'content-type': type, 'cache-control': 'no-store' };
    if (type.startsWith('text/html') && !shotNonce(req)) {
      const buf = injectOverlay(fs.readFileSync(file), token);
      res.writeHead(200, { ...headers, 'content-length': buf.length });
      return res.end(req.method === 'HEAD' ? undefined : buf);
    }
    res.writeHead(200, { ...headers, 'content-length': fs.statSync(file).size });
    if (req.method === 'HEAD') return res.end();
    return fs.createReadStream(file).pipe(res);
  }

  // 中継先へ送るヘッダ。あて先と出どころを中継先のものに書き換える
  function upstreamHeaders(req, up) {
    const self = `http://${req.headers.host}`;
    const headers = { ...req.headers, host: up.host, 'accept-encoding': 'identity' };
    for (const h of ['origin', 'referer']) {
      if (typeof headers[h] === 'string') headers[h] = headers[h].replace(self, up.origin);
    }
    const nonce = shotNonce(req);
    if (nonce) {
      // 撮影用の Chrome には、送信した人のログイン状態を渡す
      const cookie = shotCookies.get(nonce);
      if (cookie) headers.cookie = cookie;
      else delete headers.cookie;
      headers['user-agent'] = String(headers['user-agent']).split(` ${SHOT_UA_MARK}`)[0];
    }
    return headers;
  }

  function proxy(req, res) {
    const up = new URL(cfg.upstream);
    const self = `http://${req.headers.host}`;
    // 中継したページが、この番地に自分の裏方（Service Worker）を住まわせないようにする
    if (req.headers['service-worker']) return sendText(res, 404, '中継では使えません');
    const preq = http.request({
      hostname: up.hostname, port: up.port || 80, method: req.method, path: req.url, headers: upstreamHeaders(req, up),
    }, (pres) => {
      const headers = { ...pres.headers };
      if (typeof headers.location === 'string') headers.location = headers.location.replace(up.origin, self);
      // 元のページを枠の中に入れて出すので、「枠に入れるな」の指定は外す
      delete headers['x-frame-options'];
      if (typeof headers['content-security-policy'] === 'string') headers['content-security-policy'] = allowFraming(headers['content-security-policy']);
      const isHtml = /text\/html/i.test(String(headers['content-type'] || ''));
      if (!isHtml || shotNonce(req) || req.method === 'HEAD') {
        res.writeHead(pres.statusCode, headers);
        pres.pipe(res);
        return;
      }
      const chunks = [];
      pres.on('data', (c) => chunks.push(c));
      pres.on('end', () => {
        let buf = Buffer.concat(chunks);
        const enc = String(headers['content-encoding'] || 'identity').toLowerCase();
        try {
          if (enc === 'gzip') buf = zlib.gunzipSync(buf);
          else if (enc === 'br') buf = zlib.brotliDecompressSync(buf);
          else if (enc === 'deflate') buf = zlib.inflateSync(buf);
          else if (enc !== 'identity') throw new Error('読めない圧縮');
          delete headers['content-encoding'];
          buf = injectOverlay(buf, token, cspNonce(headers['content-security-policy']));
        } catch {
          // 展開できないときは、差し込まずにそのまま返す
          buf = Buffer.concat(chunks);
        }
        delete headers['transfer-encoding'];
        headers['content-length'] = buf.length;
        res.writeHead(pres.statusCode, headers);
        res.end(buf);
      });
    });
    preq.on('error', (e) => {
      if (res.headersSent) return res.destroy();
      return sendText(res, 502, `開発中のサイト（${cfg.upstream}）につながりません。サーバーが動いているか確かめてください。\n${e.message}`);
    });
    req.pipe(preq);
  }

  // 自動の再読み込みなどが使う WebSocket は、中身を見ずにそのまま通す
  function tunnel(req, socket, head) {
    if (cfg.kind !== 'proxy' || !hostOk(req)) return socket.destroy();
    const up = new URL(cfg.upstream);
    const headers = upstreamHeaders(req, up);
    delete headers['accept-encoding'];
    const upstream = net.connect(Number(up.port || 80), up.hostname, () => {
      const lines = [`${req.method} ${req.url} HTTP/1.1`];
      for (const [k, v] of Object.entries(headers)) {
        for (const one of Array.isArray(v) ? v : [v]) lines.push(`${k}: ${one}`);
      }
      upstream.write(lines.join('\r\n') + '\r\n\r\n');
      if (head?.length) upstream.write(head);
      socket.pipe(upstream).pipe(socket);
    });
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
    return undefined;
  }

  async function handler(req, res) {
    try {
      if (!hostOk(req)) return sendText(res, 403, 'このアドレスからは開けません');
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname.startsWith('/__fb/api/')) return await handleApi(req, res, url);
      if (url.pathname === VIEW_PREFIX || url.pathname.startsWith(`${VIEW_PREFIX}/`)) return sendShell(res);
      if (url.pathname.startsWith('/__fb/')) return serveAsset(res, url.pathname.slice('/__fb/'.length));
      lastActive = Date.now();
      return cfg.kind === 'file' ? serveFile(req, res, url) : proxy(req, res);
    } catch (e) {
      if (!res.headersSent) return sendJson(res, 500, { error: e.message });
      return res.destroy();
    }
  }

  const servers = [];
  function shutdown() {
    try {
      const st = readJsonFile(stateFile, null);
      if (st && st.pid === process.pid) fs.rmSync(stateFile, { force: true });
    } finally {
      process.exit(0);
    }
  }

  // 空いている番号を探して待ち受ける
  const first = PORT_BASE + (parseInt(cfg.key.slice(0, 6), 16) % PORT_SPAN);
  for (let i = 0; i < PORT_TRIES && !port; i++) {
    const candidate = first + i;
    const server = http.createServer(handler);
    server.requestTimeout = 0;
    server.on('upgrade', tunnel);
    try {
      await new Promise((ok, ng) => {
        server.once('error', ng);
        server.listen(candidate, '127.0.0.1', ok);
      });
      port = candidate;
      servers.push(server);
    } catch (e) {
      if (e.code !== 'EADDRINUSE') throw e;
    }
  }
  if (!port) throw new Error('空いているポートが見つかりません');
  // localhost が IPv6 に解決されたときのために ::1 でも待つ（使えない環境では飛ばす）
  const v6 = http.createServer(handler);
  v6.requestTimeout = 0;
  v6.on('upgrade', tunnel);
  v6.once('error', () => {});
  v6.listen(port, '::1');

  writeJsonFile(stateFile, {
    pid: process.pid, port, token, key: cfg.key, kind: cfg.kind,
    target: cfg.kind === 'file' ? cfg.root : cfg.upstream, startedAt: localStamp().text,
  });
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  setInterval(() => {
    if (!waiters.size && Date.now() - lastActive > IDLE_EXIT_MS) shutdown();
  }, IDLE_CHECK_MS).unref();
}

// ---------- コマンド側 ----------

function call(st, method, name, body, query = '') {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request({
      hostname: '127.0.0.1', port: st.port, method, path: `/__fb/api/${name}${query}`,
      headers: {
        host: `localhost:${st.port}`, 'x-fb-token': st.token,
        ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try {
          const json = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (res.statusCode >= 400) reject(new Error(json.error || `HTTP ${res.statusCode}`));
          else resolve(json);
        } catch {
          reject(new Error('サーバーの返事が読めません'));
        }
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(data || undefined);
  });
}

async function alive(st) {
  if (!st || !st.port || !st.token) return false;
  try {
    const r = await call(st, 'GET', 'ping');
    return r.ok === true && r.key === st.key;
  } catch {
    return false;
  }
}

async function ensureDaemon(target) {
  const stateFile = path.join(STATE_DIR, `${target.key}.json`);
  const current = readJsonFile(stateFile, null);
  if (await alive(current)) return { ...current, fresh: false };
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.rmSync(stateFile, { force: true });
  const log = fs.openSync(path.join(STATE_DIR, `${target.key}.log`), 'a');
  const cfg = { key: target.key, kind: target.kind, root: target.root, upstream: target.upstream, history: target.history };
  spawn(process.execPath, [SELF, '--daemon', JSON.stringify(cfg)], { detached: true, stdio: ['ignore', log, log] }).unref();
  fs.closeSync(log);
  const until = Date.now() + DAEMON_START_MS;
  while (Date.now() < until) {
    await sleep(120);
    const st = readJsonFile(stateFile, null);
    if (await alive(st)) return { ...st, fresh: true };
  }
  throw new Error(`サーバーを起動できませんでした。記録: ${path.join(STATE_DIR, `${target.key}.log`)}`);
}

function openInBrowser(url) {
  const tries = process.platform === 'darwin'
    ? [['open', ['-a', process.env.HTML_FB_BROWSER || 'Google Chrome', url]], ['open', [url]]]
    : [['xdg-open', [url]]];
  for (const [cmd, args] of tries) {
    try {
      execFileSync(cmd, args, { stdio: 'ignore' });
      return true;
    } catch {
      // 次の開き方を試す
    }
  }
  return false;
}

const indent = (text, pad = '    ') => String(text).split('\n').map((l) => pad + l).join('\n');

// 届いた指摘を、Claude が読む文章にする
export function formatSubmissions(subs, { historyDir = '', cwd = process.cwd() } = {}) {
  const rel = (p) => {
    const r = path.relative(cwd, p);
    return r && !r.startsWith('..') ? r : p;
  };
  const out = [];
  for (const sub of subs) {
    const count = (types) => sub.items.filter((i) => types.includes(i.type)).length;
    out.push(`HTML への指摘が届きました（ダメ出し ${count(['text', 'region'])}件・書き換え ${count(['rewrite'])}件・書き足し ${count(['insert'])}件・削除 ${count(['delete'])}件・見た目 ${count(['style'])}件）`);
    out.push(`対象: ${sub.source ? rel(sub.source) : `${sub.upstream}${sub.page}`}`);
    out.push(`開いていた URL: ${sub.url}`);
    out.push(`送信: ${sub.sentAt}${sub.round ? `（${sub.round} 回目）` : ''} ／ 画面の幅 ${sub.viewport.w}px`);
    out.push(`履歴: ${rel(sub.history)}`);
    if (sub.shotNote) out.push(`⚠ ${sub.shotNote}`);
    if (sub.note) out.push('', '全体へのひとこと:', indent(sub.note));
    for (const item of sub.items) {
      out.push('');
      if (item.type === 'text') {
        out.push(`[ダメ出し ${item.n}・文字]`);
        if (item.crumb) out.push(`  場所: ${item.crumb}`);
        out.push(`  選んだ文字: 「${item.quote}」`);
        if (item.before || item.after) out.push(`  前後: ${item.before}【${item.quote}】${item.after}`);
        out.push(`  要素: ${item.tagOpen || item.path}`);
        if (item.wrap) out.push(`  文字を包むタグ: ${item.wrap}`);
        out.push('  指摘:', indent(item.comment));
      } else if (item.type === 'region') {
        out.push(`[ダメ出し ${item.n}・囲んだ範囲]`);
        if (item.crumb) out.push(`  場所: ${item.crumb}`);
        // 画像は履歴のファイルと同じフォルダにある
        if (item.image) out.push(`  画像: ${path.join(sub.history ? path.dirname(sub.history) : historyDir, item.image)}（Read で開く）`);
        out.push(`  範囲: 左 ${item.rect.x}・上 ${item.rect.y}・幅 ${item.rect.w}・高さ ${item.rect.h}（px。ページの左上から${item.view ? `。画面の幅 ${item.view.w}px のとき` : ''}）`);
        if (item.texts) out.push(`  中の文字: ${item.texts}`);
        if (item.images?.length) out.push(`  中の画像: ${item.images.join(' ／ ')}`);
        out.push(`  要素: ${item.tagOpen || item.path}`);
        out.push('  指摘:', indent(item.comment));
      } else if (item.type === 'rewrite') {
        out.push(`[書き換え ${item.n}]`);
        if (item.crumb) out.push(`  場所: ${item.crumb}`);
        out.push(`  要素: ${item.tagOpen || item.path}`);
        out.push('  前:', indent(item.before), '  後:', indent(item.after));
      } else if (item.type === 'insert') {
        out.push(`[書き足し ${item.n}]`);
        if (item.crumb) out.push(`  場所: ${item.crumb}`);
        out.push(item.afterText || item.tagOpen ? `  この要素の下に足す: ${item.tagOpen || item.path}「${item.afterText}」` : '  ページの先頭に足す');
        out.push(`  足すタグ: <${item.tag}>`);
        out.push('  足す文:', indent(item.text));
      } else if (item.type === 'delete') {
        out.push(`[削除 ${item.n}]`);
        if (item.crumb) out.push(`  場所: ${item.crumb}`);
        out.push(`  要素: ${item.tagOpen || item.path}`);
        out.push('  消したもの:', indent(item.before));
      } else if (item.type === 'style') {
        out.push(`[見た目 ${item.n}]`);
        if (item.crumb) out.push(`  場所: ${item.crumb}`);
        out.push(`  要素: ${item.tagOpen || item.path}`);
        for (const c of item.changes) out.push(`  ${c.label || c.prop}（${c.prop}）: ${c.before} → ${c.after}`);
      }
    }
    out.push('', '---');
  }
  out.push(
    '届いたあとにやること:',
    '- 書き換え・書き足し・削除は、ページの上で行われたとおりにソースへ反映する（文は打たれたまま使う）',
    '- 見た目の値は、その要素にその場で当てられた値。ソースでは、その要素に効いている CSS の決まりを直す（要素に style を書き足さない）',
    '- 囲んだ範囲の画像は、同じ URL を別の Chrome で開き直して撮ったもの。開閉などの操作のあとの状態は写らない',
    '- 直し終えたら、どう直したかを Markdown で記録する（ページの「これまでの送信」に、回ごとに出る）。',
    '  ダメ出し・書き換え・書き足し・削除ごとに 1 行ずつ書き、直さなかったものは理由を書く:',
    ...subs.flatMap((sub) => [
      `    ${INVOKE} reply "${rel(sub.history)}" --id ${sub.id} <<'EOF'`,
      '    - ダメ出し 1: （どう直したか）',
      '    EOF',
    ]),
    '- そのあと、同じコマンドをもう一度走らせる（開いているタブが読み込み直される）',
    '',
  );
  return out.join('\n');
}

async function cmdOpenAndWait(arg, opts) {
  const target = resolveTarget(arg);
  let st = await ensureDaemon(target);
  // 起動し直した直後は、開いたままのタブがつながり直すのを少し待つ（同じページを二重に開かないため）
  if (st.fresh) await sleep(TAB_RECONNECT_MS);
  const hello = await call(st, 'POST', 'hello', { scope: target.scope });
  const url = `http://localhost:${st.port}${VIEW_PREFIX}${target.startPath}`;
  if (!hello.tabOpen && !opts.noOpen) openInBrowser(url);
  process.stderr.write(`${hello.tabOpen ? '開いているタブを読み込み直します' : '開きました'}: ${url}\n`);
  if (hello.queuedElsewhere?.length) {
    process.stderr.write(`ほかのページに、まだ届けていない指摘があります: ${hello.queuedElsewhere.join('、')}\n`);
  }
  process.stderr.write('ページの「Claude に送る」が押されるまで待ちます。\n');
  if (opts.timeout) setTimeout(() => {
    process.stderr.write('待つ時間が切れました。\n');
    process.exit(3);
  }, opts.timeout * 1000).unref();

  const query = `?scope=${encodeURIComponent(JSON.stringify(target.scope))}`;
  for (let fails = 0; fails < 3;) {
    try {
      const got = await call(st, 'GET', 'wait', null, query);
      if (got.submissions?.length) {
        process.stdout.write(formatSubmissions(got.submissions));
        return;
      }
    } catch {
      // サーバーが落ちていたら起こし直して待ち直す
      fails += 1;
      await sleep(500);
      st = await ensureDaemon(target);
    }
  }
  throw new Error('サーバーにつながらなくなりました。');
}

// 直した内容（Markdown）を、送信の履歴に書き足す
function cmdReply(arg, opts) {
  if (!arg) throw new UsageError('使い方: html-fb reply <履歴ファイル> [--id 送信の番号] < 直した内容.md');
  const file = path.resolve(arg);
  if (!file.endsWith('.jsonl') || !fs.existsSync(file)) throw new UsageError(`履歴ファイルが見つかりません: ${arg}`);
  const subs = loadHistory(file);
  const target = opts.id ? subs.find((s) => s.id === opts.id) : subs[subs.length - 1];
  if (!target) throw new UsageError(opts.id ? `その番号の送信はありません: ${opts.id}` : 'この履歴には、まだ送信がありません。');
  const markdown = fs.readFileSync(opts.file || 0, 'utf8').trim();
  if (!markdown) throw new UsageError('直した内容が空です。標準入力か --file で渡してください。');
  fs.appendFileSync(file, JSON.stringify({ reply: target.id, repliedAt: localStamp().text, markdown: markdown.slice(0, REPLY_MAX) }) + '\n');
  process.stdout.write(`${target.round} 回目（${target.sentAt}）の送信に、直した内容を記録しました。\n`);
}

function listStates() {
  let names = [];
  try {
    names = fs.readdirSync(STATE_DIR).filter((n) => /^[0-9a-f]{12}\.json$/.test(n));
  } catch {
    return [];
  }
  return names.map((n) => readJsonFile(path.join(STATE_DIR, n), null)).filter(Boolean);
}

async function cmdStatus() {
  let shown = 0;
  for (const st of listStates()) {
    if (!(await alive(st))) continue;
    shown += 1;
    process.stdout.write(`http://localhost:${st.port}/  ←  ${st.target}（${st.startedAt} から）\n`);
  }
  if (!shown) process.stdout.write('動いているサーバーはありません。\n');
}

async function cmdStop() {
  let stopped = 0;
  for (const st of listStates()) {
    if (!(await alive(st))) continue;
    await call(st, 'POST', 'stop').catch(() => {});
    stopped += 1;
  }
  process.stdout.write(`${stopped} 個止めました。\n`);
}

const USAGE = `使い方:
  html-fb <HTML ファイル>               ファイルを開いて、指摘が送られるまで待つ
  html-fb http://localhost:8789/path   開発中のサイトを開いて、指摘が送られるまで待つ
  html-fb reply <履歴ファイル>           どう直したか（Markdown）を標準入力から受け取り、履歴に記録する
  html-fb status                       動いているサーバーの一覧
  html-fb stop                         サーバーを全部止める
オプション:
  --no-open        ブラウザを開かない
  --timeout <秒>   この秒数だけ待って、届かなければ終了コード 3 で終わる
  --id <番号>      reply で、どの送信に付けるか（省くと最後の送信）
  --file <パス>    reply で、標準入力の代わりに読むファイル
`;

async function main(argv) {
  if (argv[0] === '--daemon') {
    await runDaemon(JSON.parse(argv[1]));
    return;
  }
  const opts = { noOpen: false, timeout: 0, help: false, id: '', file: '' };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--no-open') opts.noOpen = true;
    else if (argv[i] === '--timeout') opts.timeout = Number(argv[++i]) || 0;
    else if (argv[i] === '--id') opts.id = String(argv[++i] || '');
    else if (argv[i] === '--file') opts.file = String(argv[++i] || '');
    else if (argv[i] === '-h' || argv[i] === '--help') opts.help = true;
    else rest.push(argv[i]);
  }
  if (rest[0] === 'reply' && !opts.help) {
    cmdReply(rest[1], opts);
    return;
  }
  if (opts.help || rest.length !== 1) {
    process.stderr.write(USAGE);
    process.exit(opts.help || !rest.length ? 0 : 2);
  }
  if (Number(process.versions.node.split('.')[0]) < 22) throw new UsageError('Node 22 以上で動かしてください。');
  if (rest[0] === 'status') await cmdStatus();
  else if (rest[0] === 'stop') await cmdStop();
  else await cmdOpenAndWait(rest[0], opts);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === SELF) {
  main(process.argv.slice(2)).catch((e) => {
    process.stderr.write(`${e instanceof UsageError ? '' : 'エラー: '}${e.message}\n`);
    process.exit(e instanceof UsageError ? 2 : 1);
  });
}
