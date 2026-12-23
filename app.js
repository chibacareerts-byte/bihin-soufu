'use strict';
/**
 * 備品送付管理 画面
 *
 * 入力はまず端末に保存し（queue）、裏でスプレッドシートへ送る。
 *   base  = 最後にサーバーから受け取ったデータ
 *   queue = まだ反映が確認できていない操作
 *   view  = base に queue を重ねたもの（画面に出す）
 */
const { esc, CATEGORIES, CLASSES, CONTENTS, TRUCK_LIMIT, timeLabel } = Core;
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const newId = () => (crypto.randomUUID ? crypto.randomUUID() : [...crypto.getRandomValues(new Uint8Array(16))].map(b => b.toString(16).padStart(2, '0')).join(''));

/* ============================================================ 端末への保存 */
const P = 'soufu.';
let storageBroken = false;
function read(k, d) {
  try { const v = localStorage.getItem(P + k); return v === null ? d : JSON.parse(v); } catch (e) { return d; }
}
function write(k, v) {
  try { localStorage.setItem(P + k, JSON.stringify(v)); return true; } catch (e) { return false; }
}
let conn = read('conn', null); // { mode: 'gas'|'local', url, pass }
let q = read('queue', null) || { client: newId().replace(/-/g, '').slice(0, 24), next: 1, sent: 0, ops: [] };
let saved = read('base', null) || { state: Core.emptyState(), digest: '', at: 0 };
let failed = read('failed', []);
let ui = Object.assign({ when: 'next', theme: 'dark', req: 'open', cls: CLASSES[0], pane: 'ship', find: '' }, read('ui', {}), { find: '' });
let view;

const copy = o => JSON.parse(JSON.stringify(o));
function rebuild() {
  view = copy(saved.state);
  q.ops.forEach(op => { try { Core.applyOp(view, op); } catch (e) { /* 送信時にサーバーが判定する */ } });
}
function saveQueue() {
  storageBroken = !write('queue', q);
  // 容量が足りないときは、読み直せるbaseより未送信の操作を優先する
  if (storageBroken) { try { localStorage.removeItem(P + 'base'); } catch (e) { /* 保存不可 */ } storageBroken = !write('queue', q); }
}
rebuild();

/* ============================================================ 操作の記録と送信 */
const mergeKey = op => (op.type === 'sum.set' ? 'm' + op.tripId + op.classification : op.type === 'tally.set' ? 't' + op.storeId : '');

/** 操作を画面に反映して送信待ちに入れる。入力エラーなら例外。 */
function dispatch(op, undoText) {
  Core.applyOp(view, op);
  const last = q.ops[q.ops.length - 1];
  const key = mergeKey(op);
  if (key && last && last.seq > q.sent && mergeKey(last) === key) {
    // ＋−の連打は、まだ送っていなければ1つにまとめる
    op.rows.forEach(r => { last.rows = last.rows.filter(x => x.category !== r.category).concat(r); });
  } else {
    op.seq = q.next++;
    if (undoText) op.hold = Date.now() + 6000;
    q.ops.push(op);
  }
  saveQueue();
  render();
  if (undoText) toast(undoText, '元に戻す', () => {
    const i = q.ops.findIndex(o => o.seq === op.seq);
    if (i < 0 || op.seq <= q.sent) return toast('すでに送信済みのため戻せません');
    q.ops.splice(i, 1); saveQueue(); rebuild(); render(); toast('元に戻しました'); schedule(300);
  });
  schedule(undoText ? 6100 : 900);
}
/** 失敗を画面に出す版 */
function act(op, undoText) {
  try { dispatch(op, undoText); return true; } catch (e) { toast(e.message); render(); return false; }
}

let busy = false, status = 'ok', problem = '', timer = 0, tries = 0, dead = false;
function schedule(ms) { clearTimeout(timer); timer = setTimeout(sync, ms); }
function releaseHolds() { q.ops.forEach(o => delete o.hold); }
function ready() {
  const out = [];
  for (const o of q.ops) { if (o.hold > Date.now() || out.length >= 100) break; out.push(o); }
  return out;
}
async function call(body, ms) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), ms);
  const text = JSON.stringify({ pass: conn.pass, ...body });
  try {
    // ヘッダーを付けないこと（付けるとApps Scriptが受け取れない）
    const r = await fetch(conn.url, { method: 'POST', body: text, signal: ac.signal, credentials: 'omit', keepalive: new Blob([text]).size < 60000 });
    const t2 = await r.text();
    try { return JSON.parse(t2); } catch (e) {
      return { ok: false, code: 'html', error: 'サーバーから正しい返事がありません。デプロイの「アクセスできるユーザー」が「全員」か確認してください' };
    }
  } finally { clearTimeout(t); }
}
async function sync() {
  if (!conn || dead || busy) return;
  const ops = ready();
  if (conn.mode === 'local') {
    ops.forEach(op => { try { Core.applyOp(saved.state, op); } catch (e) { /* 入力時に検証済み */ } });
    q.ops = q.ops.slice(ops.length);
    saved.at = Date.now();
    if (!write('base', saved)) storageBroken = true;
    saveQueue(); status = 'ok'; render();
    if (q.ops.length) schedule(1000);
    return;
  }
  busy = true; status = 'busy';
  if (ops.length) { q.sent = ops[ops.length - 1].seq; saveQueue(); }
  renderStatus();
  const to = conn;
  let res, retry = false;
  try { res = await call({ action: 'sync', client: q.client, ops, have: saved.digest }, 60000); } catch (e) { res = null; }
  busy = false;
  if (dead || conn !== to) return;
  if (res && res.ok) {
    tries = 0; status = 'ok'; problem = '';
    if (res.state) saved = { state: res.state, digest: res.digest };
    saved.cats = res.cats || []; saved.can = res.can || [];
    saved.at = Date.now();
    const done = new Map((res.results || []).map(r => [r.seq, r]));
    const bad = ops.filter(o => done.has(o.seq) && !done.get(o.seq).ok);
    if (bad.length) {
      failed = failed.concat(bad.map(o => ({ at: Date.now(), what: describe(o), why: done.get(o.seq).error }))).slice(-30);
      write('failed', failed);
      toast(bad.length + '件を保存できませんでした', '内容を見る', () => { location.hash = '#/settings'; });
    }
    q.ops = q.ops.filter(o => !done.has(o.seq));
    saveQueue(); write('base', saved);
    rebuild();
  } else {
    status = 'bad';
    problem = res ? res.error : navigator.onLine === false ? '電波がありません' : 'サーバーにつながりません。電波、またはサーバーURLを確認してください';
    retry = !res || res.code === 'busy' || res.code === 'error';
    if (retry) tries++;
  }
  render();
  if (status === 'ok') { if (q.ops.length) schedule(ready().length ? 200 : 1500); }
  else if (retry) schedule(Math.min(60000, 2000 * 2 ** Math.min(tries, 5)));
}
function describe(op) {
  const set = op.set || {};
  const names = { 'store.save': '店舗の保存', 'store.delete': '店舗の削除', 'trip.save': '便の保存', 'trip.delete': '便の削除', 'ship.save': '明細の保存', 'ship.ready': '準備のチェック', 'ship.delete': '明細の削除', 'sum.set': '商品集計の入力', 'sum.move': '商品集計を別の便へ移す操作', 'tally.set': '店舗の集計の入力', 'tally.apply': '集計の便への反映', 'req.save': '依頼の保存', 'req.ready': '準備のチェック', 'req.delete': '依頼の削除', 'req.assign': '依頼の振り分け', 'req.unassign': '振り分けの取り消し' };
  const detail = [set.number, set.name, set.date, set.time, set.items && Core.summary(set.items), set.carts !== undefined && 'カゴ車' + set.carts, set.oricons !== undefined && 'オリコン' + set.oricons,
    op.classification, op.rows && op.rows.map(r => r.category + ' カゴ車' + r.carts + ' オリコン' + r.oricons).join('、')].filter(Boolean).join(' ');
  return names[op.type] + (detail ? '：' + detail : '');
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) { releaseHolds(); saveQueue(); if (q.ops.length) sync(); } else sync();
});
addEventListener('online', () => { tries = 0; sync(); });
addEventListener('offline', () => renderStatus());
setInterval(() => { if (!document.hidden && !q.ops.length && status === 'ok' && conn && conn.mode === 'gas') sync(); }, 60000);

/* 同じ端末で2画面開くと送信待ちが食い違うため、後から開いた方だけを使う */
if (navigator.locks) {
  navigator.locks.request('soufu', { steal: true }, () => new Promise(() => {})).catch(e => {
    if (!e || e.name !== 'AbortError') return; // この機能が使えない環境ではそのまま使う
    dead = true; clearTimeout(timer);
    if (dlg.open) dlg.close();
    $('#app').innerHTML = '<div class="start"><h1>別の画面で開いています</h1><p>入力の食い違いを防ぐため、この画面は止めました。</p><div class="btns"><button class="btn main" id="reuse">この画面で使う</button></div></div>';
    $('#reuse').onclick = () => location.reload();
  });
}

