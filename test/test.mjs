// html-fb.mjs の、サーバーを起動しなくても確かめられる部分の試験
//   node --test
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  allowFraming, cspNonce, decodePage, formatSubmissions, injectOverlay, isAppBrowser, isLocalHost, loadHistory, resolveTarget, scopeMatches, slugFor,
} from '../html-fb.mjs';

test('このパソコンのアドレスだけを中継先として通す', () => {
  for (const ok of ['localhost', '127.0.0.1', '[::1]', 'app.localhost', 'LOCALHOST']) assert.equal(isLocalHost(ok), true, ok);
  for (const ng of ['example.com', 'localhost.example.com', '192.168.0.2', '127.0.0.1.example.com']) assert.equal(isLocalHost(ng), false, ng);
});

test('ページのパスは % を戻し、合成済みの形にそろえる', () => {
  assert.equal(decodePage('/%E6%89%8B%E9%A0%86%20a.html'), '/手順 a.html');
  // 濁点が分かれた形（Mac のファイル名に多い）も同じ文字列になる
  assert.equal(decodePage(encodeURIComponent('/ガイド.html')), '/ガイド.html');
  assert.equal(decodePage('/100%.html'), '/100%.html');
});

test('待つ範囲: ファイルは同じページだけ、サイトは全ページ', () => {
  assert.equal(scopeMatches({ path: '/a/b.html', prefix: false }, '/a/b.html'), true);
  assert.equal(scopeMatches({ path: '/a/b.html', prefix: false }, '/a/c.html'), false);
  assert.equal(scopeMatches({ path: '/', prefix: true }, '/admin/pages'), true);
  assert.equal(scopeMatches(null, '/'), false);
});

test('履歴のファイル名は、どのページのものか読める形にする', () => {
  const file = { kind: 'file', root: '/x' };
  assert.equal(slugFor(file, '/HP制作/A様/06_デモ/v1 a.html'), 'HP制作__A様__06_デモ__v1_a.html');
  const proxy = { kind: 'proxy', upstream: 'http://localhost:8789' };
  assert.equal(slugFor(proxy, '/'), 'localhost-8789___top');
  assert.equal(slugFor(proxy, '/news/2026/'), 'localhost-8789__news__2026');
  // 長いパスでも、ファイル名に使える長さに収まり、別のパスとは別の名前になる
  const long = `/${'長い名前のフォルダ/'.repeat(20)}a.html`;
  const slug = slugFor(file, long);
  assert.ok(Buffer.byteLength(slug) <= 150, slug);
  assert.notEqual(slug, slugFor(file, long.replace('a.html', 'b.html')));
});

test('スクリプトは </body> の直前に、文字コードを壊さずに差し込む', () => {
  const sjis = Buffer.from([0x3c, 0x70, 0x3e, 0x93, 0xfa, 0x96, 0x7b, 0x3c, 0x2f, 0x70, 0x3e]); // <p>日本</p>（Shift_JIS）
  const html = Buffer.concat([Buffer.from('<html><body>'), sjis, Buffer.from('</BODY></html>')]);
  const out = injectOverlay(html, 'tok', 'n1');
  const text = out.toString('latin1');
  assert.ok(text.includes('<script src="/__fb/overlay.js" data-fb-token="tok" nonce="n1" defer></script></BODY>'));
  assert.ok(out.includes(sjis), '元のバイト列が残っている');
  // </body> が無い HTML は末尾に足す
  assert.ok(injectOverlay(Buffer.from('<p>a</p>'), 'tok').toString().endsWith('defer></script>'));
});

test('CSP の nonce を拾う', () => {
  assert.equal(cspNonce("script-src 'self' 'nonce-abc123'; style-src 'self'"), 'abc123');
  assert.equal(cspNonce("default-src 'self'"), '');
  assert.equal(cspNonce(undefined), '');
});