/* ============================================================ 表示の部品 */
const pad = n => String(n).padStart(2, '0');
const ymd = d => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
const plusDays = n => { const d = new Date(); d.setDate(d.getDate() + n); return ymd(d); };
function dayLabel(s) {
  const m = /^(\d+)-(\d+)-(\d+)$/.exec(s);
  if (!m) return s;
  const d = new Date(+m[1], +m[2] - 1, +m[3]);
  const near = s === ymd(new Date()) ? '今日 ' : s === plusDays(1) ? '明日 ' : '';
  const year = d.getFullYear() === new Date().getFullYear() ? '' : d.getFullYear() + '年';
  return near + year + (d.getMonth() + 1) + '月' + d.getDate() + '日（' + '日月火水木金土'[d.getDay()] + '）';
}
/** 画面に出すカテゴリー。「返品」はサーバーが対応済みのときだけ出す（未対応だと保存を断られるため） */
const cats = () => CATEGORIES.filter(c => c !== '返品' || conn.mode === 'local' || (saved.cats || []).includes(c));
/** 入力するのは新店店間移動だけ。ほかの分類は、以前の入力が残っている便でだけ出す（見えない台数を残さないため） */
const MAIN = CLASSES[0];
const classesOf = tripId => CLASSES.filter(c => c === MAIN || view.summaries.some(s => s.tripId === tripId && s.classification === c));
const clsOf = tripId => (classesOf(tripId).includes(ui.cls) ? ui.cls : MAIN);
const canDone = () => conn.mode === 'local' || (saved.can || []).includes('done');
const canMove = () => conn.mode === 'local' || (saved.can || []).includes('sum.move');
const storeOf = id => Core.find(view.stores, id) || { id: '', number: '', name: '店舗なし' };
const full = s => esc((s.number + ' ' + s.name).trim());
const byTime = (a, b) => (a.date + a.time < b.date + b.time ? -1 : a.date + a.time > b.date + b.time ? 1 : 0);
const byNo = (a, b) => a.number - b.number || (a.number < b.number ? -1 : a.number > b.number ? 1 : 0);

/* アイコン（24×24の線画） */
const ICONS = {
  truck: '<path d="M2 6h12v11H2zM14 10h4l4 4v3h-8z"/><circle cx="6.5" cy="18" r="2" fill="var(--bg)"/><circle cx="17.5" cy="18" r="2" fill="var(--bg)"/>',
  cart: '<path d="M5 3v15h14V3M5 8h14M5 13h14M9.7 3v15M14.3 3v15"/><circle cx="7.5" cy="20.7" r="1.2"/><circle cx="16.5" cy="20.7" r="1.2"/>',
  crate: '<path d="M3 8h18l-1.5 11h-15zM2 5h20v3H2zM9 12h6"/>',
  check: '<path d="M9 4h6v3H9zM9 5.5H5V21h14V5.5h-4M8.5 14l2.5 2.5 4.5-5"/>',
  memo: '<path d="M5 3h10l4 4v14H5zM15 3v4h4M8.5 11h7M8.5 15h7"/>',
  store: '<path d="M4 10v10h16V10M3 9l2-5h14l2 5a3 3 0 0 1-6 0 3 3 0 0 1-6 0 3 3 0 0 1-6 0zM10 20v-6h4v6"/>',
  gear: '<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2.2"/><circle cx="9" cy="17" r="2.2"/>',
  more: '<path d="M12 5.500v.1M12 12v.1M12 18.500v.1" stroke-width="3.500"/>',
  plus: '<path d="M12 5v14M5 12h14"/>', minus: '<path d="M5 12h14"/>', go: '<path d="M9.5 5.500 16 12l-6.500 6.500"/>', back: '<path d="M14.5 5.5 8 12l6.5 6.5"/>',
  cal: '<path d="M4 5.5h16V20H4zM4 10h16M8 3v4M16 3v4"/>',
  print: '<path d="M7 9V3h10v6M7 17H3V9h18v8h-4M7 14h10v7H7z"/>',
  pdf: '<path d="M5 3h9l5 5v13H5zM14 3v5h5M12 11v6M9.3 14.5 12 17.2l2.7-2.7"/>',
  trash: '<path d="M4 6.5h16M9 6V3.5h6V6M6 6.5 7 21h10l1-14.5M10 10.5v6.5M14 10.5v6.5"/>',
  edit: '<path d="M4 20l1-4.5L16.5 4 20 7.5 8.5 19zM14 6.5l3.5 3.5"/>',
  alert: '<path d="M12 3.5 22 20.5H2zM12 10v5M12 17.7v.1"/>',
  cloud: '<path d="M7 19a5 5 0 0 1-.5-10A6 6 0 0 1 18 10.500a4.300 4.300 0 0 1-.5 8.500zM9 14l2.300 2.300L15.500 12"/>',
  up: '<path d="M7 19a5 5 0 0 1-.5-10A6 6 0 0 1 18 10.500a4.300 4.300 0 0 1-.5 8.500zM12 17v-5M9.800 13.700 12 11.500l2.200 2.200"/>',
  off: '<path d="M7 19a5 5 0 0 1-.5-10A6 6 0 0 1 18 10.500a4.300 4.300 0 0 1-.5 8.500zM12 10.500v4M12 16.800v.1"/>',
  phone: '<path d="M7 2.500h10v19H7zM11 18.500h2"/>', search: '<circle cx="10.500" cy="10.500" r="6"/><path d="M15 15l5.500 5.500"/>',
  assign: '<path d="M4 12h13M12 6.500l5.500 5.500-5.500 5.500M21 4v16"/>', undo: '<path d="M8 5 4 9l4 4M4 9h10a5.500 5.500 0 0 1 0 11H8"/>',
  share: '<path d="M12 15V3M8 7l4-4 4 4M6 11H4v10h16V11h-2"/>', link: '<path d="M10 14a4 4 0 0 0 6 0l3.500-3.500a4 4 0 0 0-6-6L12 6M14 10a4 4 0 0 0-6 0l-3.500 3.500a4 4 0 0 0 6 6L12 18"/>'
};
const ico = n => `<svg class="i" viewBox="0 0 24 24" aria-hidden="true">${ICONS[n]}</svg>`;
const clock = t => { const m = /^0?(\d+:\d\d)$/.exec(t); return m ? m[1] : esc(t); };

/** 23マスの積載メーター：1マス＝カゴ車1台。超えた分は赤で下の段に出る。 */
function cells(L) {
  let c = '';
  const n = Math.max(TRUCK_LIMIT, Math.min(L.carts, TRUCK_LIMIT * 3));
  for (let i = 0; i < n; i++) c += '<i class="' + (i >= TRUCK_LIMIT ? 'o' : i < L.carts ? 's' : '') + '"></i>';
  return `<div class="cells" role="img" aria-label="カゴ車 ${L.carts}台、上限${TRUCK_LIMIT}台">${c}</div>`;
}
/** 案内板の1行：トラックと時刻、使うカゴ車、残り台数。数字は右ぞろえで、桁が変わっても動かない */
function dep(t, L) {
  const r = TRUCK_LIMIT - L.carts;
  return `<span class="trip">${ico('truck')}<span class="b time">${clock(t.time)}</span><span class="cell"><span class="ic">${ico('cart')}使用</span><span class="b">${L.carts}</span></span><span class="cell ${r < 0 ? 'over' : ''}"><span>${r < 0 ? '超過' : r ? '残り' : '満車'}</span><span class="b">${Math.abs(r)}</span></span></span>`;
}
/** 店舗の便。id が 'none' なら、店舗が決まっていない便。 */
const tripsOf = id => view.trips.filter(t => (id === 'none' ? !Core.find(view.stores, t.storeId) : t.storeId === id)).sort(byTime);
const tallyOf = id => view.tallies.filter(x => x.storeId === id && (x.carts || x.oricons));
/** kind を付けると数字を右ぞろえの決まった幅にする（桁が変わっても位置がずれない） */
const qty = (label, n, kind) => `<span class="qty">${label} <span class="b ${kind || ''}">${n}</span></span>`;
function stepper(label, value, data) {
  return `<div class="step"><button type="button" data-act="step" data-d="-1" aria-label="${esc(label)}を1減らす">${ico('minus')}</button><input inputmode="numeric" maxlength="4" autocomplete="off" aria-label="${esc(label)}" class="${value ? '' : 'zero'}" value="${value}" ${data}><button type="button" data-act="step" data-d="1" aria-label="${esc(label)}を1増やす">${ico('plus')}</button></div>`;
}
function catGrid(kind, get) {
  return `<div class="grid"><span></span><span class="h">カゴ車</span><span class="h">オリコン</span>${cats().map(c => {
    const v = get(c);
    return `<span>${c}</span>` + stepper(c + 'のカゴ車', v.carts, `data-num="${kind}" data-cat="${c}" data-f="carts"`) + stepper(c + 'のオリコン', v.oricons, `data-num="${kind}" data-cat="${c}" data-f="oricons"`);
  }).join('')}</div>`;
}
/** 便の一覧のカード：トラックと時刻 ｜ 使用 ｜ 残り。数字は右ぞろえなので、桁が変わっても単位の位置が動かない */
function tripCard(t, L) {
  const r = TRUCK_LIMIT - L.carts;
  const box = (label, n, over) => `<span class="box ${over ? 'over' : ''}"><span>${label}</span><span class="v"><span class="b">${n}</span>台</span></span>`;
  return `<span class="when">${ico('truck')}<span class="b time">${clock(t.time)}</span></span>${box('使用', L.carts)}${box(r < 0 ? '超過' : r ? '残り' : '満車', Math.abs(r), r < 0)}`;
}
/** 送付明細のカード：店舗 → 台数 → 品目 → 操作 を線で区切る */
function shipCard(s) {
  const cell = (icon, label, n, unit) => `<span class="ic">${ico(icon)}<span>${label}</span><span class="v"><span class="b">${n}</span>${unit}</span></span>`;
  return `<li class="scard"><div class="hd">${s.number ? `<span class="b no">${esc(s.number)}</span>` : ''}<h3>${esc(s.name || '店舗なし')}</h3>${s.items.length ? `<span class="sub n">準備 <b>${s.items.filter(i => i.ready).length}/${s.items.length}</b></span>` : ''}</div>
  <div class="two q">${cell('cart', 'カゴ車', s.carts, '台')}${cell('crate', 'オリコン', s.oricons, '個')}</div>
  <div class="its">${checks('ship', s, s.items)}${s.items.length > 2 && !Core.allReady(s.items) ? `<button class="text all" data-act="ship-all" data-id="${esc(s.id)}">${ico('check')}すべて準備済みにする</button>` : ''}</div>
  <div class="two ft"><button data-act="ship-edit" data-id="${esc(s.id)}">${ico('edit')}編集</button><button data-act="ship-move" data-id="${esc(s.id)}">${ico('assign')}便を移す</button></div></li>`;
}
/** 用意できた数。「用意 30/50」を押すと数を入れられる。チェックだけなら全部用意できた扱い */
function doneButton(type, rec, it) {
  if (!canDone()) return it.qty === '' ? '' : `<span class="cnt">数量 <span class="b">${it.qty}</span></span>`;
  const d = Core.doneOf(it), n = d !== '' ? d : it.ready ? (it.qty === '' ? '済' : it.qty) : it.qty === '' ? '−' : 0;
  return `<button type="button" class="cnt" data-act="done" data-type="${type}" data-id="${esc(rec.id)}" data-item="${esc(it.id)}" aria-label="${esc(it.name)}の用意できた数を入れる">用意 <span class="b ${n === '済' ? 'ok' : ''}">${n}</span>${it.qty === '' ? '' : `<span class="of n">/${it.qty}</span>`}</button>`;
}
function doneForm(type, id, itemId) {
  const rec = Core.find(type === 'ship' ? view.shipments : view.requests, id), ship = type === 'req' && rec && rec.shipmentId && Core.find(view.shipments, rec.shipmentId);
  const it = rec && Core.find((ship || rec).items, itemId);
  if (!it) return;
  const d = Core.doneOf(it), f = openForm('用意できた数', `<p><b>${esc(it.name)}</b>${it.qty === '' ? '' : `<br><span class="sub">必要な数 ${it.qty}</span>`}</p>${stepField('用意できた数', 'done', d !== '' ? d : it.ready ? it.qty || 0 : 0).replace('maxlength="4"', 'maxlength="5"')}`, '保存', f => {
    act({ type: type + '.ready', id, itemId, done: num(f, 'done') });
  });
  f.elements.done.focus();
}
function checks(type, rec, items) {
  return items.map(it => `<div class="ck"><label class="chk"><input type="checkbox" data-chk="${type}" data-id="${esc(rec.id)}" data-item="${esc(it.id)}" ${it.ready ? 'checked' : ''}><span>${esc(it.name)}</span></label>${doneButton(type, rec, it)}</div>`).join('');
}
const seg = (name, val, opts) => `<div class="seg" role="group">${opts.map(([v, t]) => `<button type="button" data-act="seg" data-k="${name}" data-v="${esc(v)}" aria-pressed="${v === val}">${t}</button>`).join('')}</div>`;

/* ============================================================ 画面 */
function route() {
  const [, tab = 'stores', id = ''] = location.hash.slice(1).split('/');
  return { tab: ['requests', 'stores', 'settings'].includes(tab) || (tab === 'trips' && id) ? tab : 'stores', id: decodeURIComponent(id) };
}

/** 店舗の中の便の一覧 */
function tripRows(storeId, cur) {
  const today = ymd(new Date()), past = ui.when === 'past';
  const all = tripsOf(storeId);
  const list = past ? all.filter(t => t.date < today).reverse().slice(0, 100) : all.filter(t => t.date >= today);
  if (!list.length) return `<div class="empty">${ico('truck')}<p>${past ? '過去の便はありません。' : '今日以降の便はありません。'}</p></div>`;
  let day = '', html = '';
  list.forEach(t => {
    const L = Core.load(view, t.id);
    if (t.date !== day) { html += (day ? '</ul>' : '') + `<h2 class="day">${dayLabel(t.date)}</h2><ul class="cards">`; day = t.date; }
    html += `<li><a class="row tcard" href="#/trips/${esc(t.id)}" ${t.id === cur ? 'aria-current="true"' : ''}>${tripCard(t, L)}</a></li>`;
  });
  return html + '</ul>';
}
const whenSeg = extra => seg('when', ui.when === 'tally' && !extra ? 'next' : ui.when, [['next', '今日以降'], ['past', '過去']].concat(extra ? [['tally', '商品の集計']] : []));

function tripPage(t) {
  const L = Core.load(view, t.id), rest = TRUCK_LIMIT - L.carts;
  const counted = t.date >= ymd(new Date()) ? view.stores.filter(s => s.id === t.storeId && tallyOf(s.id).length) : [];
  const waiting = view.requests.filter(r => !r.shipmentId).length;
  const ships = `${L.shipments.length ? `<ul class="cards" style="margin-top:16px">${L.shipments.map(shipCard).join('')}</ul>` : `<div class="empty">${ico('crate')}<p>まだ明細がありません。</p></div>`}
  ${waiting ? `<div class="btns"><a class="btn small" href="#/requests">${ico('memo')}未振分の依頼 ${waiting}件を見る</a></div>` : ''}`;
  const sums = `${counted.length ? `<div class="panel" style="margin-top:16px"><p class="sub">店舗で数えた商品を、この便に足せます。</p><ul>${counted.map(s => `<li class="add"><span><b>${full(s)}</b><br>${qty('カゴ車', tallyOf(s.id).reduce((a, x) => a + x.carts, 0))}　${qty('オリコン', tallyOf(s.id).reduce((a, x) => a + x.oricons, 0))}</span><button class="btn small" data-act="tally-apply" data-store="${esc(s.id)}" data-trip="${esc(t.id)}">${ico('assign')}足す</button></li>`).join('')}</ul></div>` : ''}
  <div class="panel" style="margin-top:16px">${classesOf(t.id).length > 1 ? seg('cls', clsOf(t.id), classesOf(t.id).map(c => [c, c])) : `<h2 class="h2" style="margin:0">${MAIN}</h2>`}${catGrid('sum', c => Core.getSummary(view, t.id, clsOf(t.id), c))}</div>
  ${canMove() && L.sumCarts + L.sumOricons ? `<div class="btns"><button class="btn" style="flex:1" data-act="sum-move">${ico('assign')}別の便に移す</button></div>` : ''}`;
  return `<div class="head"><span class="b time">${clock(t.time)}</span><div class="who"><h2 class="n">${dayLabel(t.date)}</h2></div><button class="more" data-act="trip-menu" aria-label="日時の変更、印刷、削除">${ico('more')}</button></div>
  <div class="load ${rest < 0 ? 'over' : ''}"><div class="say"><span>${rest < 0 ? 'カゴ車が超過' : rest ? 'カゴ車の空き' : '満車です'}</span><span class="big"><span class="b">${Math.abs(rest)}</span>台</span></div>${cells(L)}${rest < 0 && L.sumCarts && canMove() ? `<button class="btn" style="width:100%;margin-top:12px" data-act="sum-move">${ico('assign')}超過した${-rest}台を別の便に移す</button>` : ''}
  <dl class="stats"><div><dt>カゴ車</dt><dd class="b">${L.carts}<small>/${TRUCK_LIMIT}</small></dd></div><div><dt>オリコン</dt><dd class="b">${L.oricons}</dd></div><div><dt>準備</dt><dd class="b">${L.ready}<small>/${L.items}</small></dd></div></dl></div>
  ${seg('pane', ui.pane, [['ship', `送付明細 ${L.shipCarts}台`], ['sum', `商品集計 ${L.sumCarts}台`]])}
  ${ui.pane === 'sum' ? sums : ships}<div class="end"></div>
  ${ui.pane === 'sum' ? '' : `<div class="bar"><button class="btn main" data-act="ship-new">${ico('plus')}明細を追加</button></div>`}`;
}