test('対象の受け付け: ローカルの http と HTML ファイルだけ', () => {
  assert.throws(() => resolveTarget('https://localhost:8789/'), /http:\/\//);
  assert.throws(() => resolveTarget('http://example.com/'), /localhost/);
  assert.throws(() => resolveTarget('https://www.example.com/'), /http:\/\//);
  assert.throws(() => resolveTarget('/no/such/file.html'), /見つかりません/);
  const proxy = resolveTarget('http://localhost:8789/news?x=1');
  assert.deepEqual([proxy.kind, proxy.upstream, proxy.startPath, proxy.scope.prefix], ['proxy', 'http://localhost:8789', '/news?x=1', true]);

  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'html-fb-test-')));
  try {
    fs.writeFileSync(path.join(dir, '見本 1.html'), '<p>a</p>');
    fs.writeFileSync(path.join(dir, 'memo.txt'), 'a');
    const file = resolveTarget(path.join(dir, '見本 1.html'));
    assert.equal(file.kind, 'file');
    assert.equal(file.root, dir);
    assert.equal(file.startPath, `/${encodeURIComponent('見本 1.html')}`);
    assert.deepEqual(file.scope, { path: '/見本 1.html', prefix: false });
    assert.throws(() => resolveTarget(path.join(dir, 'memo.txt')), /HTML ファイル/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('届いた指摘を、種類ごとに読める文章にする', () => {
  const out = formatSubmissions([{
    id: '20261127-140000', sentAt: '2026-11-27 14:00:00', round: 2, page: '/a.html', url: 'http://localhost:47800/a.html',
    viewport: { w: 1440, h: 900 }, note: '全体に短く', source: '/repo/a.html', history: '/repo/履歴/a.html.jsonl',
    items: [
      { n: 1, type: 'text', crumb: '見出し ／ 項目 2', quote: '選びま', before: 'を', after: 'す。', tagOpen: '<li>', wrap: '<strong>', comment: '言い切る' },
      { n: 2, type: 'region', crumb: '図', rect: { x: 1, y: 2, w: 3, h: 4 }, view: { w: 390, h: 800 }, texts: '検索', images: ['a.png'], tagOpen: '<div>', comment: '狭い', image: 'a.html/x-2.png' },
      { n: 1, type: 'rewrite', crumb: '', tagOpen: '<p>', before: '前の文', after: '後の文' },
      { n: 1, type: 'insert', crumb: '見出し ／ 「手順 3」の下', tagOpen: '<li>', tag: 'li', afterText: '手順 3', text: '足した文' },
      { n: 1, type: 'delete', crumb: '見出し ／ 項目 4', tagOpen: '<li>', before: '消した文' },
      { n: 1, type: 'style', crumb: '見出し', tagOpen: '<h2 class="t">', changes: [{ prop: 'font-size', label: '文字の大きさ', before: '16px', after: '18px' }] },
    ],
  }], { historyDir: '/repo/履歴', cwd: '/repo' });
  for (const part of [
    'HTML への指摘が届きました（ダメ出し 2件・書き換え 1件・書き足し 1件・削除 1件・見た目 1件）', '対象: a.html', '履歴: 履歴/a.html.jsonl', '全体に短く',
    '[ダメ出し 1・文字]', '前後: を【選びま】す。', '文字を包むタグ: <strong>', '言い切る',
    '[ダメ出し 2・囲んだ範囲]', '画像: /repo/履歴/a.html/x-2.png', '左 1・上 2・幅 3・高さ 4', '画面の幅 390px のとき', '中の画像: a.png',
    '[書き換え 1]', '前の文', '後の文',
    '[書き足し 1]', 'この要素の下に足す: <li>「手順 3」', '足すタグ: <li>', '足した文',
    '[削除 1]', '消したもの:', '消した文',
    '[見た目 1]', '文字の大きさ（font-size）: 16px → 18px',
    '（2 回目）', 'reply "履歴/a.html.jsonl" --id 20261127-140000',
  ]) assert.ok(out.includes(part), `出力に「${part}」が無い`);
});

test('履歴: 送信に回数を振り、直した内容をその送信に付ける', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'html-fb-test-'));
  try {
    const file = path.join(dir, 'a.html.jsonl');
    fs.writeFileSync(file, [
      JSON.stringify({ id: 's1', sentAt: '2026-11-27 10:00:00', items: [{ n: 1, type: 'text' }] }),
      'こわれた行',
      JSON.stringify({ id: 's2', sentAt: '2026-11-27 11:00:00', items: [] }),
      JSON.stringify({ reply: 's1', repliedAt: '2026-11-27 10:30:00', markdown: '- 古い返事' }),
      JSON.stringify({ reply: 's1', repliedAt: '2026-11-27 10:40:00', markdown: '- ダメ出し 1: 直した' }),
      JSON.stringify({ reply: 'none', repliedAt: '2026-11-27 12:00:00', markdown: '相手のいない返事' }),
    ].join('\n') + '\n');
    const subs = loadHistory(file);
    assert.deepEqual(subs.map((s) => [s.id, s.round]), [['s1', 1], ['s2', 2]]);
    // 同じ送信に 2 回書いたら、あとのほうを出す
    assert.deepEqual(subs[0].answer, { at: '2026-11-27 10:40:00', markdown: '- ダメ出し 1: 直した' });
    assert.equal(subs[1].answer, undefined);
    assert.deepEqual(loadHistory(path.join(dir, 'nai.jsonl')), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('アプリの中のブラウザと、ふだんの Chrome を見分ける', () => {
  const chrome = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36';
  assert.equal(isAppBrowser(chrome), false);
  assert.equal(isAppBrowser(chrome.replace('Chrome/', 'Claude/6.2 Chrome/')), true);
  assert.equal(isAppBrowser(chrome.replace('Chrome/', 'Electron/40.0 Chrome/')), true);
  assert.equal(isAppBrowser(undefined), false);
});

test('枠に入れるなの指定だけを CSP から外す', () => {
  assert.equal(allowFraming("default-src 'self'; frame-ancestors 'none'; img-src 'self' data:"), "default-src 'self'; img-src 'self' data:");
  assert.equal(allowFraming("frame-ancestors 'self'"), '');
  assert.equal(allowFraming("default-src 'self'"), "default-src 'self'");
});