function requestList() {
  const open = view.requests.filter(r => !r.shipmentId);
  const word = ui.find.trim().toLowerCase();
  const list = (ui.req === 'open' ? open : view.requests.filter(r => r.shipmentId))
    .filter(r => !word || (r.number + ' ' + r.name + ' ' + Core.summary(r.items)).toLowerCase().includes(word))
    .sort((a, b) => (ui.req === 'open' ? 1 : -1) * (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return `<div class="tools" style="margin-bottom:16px">${seg('req', ui.req, [['open', `未振分 ${open.length}`], ['done', `振分済 ${view.requests.length - open.length}`]])}<div class="search">${ico('search')}<input class="in" type="search" data-ui="find" value="${esc(ui.find)}" placeholder="店舗・品目でさがす" aria-label="店舗・品目でさがす"></div></div>
  ${list.length ? `<ul class="rows">${list.slice(0, 200).map(r => {
    const s = r.shipmentId && Core.find(view.shipments, r.shipmentId);
    const t = s && Core.find(view.trips, s.tripId);
    return `<li class="row"><div class="line"><span class="b no">${esc(r.number)}</span><span class="name">${esc(r.name)}</span><span class="sub n">${dayLabel(r.date)}</span></div>${checks('req', r, s ? s.items : r.items)}
    <div class="foot">${t ? `<a class="text go" href="#/trips/${esc(t.id)}">${ico('truck')}${dayLabel(t.date)} ${esc(timeLabel(t.time))}</a>` : ''}<button class="text" data-act="req-edit" data-id="${esc(r.id)}">${ico('edit')}編集</button>${s ? `<button class="text" data-act="ship-move" data-id="${esc(s.id)}">${ico('assign')}便を移す</button>` : `<button class="btn small main" data-act="req-assign" data-id="${esc(r.id)}">${ico('truck')}便を選ぶ</button>`}</div></li>`;
  }).join('')}</ul>${list.length > 200 ? '<p class="empty">200件まで表示しています。検索でしぼってください。</p>' : ''}` : `<div class="empty">${ico(word ? 'search' : 'memo')}<p>${word ? '見つかりません。' : ui.req === 'open' ? '未振分の依頼はありません。' : '振り分けた依頼はありません。'}</p></div>`}`;
}

function storeList(cur) {
  const today = ymd(new Date()), loose = tripsOf('none').length;
  const rows = [...view.stores].sort(byNo).map(s => {
    const next = tripsOf(s.id).filter(t => t.date >= today);
    return `<li><a class="row" href="#/stores/${esc(s.id)}" ${s.id === cur ? 'aria-current="true"' : ''}><span class="dep"><span class="b time num">${esc(s.number)}</span><span class="name">${esc(s.name)}</span>${ico('go')}<span class="meta">${next.length ? `<span>次の便　${dayLabel(next[0].date)} <span class="b">${clock(next[0].time)}</span></span>${next.length > 1 ? `<span>ほか${next.length - 1}便</span>` : ''}` : '<span>予定の便なし</span>'}</span></span></a></li>`;
  });
  if (loose) rows.push(`<li><a class="row" href="#/stores/none" ${cur === 'none' ? 'aria-current="true"' : ''}><span class="dep"><span class="name" style="grid-column:1/3">店舗が決まっていない便</span>${ico('go')}<span class="meta">${loose}便</span></span></a></li>`);
  return rows.length ? `<ul class="rows first">${rows.join('')}</ul>` : `<div class="empty">${ico('store')}<p>はじめに店舗を登録してください。<br>店舗の中に便を作っていきます。</p></div>`;
}
/** レンタルの残り＝借りた数から、この店舗の全部の便（過去も含む）で使う数を引いたもの */
function rentalLeft(s) {
  const used = tripsOf(s.id).reduce((a, t) => { const L = Core.load(view, t.id); return { c: a.c + L.carts, o: a.o + L.oricons }; }, { c: 0, o: 0 });
  const cell = (icon, label, all, n, unit) => !all ? `<div><dt class="ic">${ico(icon)}${label}</dt><dd class="sub">レンタルなし</dd></div>` : `<div class="${n > all ? 'warn' : ''}"><dt class="ic">${ico(icon)}${label}${n > all ? 'の不足' : 'の残り'}</dt><dd><span class="b">${Math.abs(all - n)}</span><span class="sub n">/ ${all}${unit}</span></dd></div>`;
  return `<dl class="rental">${cell('cart', 'カゴ車', s.rentalCarts, used.c, '台')}${cell('crate', 'オリコン', s.rentalOricons, used.o, '個')}</dl>`;
}
function storePage(s) {
  if (!s.id) return `<div class="head"><div class="who"><h2>店舗が決まっていない便</h2><p class="sub">便を開き、右上の「︙」から店舗を選べます。</p></div></div>${whenSeg()}${tripRows('none')}<div class="pad"></div>`;
  const tally = ui.when === 'tally';
  return `<div class="shop"><span class="b">${esc(s.number)}</span><h2>${esc(s.name)}</h2><button class="text" data-act="store-edit">${ico('edit')}編集</button></div>
  ${rentalLeft(s)}
  ${whenSeg(true)}
  ${tally ? `<p class="sub" style="margin-top:14px">売場で数えた台数を入れておき、あとで便にまとめて足せます。</p>${catGrid('tally', c => Core.find(view.tallies, s.id + ':' + c) || { carts: 0, oricons: 0 })}` : tripRows(s.id)}<div class="end"></div>
  <div class="bar">${tally ? `<button class="btn main" data-act="tally-apply" data-store="${esc(s.id)}" ${tallyOf(s.id).length ? '' : 'disabled'}>${ico('assign')}集計を便に反映</button>` : `<button class="btn main" data-act="trip-new" data-store="${esc(s.id)}">${ico('plus')}便を追加</button>`}</div>`;
}

function settingsPage() {
  const gas = conn.mode === 'gas';
  return `${failed.length ? `<div class="notice"><p><b>保存できなかった操作が${failed.length}件あります。</b>必要なら入れ直してください。</p><ul class="stack" style="gap:8px;margin-top:8px">${failed.map(f => `<li>${esc(f.what)}<br><span class="sub">${esc(f.why)}</span></li>`).join('')}</ul><div class="btns"><button class="btn small" data-act="failed-clear">一覧を消す</button></div></div>` : ''}
  <h2 class="h2">画面の色</h2><div class="pickseg">${seg('theme', ui.theme, [['dark', 'ダーク'], ['light', 'ライト']])}</div>
  <section><h2>保存の状態</h2><div class="panel"><p>${esc(statusText().long)}</p>${gas ? `<p class="sub">最後に確認した時刻：${saved.at ? new Date(saved.at).toLocaleString('ja-JP') : 'まだありません'}</p><div class="btns"><button class="btn small" data-act="sync-now">今すぐ確認</button></div>` : ''}</div></section>
  ${gas ? `<section><h2>ほかの端末でも使う</h2><div class="panel"><p>接続リンクを相手の端末で開くと、同じデータにつながります。リンクには合言葉が入っているので、使う人だけに送ってください。</p><div class="btns"><button class="btn small main" data-act="share">${ico('share')}接続リンクを送る</button></div></div></section>
  <section><h2>接続</h2><div class="panel"><p class="sub">この端末の接続情報を消します。スプレッドシートのデータは残ります。</p><div class="btns"><button class="btn small" data-act="disconnect">接続を解除</button></div></div></section>`
    : `<section><h2>スプレッドシートにつなぐ</h2><div class="panel"><p>今はお試し中で、データはこの端末の中だけにあります。つなぐと、お試しのデータは消えてスプレッドシートの内容に切り替わります。</p><div class="btns"><button class="btn small main" data-act="disconnect">お試しを終えてつなぐ</button></div></div></section>`}`;
}

function startPage() {
  return `<div class="start"><h1>${ico('truck')}備品送付管理</h1><p>回収便ごとの積載と、備品の準備状況を管理します。</p>
  <form id="connect" class="sep" novalidate><h2 class="h2" style="margin:0">スプレッドシートにつなぐ</h2>
  <label class="f"><span>サーバーURL、または接続リンク</span><input class="in" name="url" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="https://script.google.com/macros/s/…/exec"></label>
  <label class="f"><span>合言葉</span><input class="in" name="pass" autocomplete="off" autocapitalize="off" spellcheck="false"><span class="sub" style="font-weight:400">接続リンクを貼ったときは不要です</span></label>
  <p class="err flat"></p><button class="btn main">つなぐ</button></form>
  <div class="sep"><p class="sub">つなぐ前に試すこともできます。データはこの端末の中だけに保存されます。</p><div class="btns"><button class="btn" data-act="local">お試しで使う</button></div></div></div>`;
}

function statusText() {
  const n = q.ops.length;
  if (storageBroken) return { cls: 'bad', icon: 'alert', short: '保存できません', long: 'この端末に保存できません。空き容量を増やすか、プライベートブラウズをやめてください。' };
  if (conn && conn.mode === 'local') return { cls: 'wait', icon: 'phone', short: 'お試し', long: 'お試し中です。データはこの端末の中だけに保存しています。' };
  if (status === 'bad' || navigator.onLine === false) return { cls: 'bad', icon: 'off', short: n ? `未送信 ${n}件` : '未接続', long: (problem || '電波がありません') + (n ? `。入力した${n}件はこの端末に保存してあり、つながり次第送ります。` : '。') };
  if (n) return { cls: 'wait', icon: 'up', short: `送信中 ${n}件`, long: `${n}件をスプレッドシートへ送っています。入力は端末に保存済みです。` };
  if (busy && !saved.at) return { cls: 'wait', icon: 'up', short: '読み込み中', long: 'スプレッドシートを読み込んでいます。' };
  return { cls: failed.length ? 'bad' : '', icon: failed.length ? 'alert' : 'cloud', short: failed.length ? '要確認' : '保存済み', long: 'すべてスプレッドシートに保存済みです。' };
}
const statusBtn = () => { const s = statusText(); return `<button class="sync ${s.cls}" data-act="go-settings" aria-label="保存の状態：${esc(s.short)}">${ico(s.icon)}${esc(s.short)}</button>`; };
function renderStatus() { const b = $('.sync'); if (b) morph(b, el(statusBtn())); }

function render() {
  // 4桁の店舗番号が1つでもあれば、番号の幅を4桁分にそろえて店舗名の位置をずらさない
  document.body.classList.toggle('n4', [...view.stores, ...view.shipments, ...view.requests].some(x => x.number.length > 3));
  if (dead) return;
  if (!conn) return paint(startPage());
  const { tab, id } = route();
  const TABS = [['stores', '店舗', 'store'], ['requests', '依頼', 'memo'], ['settings', '設定', 'gear']];
  const bar = (a, t) => `<div class="end"></div><div class="bar"><button class="btn main" data-act="${a}">${ico('plus')}${t}</button></div>`;
  let title = { trips: '便の詳細', requests: '備品の依頼', stores: '店舗', settings: '設定' }[tab];
  let body, side = '', back = '', fab = '';
  const missing = to => `<div class="empty"><p>${busy && !saved.at ? '読み込んでいます。' : '見つかりません。削除された可能性があります。'}</p><a class="btn" href="${to}">店舗の一覧へ</a></div>`;
  const backTo = (href, text) => `<a class="back" href="${href}">${ico('back')}<span>${esc(text)}</span></a>`;
  if (tab === 'trips') {
    const t = Core.find(view.trips, id), store = t && Core.find(view.stores, t.storeId);
    const sid = store ? store.id : 'none';
    back = t ? backTo('#/stores/' + sid, store ? store.name : '便の一覧') : backTo('#/stores', '店舗');
    side = t ? `<div class="tools">${whenSeg()}</div>${tripRows(sid, id)}` : storeList();
    body = t ? tripPage(t) : missing('#/stores');
  } else if (tab === 'stores') {
    if (id) {
      const s = id === 'none' ? { id: '' } : Core.find(view.stores, id);
      side = storeList(id); back = backTo('#/stores', '店舗'); title = ui.when === 'tally' && s && s.id ? '商品の集計' : '便の一覧';
      body = s ? storePage(s) : missing('#/stores');
    } else { body = storeList(); fab = bar('store-new', '店舗を追加'); }
  } else if (tab === 'requests') { body = requestList(); fab = bar('req-new', '依頼を追加'); } else body = settingsPage() + '<div class="pad"></div>';
  const open = view.requests.filter(r => !r.shipmentId).length;
  paint(`<header class="top">${back}<h1>${esc(title)}</h1>${statusBtn()}</header>
  <nav class="tabs" aria-label="メニュー">${TABS.map(([k, t, i]) => `<a href="#/${k}" ${k === (tab === 'trips' ? 'stores' : tab) ? 'aria-current="page"' : ''}>${ico(i)}${t}${k === 'requests' && open ? `<b class="n" aria-label="未振分${open}件">${open}</b>` : ''}</a>`).join('')}</nav>
  <div class="wrap ${side ? 'split' : ''}">${side ? `<aside class="side">${side}</aside>` : ''}<main data-page="${esc(tab + id)}">${body}${fab}</main></div>`);
  document.body.classList.toggle('detail', tab === 'trips');
  document.body.classList.toggle('instore', tab === 'stores' && !!id);
}

/* 変わったところだけ書き換える（入力中の文字・スクロール・押しかけのボタンを守る） */
function el(html) { const t = document.createElement('template'); t.innerHTML = html.trim(); return t.content.firstElementChild; }
function paint(html) {
  const next = document.createElement('div'); next.id = 'app'; next.innerHTML = html;
  morph($('#app'), next);
}
function morph(a, b) {
  for (const { name } of [...a.attributes]) if (!b.hasAttribute(name)) a.removeAttribute(name);
  for (const { name, value } of [...b.attributes]) if (a.getAttribute(name) !== value) a.setAttribute(name, value);
  if (a.tagName === 'INPUT') {
    if (a.type === 'checkbox') a.checked = b.hasAttribute('checked');
    else if (a !== document.activeElement) a.value = b.getAttribute('value') || '';
    return;
  }
  const A = [...a.childNodes], B = [...b.childNodes];
  B.forEach((n, i) => {
    const o = A[i];
    if (!o) a.appendChild(n);
    else if (o.nodeType !== n.nodeType || o.nodeName !== n.nodeName || (n.dataset && n.dataset.page !== o.dataset.page)) a.replaceChild(n, o);
    else if (n.nodeType === 1) morph(o, n);
    else if (o.data !== n.data) o.data = n.data;
  });
  A.slice(B.length).forEach(n => n.remove());
  if (a.tagName === 'SELECT' && a !== document.activeElement) { const s = b.querySelector('option[selected]'); a.value = s ? s.value : a.options[0] ? a.options[0].value : ''; }
}

let toastTimer = 0;
function toast(text, btn, fn) {
  const box = $('#toast');
  box.innerHTML = `<div><span>${esc(text)}</span>${btn ? `<button type="button">${esc(btn)}</button>` : ''}</div>`;
  if (dlg.open) dlg.append(box); else document.body.append(box); // 入力画面の上にも出す
  if (btn) $('button', box).onclick = () => { box.innerHTML = ''; fn(); };
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { box.innerHTML = ''; }, btn ? 5600 : 3500);
}

/* ============================================================ 入力画面 */
const dlg = $('#dlg');
dlg.addEventListener('close', () => { if (dlg.open) return; document.body.append($('#toast')); dlg.innerHTML = ''; });
function openForm(title, body, label, onOk, red) { // label が空なら「閉じる」だけ
  document.body.append($('#toast'));
  dlg.innerHTML = `<form novalidate><h2 id="dlgTitle">${esc(title)}</h2><div class="body">${body}</div><p class="err" role="alert"></p><div class="acts"><button type="button" class="btn" data-act="close">${label ? 'やめる' : '閉じる'}</button>${label ? `<button class="btn ${red ? '' : 'main'}">${esc(label)}</button>` : ''}</div></form>`;
  const form = $('form', dlg);
  form.onsubmit = e => {
    e.preventDefault();
    try { const after = onOk(form); if (after === false) return; dlg.close(); if (typeof after === 'function') after(); } catch (err) { $('.err', form).textContent = err.message; }
  };
  dlg.showModal();
  const first = $('.in', form);
  if (first && !first.value && first.type !== 'date') first.focus(); else $('h2', form).focus();
  return form;
}
const ask = (title, text, label, fn) => openForm(title, `<p>${esc(text)}</p>`, label, () => { fn(); }, true);
const extra = (act, id, icon, label) => `<div class="extra"><button type="button" class="text" data-act="${act}" data-id="${esc(id)}">${ico(icon)}${label}</button></div>`;
const val = (f, n) => f.elements[n].value.trim();
const num = (f, n) => f.elements[n].value.trim() || '0';
/** 編集で変えた項目だけを送る（ほかの人が同時に変えた項目を上書きしないため） */
function changed(old, set) {
  if (!old) return set;
  const o = {};
  Object.keys(set).forEach(k => { if (JSON.stringify(set[k]) !== JSON.stringify(k === 'items' ? old.items.map(formItem) : typeof set[k] === 'string' ? String(old[k]) : old[k])) o[k] = set[k]; });
  return o;
}
function saveForm(type, old, set, msg) {
  const diff = changed(old, set);
  const id = old ? old.id : newId();
  if (Object.keys(diff).length) dispatch({ type, id, isNew: old ? undefined : true, set: diff });
  toast(msg);
  return id;
}
const formItem = it => ({ id: it.id, name: it.name, qty: it.qty === '' ? '' : String(it.qty) });

const field = (label, inner) => `<label class="f"><span>${label}</span>${inner}</label>`;
const stepField = (label, name, v) => `<div class="f"><span>${label}</span>${stepper(label, v, `name="${name}"`)}</div>`;

/* 店舗番号 → 店舗名の自動入力 */
function known() {
  const m = new Map();
  [...view.requests, ...view.shipments, ...view.stores].forEach(x => { if (x.number && x.name) m.set(x.number, x.name); });
  return m;
}
function storeFields(r) {
  const m = known();
  return `<div class="two nos">${field('店舗番号', `<input class="in n" name="number" inputmode="numeric" maxlength="4" autocomplete="off" placeholder="0001" value="${esc(r.number)}">`)}${field('店舗名', `<input class="in" name="name" autocomplete="off" list="names" value="${esc(r.name)}">`)}</div><datalist id="names">${[...m].map(([n, s]) => `<option value="${esc(s)}">${esc(n)}</option>`).join('')}</datalist>`;
}
function wireStore(f) {
  const no = f.elements.number, nm = f.elements.name, m = known();
  let auto = no.value ? '' : nm.value;
  no.addEventListener('input', () => {
    no.value = no.value.replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xfee0)).replace(/\D/g, '');
    const hit = m.get(no.value);
    if (hit && (!nm.value || nm.value === auto)) { nm.value = hit; auto = hit; } else if (!hit && nm.value && nm.value === auto) { nm.value = ''; auto = ''; }
  });
  nm.addEventListener('change', () => { if (!no.value) for (const [n, s] of m) if (s === nm.value) { no.value = n; break; } });
}

/* 品目 */
const itemRow = it => `<div class="item" data-item="${esc(it.id)}"><input class="in" name="iname" autocomplete="off" aria-label="品目の内容" placeholder="内容" value="${esc(it.name)}"><input class="in n" name="iqty" inputmode="numeric" maxlength="5" autocomplete="off" aria-label="数量" placeholder="数量" value="${esc(it.qty)}"><button type="button" data-act="item-del" aria-label="この品目を消す">${ico('trash')}</button></div>`;
const blankItem = () => ({ id: newId().slice(0, 8), name: '', qty: '' });
function itemFields(items) {
  return `<fieldset><legend>品目</legend><div class="chips col">${CONTENTS.map(c => `<button type="button" data-act="item-chip" data-v="${esc(c)}">${esc(c)}</button>`).join('')}</div><div id="items">${(items.length ? items : [blankItem()]).map(itemRow).join('')}</div><button type="button" class="text" style="padding-left:0" data-act="item-add">${ico('plus')}品目を追加</button></fieldset>`;
}
function readItems(f) {
  return $$('.item', f).map(r => ({ id: r.dataset.item, name: $('[name=iname]', r).value.trim(), qty: half($('[name=iqty]', r).value) })).filter(i => i.name || i.qty);
}
const half = s => s.trim().replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xfee0));

function storeForm(old) {
  const r = old || { number: '', name: '', rentalCarts: 0, rentalOricons: 0 };
  const f = openForm(old ? '店舗を編集' : '店舗を追加', storeFields(r) + `<div class="two">${stepField('レンタルカゴ車', 'rc', r.rentalCarts)}${stepField('レンタルオリコン', 'ro', r.rentalOricons)}</div>` + (old ? extra('store-del', old.id, 'trash', '店舗を削除') : ''), '保存', f => {
    const id = saveForm('store.save', old, { number: val(f, 'number'), name: val(f, 'name'), rentalCarts: num(f, 'rc'), rentalOricons: num(f, 'ro') }, '店舗を保存しました');
    return old ? undefined : () => { location.hash = '#/stores/' + id; };
  });
  wireStore(f);
}
function tripForm(old, storeId) {
  if (!old && !view.stores.length) return storeForm();
  const r = old || { storeId: storeId || (view.stores.length === 1 ? view.stores[0].id : ''), date: plusDays(1), time: '' };
  const fixed = Core.find(view.stores, r.storeId); // 店舗の中から作るときは選び直さない
  const freq = new Map(); view.trips.forEach(t => freq.set(t.time, (freq.get(t.time) || 0) + 1));
  const times = [...new Set([...[...freq].sort((a, b) => b[1] - a[1]).map(x => x[0]), '09:00', '13:00', '15:00'])].slice(0, 5).sort();
  openForm(old ? '便の日時を変更' : fixed ? fixed.name + ' に便を追加' : '便を追加',
    (fixed ? '' : field('店舗', `<select class="in" name="store"><option value="">選んでください</option>${[...view.stores].sort(byNo).map(s => `<option value="${esc(s.id)}">${full(s)}</option>`).join('')}</select>`)) +
    `<div>${field('日付', `<input class="in" type="date" name="date" value="${esc(r.date)}">`)}<div class="chips">${[['今日', 0], ['明日', 1], ['あさって', 2]].map(([t, n]) => `<button type="button" data-act="fill" data-n="date" data-v="${plusDays(n)}">${t}</button>`).join('')}</div></div>
    <div>${field('時間', `<input class="in" type="time" name="time" value="${esc(r.time)}">`)}<div class="chips">${times.map(t => `<button type="button" data-act="fill" data-n="time" data-v="${esc(t)}">${esc(timeLabel(t))}</button>`).join('')}</div></div>`, '保存', f => {
      const sid = fixed ? fixed.id : val(f, 'store');
      if (!sid) throw new Error('店舗を選んでください');
      if (!val(f, 'time')) throw new Error('時間を入れてください');
      const set = { storeId: sid, date: val(f, 'date'), time: val(f, 'time').slice(0, 5) };
      const id = saveForm('trip.save', old, set, '便を保存しました');
      return old ? undefined : () => { ui.when = set.date >= ymd(new Date()) ? 'next' : 'past'; location.hash = '#/trips/' + id; };
    });
}
function shipForm(old, tripId) {
  const r = old || { number: '', name: '', carts: 0, oricons: 0, items: [] };
  const f = openForm(old ? '明細を編集' : '明細を追加', storeFields(r) + (old && old.requestId ? '' : '<p class="note">空カゴ車の返却などは、店舗を空のまま保存できます</p>') + itemFields(r.items) + `<div class="two">${stepField('カゴ車', 'carts', r.carts)}${stepField('オリコン', 'oricons', r.oricons)}</div>` + (old ? extra('ship-del', old.id, old.requestId ? 'undo' : 'trash', old.requestId ? '便から外して依頼に戻す' : '明細を削除') : ''), '保存', f => {
    const set = { number: val(f, 'number'), name: val(f, 'name'), carts: num(f, 'carts'), oricons: num(f, 'oricons'), items: readItems(f) };
    if (!old) set.tripId = tripId;
    saveForm('ship.save', old, set, '明細を保存しました');
  });
  wireStore(f);
}
function reqForm(old) {
  const r = old || { date: ymd(new Date()), number: '', name: '', items: [] };
  const f = openForm(old ? '依頼を編集' : '依頼を追加', storeFields(r) + itemFields(r.items) + field('入力日', `<input class="in" type="date" name="date" value="${esc(r.date)}">`) + (old ? (old.shipmentId ? extra('req-un', old.id, 'undo', '未振分に戻す') : '') + extra('req-del', old.id, 'trash', '依頼を削除') : ''), '保存', f => {
    saveForm('req.save', old, { number: val(f, 'number'), name: val(f, 'name'), items: readItems(f), date: val(f, 'date') }, '依頼を保存しました');
    if (!old) { ui.req = 'open'; ui.find = ''; render(); }
  });
  wireStore(f);
}
function tripPicks(list, sel) {
  return `<fieldset><legend>便</legend>${list.map(t => { const L = Core.load(view, t.id); return `<label class="pick"><input type="radio" name="trip" value="${esc(t.id)}" ${t.id === sel ? 'checked' : ''}><span><span class="sub n">${esc(storeOf(t.storeId).name)}　${dayLabel(t.date)}</span>${dep(t, L)}</span></label>`; }).join('')}</fieldset>`;
}
const upcoming = () => view.trips.filter(t => t.date >= ymd(new Date())).sort(byTime);
function assignForm(r) {
  const list = upcoming();
  if (!list.length) return toast('今日以降の便がありません', '便を追加', () => tripForm());
  openForm(`${r.number} ${r.name} を振り分け`, `<p>${esc(Core.summary(r.items))}</p><div class="two">${stepField('カゴ車', 'carts', 0)}${stepField('オリコン', 'oricons', 0)}</div>${tripPicks(list, list.length === 1 ? list[0].id : '')}`, '振り分け', f => {
    if (!val(f, 'trip')) throw new Error('便を選んでください');
    const tripId = val(f, 'trip');
    dispatch({ type: 'req.assign', id: r.id, shipmentId: newId(), tripId, carts: num(f, 'carts'), oricons: num(f, 'oricons') });
    const over = Core.load(view, tripId).carts - TRUCK_LIMIT;
    toast(over > 0 ? `振り分けました。カゴ車が${over}台オーバーしています` : '振り分けました', '便を見る', () => { location.hash = '#/trips/' + tripId; });
  });
}
/** 明細を別の便へ移す。行き先を押すだけで移り、台数・品目・準備のチェックはそのまま。 */
function moveForm(ship) {
  const from = Core.find(view.trips, ship.tripId) || {};
  const list = upcoming().filter(t => t.id !== ship.tripId);
  if (!list.length) return toast('ほかに今日以降の便がありません', '便を追加', () => tripForm(null, from.storeId));
  list.sort((a, b) => (b.storeId === from.storeId) - (a.storeId === from.storeId) || byTime(a, b)); // 同じ店舗の便を先に
  openForm('どの便に移しますか？', `<p>${full(ship) || '店舗なし'}<br><span class="sub">カゴ車 ${ship.carts}台　オリコン ${ship.oricons}個</span></p><div>${list.map(t => `<button type="button" class="pick to" data-act="ship-to" data-id="${esc(ship.id)}" data-trip="${esc(t.id)}"><span class="sub n">${esc(storeOf(t.storeId).name)}　${dayLabel(t.date)}</span>${dep(t, Core.load(view, t.id))}</button>`).join('')}</div>`, '', () => false);
}
/** 商品集計を別の便へ移す。超過しているときは、超過分をあらかじめ入れておく。 */
function sumMoveForm(tripId) {
  const from = Core.find(view.trips, tripId), cls = clsOf(tripId), L = Core.load(view, tripId);
  const have = CATEGORIES.map(c => ({ c, ...Core.getSummary(view, tripId, cls, c) })).filter(x => x.carts || x.oricons);
  const list = upcoming().filter(t => t.id !== tripId).sort((a, b) => (b.storeId === from.storeId) - (a.storeId === from.storeId) || byTime(a, b));
  if (!list.length) return toast('ほかに今日以降の便がありません', '便を追加', () => tripForm(null, from.storeId));
  const over = Math.max(0, L.carts - TRUCK_LIMIT);
  const room = id => Math.max(0, TRUCK_LIMIT - Core.load(view, id).carts);
  const first = list.find(t => room(t.id) >= Math.max(1, over)) || list.find(t => room(t.id)) || list[0];
  /** n台を下のカテゴリーから順に割り当てる */
  const plan = n => { const o = {}; [...have].reverse().forEach(x => { o[x.c] = Math.min(x.carts, n); n -= o[x.c]; }); return o; };
  const start = plan(Math.min(over, room(first.id)));
  const f = openForm('商品を別の便に移す', `${over ? `<p>カゴ車が<b class="warn">${over}台超過</b>しています。移す先の空きに合わせて、台数を入れてあります。</p>` : ''}<fieldset><legend>移す数</legend><div class="grid"><span></span><span class="h">カゴ車</span><span class="h">オリコン</span>${have.map(x => `<span>${x.c}<br><span class="sub n" style="font-size:12px">今 ${x.carts}台・${x.oricons}個</span></span>${stepper(x.c + 'のカゴ車を移す数', start[x.c], `name="c_${x.c}"`)}${stepper(x.c + 'のオリコンを移す数', 0, `name="o_${x.c}"`)}`).join('')}</div></fieldset>${tripPicks(list, first.id).replace('<legend>便</legend>', '<legend>移す先</legend>')}`, '移す', f => {
      const toId = val(f, 'trip');
      dispatch({ type: 'sum.move', tripId, toId, classification: cls, rows: have.map(x => ({ id: newId(), category: x.c, carts: num(f, 'c_' + x.c), oricons: num(f, 'o_' + x.c) })) }, moved(toId));
    });
  // 移す先を選び直したら、空きに合わせて入れ直す（自分で台数を変えたあとは触らない）
  let mine = false;
  f.addEventListener('click', e => { if (e.target.closest('.step button')) mine = true; });
  f.addEventListener('input', e => { if (e.target.closest('.step')) mine = true; });
  f.addEventListener('change', e => {
    if (e.target.name !== 'trip' || mine || !over) return;
    const p = plan(Math.min(over, room(e.target.value)));
    have.forEach(x => { const i = f.elements['c_' + x.c]; i.value = p[x.c]; i.classList.toggle('zero', !p[x.c]); });
  });
}
function moved(toId) {
  const t = Core.find(view.trips, toId);
  return `${dayLabel(t.date)} ${clock(t.time)} の便に移しました`;
}
function tallyForm(storeId, tripId) {
  const list = tripId ? view.trips.filter(t => t.id === tripId) : upcoming().filter(t => t.storeId === storeId);
  if (!list.length) return toast('この店舗には今日以降の便がありません', '便を追加', () => tripForm(null, storeId));
  openForm('集計を便に反映', `<p>${full(storeOf(storeId))} の集計を便に足し、店舗側は0に戻します。</p>${tripPicks(list, list.length === 1 ? list[0].id : '')}`, '反映', f => {
    const id = val(f, 'trip');
    if (!id) throw new Error('便を選んでください');
    const ids = {}; CATEGORIES.forEach(c => { ids[c] = newId(); });
    dispatch({ type: 'tally.apply', storeId, tripId: id, classification: MAIN, ids });
    const over = Core.load(view, id).carts - TRUCK_LIMIT;
    if (over > 0 && canMove()) toast(`反映しました。カゴ車が${over}台超過です`, '別の便に移す', () => { location.hash = '#/trips/' + id; sumMoveForm(id); });
    else toast('便に反映しました' + (over > 0 ? `。カゴ車が${over}台超過です` : ''));
  });
}

/* ============================================================ 押したときの動き */
function commitNumber(inp) {
  const s = half(inp.value);
  const v = /^\d{1,4}$/.test(s) ? Number(s) : s === '' ? 0 : null;
  if (v === null) { toast('0以上の整数で入力してください'); inp.value = inp.getAttribute('value'); return; }
  inp.value = v; inp.classList.toggle('zero', !v);
  const k = inp.dataset.num;
  if (!k || String(v) === inp.getAttribute('value')) return;
  const { id } = route(), cat = inp.dataset.cat;
  if (k === 'sum') act({ type: 'sum.set', tripId: id, classification: clsOf(id), rows: [{ id: newId(), category: cat, ...Core.getSummary(view, id, clsOf(id), cat), [inp.dataset.f]: v }] });
  else { const t = Core.find(view.tallies, id + ':' + cat) || { carts: 0, oricons: 0 }; act({ type: 'tally.set', storeId: id, rows: [{ category: cat, carts: t.carts, oricons: t.oricons, [inp.dataset.f]: v }] }); }
}

const ACTS = {
  seg: d => { ui[d.k] = d.v; write('ui', ui); if (d.k === 'theme') setTheme(d.v); render(); },
  step: (d, b) => { const i = $('input', b.parentNode); i.value = Math.min(9999, Math.max(0, (Number(half(i.value)) || 0) + Number(d.d))); commitNumber(i); },
  close: () => dlg.close(),
  fill: (d, b) => { b.form.elements[d.n].value = d.v; },
  'item-add': () => { const x = el(itemRow(blankItem())); $('#items').append(x); $('input', x).focus(); },
  'item-del': (d, b) => { b.closest('.item').remove(); if (!$('.item', dlg)) $('#items').append(el(itemRow(blankItem()))); },
  'item-chip': d => { const free = $$('.item [name=iname]', dlg).find(i => !i.value.trim()); if (free) free.value = d.v; else $('#items').append(el(itemRow({ ...blankItem(), name: d.v }))); },
  'go-settings': () => { location.hash = '#/settings'; },
  'store-new': () => storeForm(),
  'store-edit': () => storeForm(Core.find(view.stores, route().id)),
  'store-del': () => {
    const s = Core.find(view.stores, route().id), n = tripsOf(s.id).length;
    ask('店舗を削除しますか？', `${s.number} ${s.name}` + (tallyOf(s.id).length ? ' と、まだ便に反映していない集計が消えます。' : ' を削除します。') + (n ? `便${n}件は消えず、「店舗が決まっていない便」に移ります。` : ''), '削除', () => { act({ type: 'store.delete', id: s.id }, '店舗を削除しました'); location.hash = '#/stores'; });
  },
  'trip-new': d => tripForm(null, d.store),
  'trip-menu': () => openForm('この便の操作', `<div class="menu"><button type="button" data-act="trip-edit">${ico('cal')}${Core.find(view.stores, Core.find(view.trips, route().id).storeId) ? '日時を変更' : '店舗と日時を決める'}</button><button type="button" data-act="print">${ico('print')}印刷</button>${conn.mode === 'gas' ? `<button type="button" data-act="pdf">${ico('pdf')}DriveにPDF保存</button>` : ''}<button type="button" data-act="trip-del">${ico('trash')}便を削除</button></div>`, '', () => false),
  'trip-edit': () => tripForm(Core.find(view.trips, route().id)),
  'trip-del': () => {
    const t = Core.find(view.trips, route().id), L = Core.load(view, t.id);
    ask('便を削除しますか？', `${dayLabel(t.date)} ${timeLabel(t.time)}` + (L.shipments.length || L.summaries.length ? ` の明細${L.shipments.length}件と商品集計も消えます。振り分けた依頼は未振分に戻ります。` : ' を削除します。'), '削除', () => { const to = Core.find(view.stores, t.storeId) ? t.storeId : 'none'; act({ type: 'trip.delete', id: t.id }, '便を削除しました'); location.hash = to === 'none' && !tripsOf('none').length ? '#/stores' : '#/stores/' + to; });
  },
  'ship-new': () => shipForm(null, route().id),
  'ship-edit': d => shipForm(Core.find(view.shipments, d.id)),
  done: d => doneForm(d.type, d.id, d.item),
  'ship-all': d => act({ type: 'ship.ready', id: d.id, ready: true }),
  'ship-del': d => { dlg.close(); const s = Core.find(view.shipments, d.id); act({ type: 'ship.delete', id: d.id }, s.requestId ? '依頼を未振分に戻しました' : '明細を削除しました'); },
  'sum-move': () => sumMoveForm(route().id),
  'ship-move': d => moveForm(Core.find(view.shipments, d.id)),
  'ship-to': d => {
    dlg.close();
    const t = Core.find(view.trips, d.trip), s = Core.find(view.shipments, d.id);
    if (!t || !s) return toast('便または明細が見つかりません。ほかの端末で削除された可能性があります');
    const over = Core.load(view, t.id).carts + s.carts - TRUCK_LIMIT;
    act({ type: 'ship.save', id: s.id, set: { tripId: t.id } }, `${dayLabel(t.date)} ${clock(t.time)} の便に移しました` + (over > 0 ? `。カゴ車が${over}台超過です` : ''));
  },
  'req-new': () => reqForm(),
  'req-edit': d => reqForm(Core.find(view.requests, d.id)),
  'req-assign': d => assignForm(Core.find(view.requests, d.id)),
  'req-un': d => { dlg.close(); act({ type: 'req.unassign', id: d.id }, '未振分に戻しました'); },
  'req-del': d => { dlg.close(); const r = Core.find(view.requests, d.id); act({ type: 'req.delete', id: d.id }, r.shipmentId ? '依頼を削除しました。便の明細は残っています' : '依頼を削除しました'); },
  'tally-apply': d => tallyForm(d.store, d.trip),
  print: () => { dlg.close(); const t = document.title, r = Core.find(view.trips, route().id); fitSheet(r.id); document.title = `回収便_${r.date.replace(/-/g, '')}_${r.time.replace(':', '')}`; window.print(); document.title = t; },
  pdf: async (d, b) => {
    dlg.close();
    if (q.ops.length) { releaseHolds(); sync(); return toast('保存が終わってからもう一度押してください'); }
    const id = route().id; b.disabled = true; toast('PDFを作っています');
    let r; try { r = await call({ action: 'pdf', tripId: id, fit: fitSheet(id) }, 90000); } catch (e) { r = null; }
    b.disabled = false;
    if (r && r.ok && /^https:\/\//.test(r.url)) toast('DriveにPDFを保存しました', '開く', () => window.open(r.url, '_blank', 'noopener')); else toast('PDFを作れませんでした。' + (r ? r.error : '電波を確認してください'));
  },
  'sync-now': () => { tries = 0; releaseHolds(); sync(); render(); },
  'failed-clear': () => { failed = []; write('failed', failed); render(); },
  share: async () => {
    const link = location.href.split('#')[0] + '#setup=' + encodeURIComponent(JSON.stringify({ url: conn.url, pass: conn.pass }));
    try { if (navigator.share) await navigator.share({ title: '備品送付管理', url: link }); else { await navigator.clipboard.writeText(link); toast('接続リンクをコピーしました'); } } catch (e) { if (e.name !== 'AbortError') openForm('接続リンク', field('長押しでコピーしてください', `<input class="in" readonly value="${esc(link)}">`), '閉じる', () => {}); }
  },
  local: () => connect({ mode: 'local' }),
  disconnect: () => {
    const local = conn.mode === 'local';
    ask(local ? 'お試しを終えますか？' : '接続を解除しますか？', local ? 'お試しで入れたデータは消えます。' : q.ops.length ? `まだ送れていない操作が${q.ops.length}件あり、解除すると消えます。` : 'スプレッドシートのデータは残ります。', local ? '終える' : '解除', () => connect(null));
  }
};

/** 接続先を切り替える。端末のデータは空にして、つなぎ先から読み直す。 */
function connect(c) {
  conn = c; busy = false; status = 'ok'; problem = ''; tries = 0;
  q = { client: newId().replace(/-/g, '').slice(0, 24), next: 1, sent: 0, ops: [] };
  saved = { state: Core.emptyState(), digest: '', at: 0 }; failed = [];
  write('conn', conn); write('base', saved); write('failed', failed); saveQueue(); rebuild();
  if (c && navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  location.hash = '#/stores'; render(); sync();
}
function parseSetup(s) {
  const m = /#setup=(.+)$/.exec(s);
  if (!m) return null;
  try { return JSON.parse(decodeURIComponent(m[1])); } catch (e) { throw new Error('接続リンクが途中で切れています。もう一度コピーしてください'); }
}
const okUrl = u => /^https:\/\/script\.google\.com\/(a\/macros\/[^/]+|macros)\/s\/[\w-]+\/exec$/.test(u);
async function tryConnect(url, pass) {
  if (!okUrl(url)) throw new Error('サーバーURLは https://script.google.com/ で始まり /exec で終わるものを入れてください');
  if (!pass) throw new Error('合言葉を入力してください');
  const before = conn;
  conn = { mode: 'gas', url, pass };
  let r;
  try { r = await call({ action: 'sync', ops: [], have: '' }, 60000); } catch (e) { r = null; } finally { conn = before; }
  if (!r) throw new Error('つながりません。電波とURL、デプロイの「アクセスできるユーザー：全員」を確認してください');
  if (!r.ok) throw new Error(r.error);
  connect({ mode: 'gas', url, pass });
}

document.addEventListener('click', e => {
  const b = e.target.closest('[data-act]');
  if (b && ACTS[b.dataset.act]) ACTS[b.dataset.act](b.dataset, b);
});
document.addEventListener('focusin', e => { if (e.target.closest('.step') && e.target.tagName === 'INPUT') e.target.select(); });
document.addEventListener('change', e => {
  const t = e.target, d = t.dataset;
  if (t.closest('.step')) commitNumber(t);
  else if (d.chk) act({ type: d.chk + '.ready', id: d.id, itemId: d.item, ready: t.checked });
});
document.addEventListener('input', e => { if (e.target.dataset.ui === 'find' && !e.isComposing) { ui.find = e.target.value; render(); } });
document.addEventListener('compositionend', e => { if (e.target.dataset && e.target.dataset.ui === 'find') { ui.find = e.target.value; render(); } });
document.addEventListener('submit', async e => {
  if (e.target.id !== 'connect') return;
  e.preventDefault();
  const f = e.target, btn = $('button', f), err = $('.err', f);
  btn.disabled = true; err.textContent = 'つないでいます…';
  try { const s = parseSetup(val(f, 'url')); await tryConnect(s ? s.url : val(f, 'url'), s ? s.pass : val(f, 'pass')); } catch (x) { err.textContent = x.message; btn.disabled = false; }
});

let page = '';
function onRoute() {
  if (location.hash.startsWith('#setup=')) return openSetup();
  if (dlg.open) dlg.close();
  render();
  const r = route();
  if (page !== r.tab + r.id) { page = r.tab + r.id; scrollTo(0, 0); }
}
function openSetup() {
  let s = null, bad = '';
  try { s = parseSetup(location.hash); } catch (e) { bad = e.message; }
  history.replaceState(null, '', location.pathname + '#/stores'); // 合言葉を履歴に残さない
  onRoute();
  if (!s) return toast(bad);
  if (conn && conn.url === s.url && conn.pass === s.pass) return toast('すでにつながっています');
  const same = conn && conn.url === s.url; // 合言葉だけ新しくなった場合は、未送信の入力を残す
  openForm('スプレッドシートにつなぐ', `<p>この接続リンクのデータにつなぎます。知っている人から受け取ったリンクだけを使ってください。</p>${conn && !same ? `<p class="warn">今の接続先は解除されます。${q.ops.length ? `未送信の${q.ops.length}件は消えます。` : ''}</p>` : ''}`, 'つなぐ', f => {
    const btn = $('.acts .main', f), err = $('.err', f);
    if (same) { conn = { mode: 'gas', url: s.url, pass: s.pass }; write('conn', conn); tries = 0; sync(); return; }
    btn.disabled = true; err.textContent = 'つないでいます…';
    tryConnect(s.url, s.pass).then(() => { if (dlg.open) dlg.close(); }, e => { err.textContent = e.message; btn.disabled = false; });
    return false;
  });
}
addEventListener('hashchange', onRoute);
onRoute();
sync();

/** 印刷する紙面を作り、1枚に収まる大きさを探す。読みにくいほど小さくなるなら縮めず、2枚以上にする */
function fitSheet(tripId) {
  const p = $('#print');
  p.innerHTML = Core.sheetHtml(view, tripId);
  const set = k => { const z = Core.sheetStyle(k); p.style.setProperty('--pf', z.font); p.style.setProperty('--pp', z.pad); p.style.setProperty('--pl', z.line); };
  const page = 248 * 96 / 25.4; // A4とレターの両方に収まる高さ
  let fit = 1;
  p.className = 'measure';
  for (let k = 100; k >= 73; k -= 3) { set(k / 100); if (p.offsetHeight <= page) { fit = k / 100; break; } }
  p.className = '';
  set(fit);
  return fit;
}
const VERSION = 'soufu-v22'; // sw.js の CACHE と同じ番号にする
/** 開いたままの画面も、新しい版が出たら自動で切り替える。入力中・取り消し待ち・操作中は待つ */
function keepFresh(sw) {
  let had = !!sw.controller, timer = 0, touched = 0;
  const swap = () => {
    const a = document.activeElement;
    if (dlg.open || $('#reuse') || $('#connect') || q.ops.some(o => o.hold > Date.now()) || (a && /INPUT|SELECT|TEXTAREA/.test(a.tagName) && a.type !== 'checkbox')) return;
    if (!document.hidden && Date.now() - touched < 5000) return;
    clearInterval(timer);
    location.reload();
  };
  ['pointerdown', 'keydown', 'scroll'].forEach(n => addEventListener(n, () => { touched = Date.now(); }, { passive: true, capture: true }));
  const found = () => { if (!timer) { timer = setInterval(swap, 1000); swap(); } };
  const watch = look => {
    document.addEventListener('visibilitychange', () => { if (!document.hidden) look(); });
    addEventListener('focus', look);
    setInterval(look, 10 * 60000);
  };
  sw.addEventListener('controllerchange', () => { if (had) found(); had = true; });
  sw.register('sw.js', { updateViaCache: 'none' }).then(reg => {
    watch(() => { if (navigator.onLine) reg.update().catch(() => {}); });
  }, () => {
    // 登録できないブラウザでは、版の番号を比べる。古いファイルが使い回されないよう、取り直してから切り替える
    const look = async () => {
      try {
        const r = await fetch('sw.js', { cache: 'no-store' }), v = r.ok && ((await r.text()).match(/soufu-v\d+/) || [])[0];
        if (!v || v === VERSION || sessionStorage['soufu.tried'] === v) return;
        await Promise.all(['./', 'index.html', 'style.css', 'theme.js', 'core.js', 'app.js'].map(async f => { if (!(await fetch(f, { cache: 'reload' })).ok) throw 0; }));
        sessionStorage['soufu.tried'] = v; // 同じ版で読み込み直しを繰り返さない
        found();
      } catch (e) { /* 次の確認でもう一度ためす */ }
    };
    look(); watch(look);
  });
}
if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) keepFresh(navigator.serviceWorker);
