/**
 * 備品送付管理 サーバー側（v17 / GitHub Pages版）
 *
 * スプレッドシートに紐づくスクリプト（拡張機能 > Apps Script）として使う。
 * 画面は GitHub Pages にあり、このスクリプトはデータの読み書きだけを受け持つ。
 * シートの構成は v16 と同じなので、これまでのデータをそのまま使える。
 *
 * このファイルは tools/build.mjs が作る。直接直さず tools/server.js と core.js を直すこと。
 */

var PDF_FOLDER_NAME = '備品送付管理PDF';
var SETUP_KEY = 'SETUP_V17';
var SETUP_VERSION = '1';
var LOCK_WAIT_MS = 25000;

var SHEETS = {
  stores: {
    name: '店舗', headers: ['ID', '店舗番号', '店舗名', 'レンタルカゴ車', 'レンタルオリコン'], text: [1, 2, 3],
    read: function (r) { return { id: String(r[0]), number: num3_(r[1]), name: String(r[2]), rentalCarts: n_(r[3]), rentalOricons: n_(r[4]) }; },
    row: function (o) { return [o.id, o.number, o.name, o.rentalCarts, o.rentalOricons]; }
  },
  trips: {
    name: '便', headers: ['ID', '店舗ID', '日付', '時間'], text: [1, 2, 3, 4],
    read: function (r) { return { id: String(r[0]), storeId: String(r[1]), date: date_(r[2]), time: time_(r[3]) }; },
    row: function (o) { return [o.id, o.storeId, o.date, o.time]; }
  },
  shipments: {
    name: '明細', headers: ['ID', '便ID', '店舗番号', '店舗名', 'カゴ車', 'オリコン', '内容', '依頼ID', '準備', '品目'], text: [1, 2, 3, 4, 7, 8, 10],
    read: function (r) {
      return { id: String(r[0]), tripId: String(r[1]), number: num3_(r[2]), name: String(r[3]), carts: n_(r[4]), oricons: n_(r[5]),
        items: items_(r[9], r[6], r[8]), requestId: String(r[7] || '') };
    },
    row: function (o) {
      return [o.id, o.tripId, o.number, o.name, o.carts, o.oricons, Core.summary(o.items), o.requestId || '',
        Core.allReady(o.items), JSON.stringify(o.items)];
    }
  },
  summaries: {
    name: '集計', headers: ['ID', '便ID', '分類', 'カテゴリー', 'カゴ車', 'オリコン'], text: [1, 2, 3, 4],
    read: function (r) { return { id: String(r[0]), tripId: String(r[1]), classification: String(r[2]), category: String(r[3]), carts: n_(r[4]), oricons: n_(r[5]) }; },
    row: function (o) { return [o.id, o.tripId, o.classification, o.category, o.carts, o.oricons]; }
  },
  requests: {
    name: '依頼', headers: ['ID', '入力日', '店舗番号', '店舗名', '内容', '明細ID', '品目'], text: [1, 2, 3, 4, 5, 6, 7],
    read: function (r) {
      return { id: String(r[0]), date: date_(r[1]), number: num3_(r[2]), name: String(r[3]), items: items_(r[6], r[4], false), shipmentId: String(r[5] || '') };
    },
    row: function (o) { return [o.id, o.date, o.number, o.name, Core.summary(o.items), o.shipmentId || '', JSON.stringify(o.items)]; }
  },
  tallies: {
    name: 'カテゴリー集計', headers: ['ID', '店舗ID', 'カテゴリー', 'カゴ車', 'オリコン'], text: [1, 2, 3],
    read: function (r) { return { id: String(r[0]), storeId: String(r[1]), category: String(r[2]), carts: n_(r[3]), oricons: n_(r[4]) }; },
    row: function (o) { return [o.id, o.storeId, o.category, o.carts, o.oricons]; }
  }
};

/* ============================================================
 * スプレッドシートのメニュー
 * ============================================================ */

function onOpen() {
  SpreadsheetApp.getUi().createMenu('備品送付管理')
    .addItem('合言葉を表示', 'showPasscode')
    .addItem('合言葉を作り直す', 'resetPasscode')
    .addToUi();
}

/** 合言葉を表示する。まだ無ければ作る。 */
function showPasscode() {
  var props = PropertiesService.getScriptProperties();
  var pass = props.getProperty('PASSCODE');
  if (!pass) {
    pass = newPasscode_();
    props.setProperty('PASSCODE', pass);
  }
  SpreadsheetApp.getUi().alert('アプリの合言葉', pass + '\n\nアプリの接続画面に入力してください。知っている人は全データを見て変更できます。', SpreadsheetApp.getUi().ButtonSet.OK);
}

/** 合言葉を変える。つないでいた端末はすべて入れ直しになる。 */
function resetPasscode() {
  var ui = SpreadsheetApp.getUi();
  var ans = ui.alert('合言葉を作り直しますか？', '今つながっている端末は、新しい合言葉を入れるまで使えなくなります。', ui.ButtonSet.OK_CANCEL);
  if (ans !== ui.Button.OK) return;
  PropertiesService.getScriptProperties().setProperty('PASSCODE', newPasscode_());
  showPasscode();
}

function newPasscode_() {
  return (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, '').slice(0, 24).replace(/(.{6})(?=.)/g, '$1-');
}

/* ============================================================
 * 通信の入口
 * ============================================================ */

function doGet() {
  return ContentService.createTextOutput('備品送付管理のサーバーは動いています。画面はGitHub PagesのURLから開いてください。');
}

/**
 * 受け取る内容: { action: 'sync' | 'pdf', pass, client, ops, have, tripId }
 */
function doPost(e) {
  try {
    var req = JSON.parse(e.postData.contents);
    var pass = PropertiesService.getScriptProperties().getProperty('PASSCODE');
    if (!pass) return json_({ ok: false, code: 'nopass', error: 'スプレッドシートのメニュー「備品送付管理 > 合言葉を表示」を先に実行してください' });
    if (String(req.pass || '') !== pass) return json_({ ok: false, code: 'auth', error: '合言葉が違います' });
    if (req.action === 'pdf') return json_(createPdf_(String(req.tripId), req.fit));
    return json_(sync_(req));
  } catch (err) {
    console.error(err && err.stack || err);
    return json_({ ok: false, code: 'error', error: String(err && err.message || err) });
  }
}

function json_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

/**
 * 端末にたまった操作を順に適用し、最新のデータを返す。
 * 操作には端末ごとの通し番号(seq)があり、適用済みの番号は飛ばす。
 * そのため、通信が切れて同じ操作が再送されても二重にならない。
 */
function sync_(req) {
  var ops = req.ops || [];
  if (!ops.length) {
    ensureSheets_(false);
    return reply_(readAll_().state, req.have, []);
  }
  if (!/^[\w\-]{8,40}$/.test(String(req.client))) throw new Error('端末IDが不正です');

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(LOCK_WAIT_MS)) return { ok: false, code: 'busy', error: 'ほかの端末が保存中です' };
  try {
    ensureSheets_(true);
    var props = PropertiesService.getScriptProperties();
    var seqKey = 'seq_' + req.client;
    var last = Number(props.getProperty(seqKey) || 0);
    var data = readAll_();
    var results = [];
    ops.forEach(function (op) {
      if (op.seq <= last) { results.push({ seq: op.seq, ok: true }); return; }
      try {
        Core.applyOp(data.state, op);
        results.push({ seq: op.seq, ok: true });
      } catch (err) {
        results.push({ seq: op.seq, ok: false, error: String(err && err.message || err) });
      }
      last = op.seq;
    });
    Core.KEYS.forEach(function (k) { writeChanges_(k, data.raw[k], data.before[k], data.state[k]); });
    // ロックを放す前に必ず書き込みを確定させる（次の端末が古い行を読むと行がずれるため）
    SpreadsheetApp.flush();
    props.setProperty(seqKey, String(last));
    return reply_(data.state, req.have, results);
  } finally {
    lock.releaseLock();
  }
}

/** 端末が持っているデータと同じなら本文を省く。 */
function reply_(state, have, results) {
  var body = JSON.stringify(state);
  var digest = Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, body, Utilities.Charset.UTF_8));
  // cats: このサーバーが受け付けるカテゴリー。画面はこれを見て、使えるものだけを出す
  var out = { ok: true, digest: digest, results: results, cats: Core.CATEGORIES, can: ['sum.move', 'done'] };
  if (digest !== have) out.state = state;
  return out;
}

/* ============================================================
 * シートの読み書き
 * ============================================================ */

function sheet_(key) {
  var s = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEETS[key].name);
  if (!s) throw new Error('シートがありません: ' + SHEETS[key].name);
  return s;
}

function ensureSheets_(locked) {
  var props = PropertiesService.getScriptProperties();
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  if (props.getProperty(SETUP_KEY) === SETUP_VERSION) {
    var names = ss.getSheets().map(function (s) { return s.getName(); });
    if (Core.KEYS.every(function (k) { return names.indexOf(SHEETS[k].name) >= 0; })) return;
  }
  var lock = locked ? null : LockService.getScriptLock();
  if (lock) lock.waitLock(LOCK_WAIT_MS);
  try {
    Core.KEYS.forEach(function (k) {
      var def = SHEETS[k];
      var s = ss.getSheetByName(def.name) || ss.insertSheet(def.name);
      if (s.getMaxColumns() < def.headers.length) s.insertColumnsAfter(s.getMaxColumns(), def.headers.length - s.getMaxColumns());
      s.getRange(1, 1, 1, def.headers.length).setValues([def.headers]);
      s.setFrozenRows(1);
      // 日付や番号に自動変換されないよう、文字の列は文字列書式にする
      def.text.forEach(function (c) { s.getRange(1, c, s.getMaxRows(), 1).setNumberFormat('@'); });
    });
    SpreadsheetApp.flush();
    props.setProperty(SETUP_KEY, SETUP_VERSION);
  } finally {
    if (lock) lock.releaseLock();
  }
}

/** 全シートを1回ずつ読む。before は変更検出のための、読んだ時点の行。 */
function readAll_() {
  var out = { raw: {}, before: {}, state: {} };
  Core.KEYS.forEach(function (k) {
    var def = SHEETS[k], s = sheet_(k), last = s.getLastRow();
    var raw = last < 2 ? [] : s.getRange(2, 1, last - 1, def.headers.length).getValues();
    var seen = {};
    out.raw[k] = raw;
    out.before[k] = {};
    out.state[k] = [];
    raw.forEach(function (r) {
      var id = String(r[0] === null ? '' : r[0]);
      if (!id || seen[id]) return;
      seen[id] = true;
      var rec = def.read(r);
      out.state[k].push(rec);
      out.before[k][id] = JSON.stringify(def.row(rec));
    });
  });
  return out;
}

/** 変わった行だけを書く。更新 → 追加 → 削除（下から）の順。 */
function writeChanges_(key, raw, before, records) {
  var def = SHEETS[key], width = def.headers.length;
  var now = {};
  var added = [];
  records.forEach(function (rec) {
    var row = def.row(rec);
    now[rec.id] = row;
    if (!before.hasOwnProperty(rec.id)) added.push(row);
  });
  var dels = [], updates = [];
  raw.forEach(function (r, i) {
    var id = String(r[0] === null ? '' : r[0]);
    if (!id) return;
    if (!now.hasOwnProperty(id)) dels.push(i + 2);
    else if (JSON.stringify(now[id]) !== before[id]) updates.push([i + 2, now[id]]);
  });
  if (!dels.length && !updates.length && !added.length) return;

  var s = sheet_(key);
  updates.forEach(function (u) { s.getRange(u[0], 1, 1, width).setValues([u[1]]); });
  if (added.length) {
    var start = raw.length + 2;
    var lack = start + added.length - 1 - s.getMaxRows();
    if (lack > 0) s.insertRowsAfter(s.getMaxRows(), lack + 100);
    def.text.forEach(function (c) { s.getRange(start, c, added.length, 1).setNumberFormat('@'); });
    s.getRange(start, 1, added.length, width).setValues(added);
  }
  // 固定行（見出し）以外をすべて消すことはできないので、足りなければ空行を足しておく
  if (dels.length && s.getMaxRows() - 1 <= dels.length) s.insertRowsAfter(s.getMaxRows(), 100);
  for (var i = dels.length - 1; i >= 0;) {
    var end = dels[i], from = end;
    while (i > 0 && dels[i - 1] === from - 1) { i--; from--; }
    s.deleteRows(from, end - from + 1);
    i--;
  }
}

/* ---------- セルの値をアプリの形式に直す ---------- */

function n_(v) { var n = Number(v); return isNaN(n) ? 0 : n; }
/** 数値で入っている店舗番号は3桁にそろえる（12 → 012）。4桁はそのまま */
function num3_(v) { return typeof v !== 'number' ? String(v) : v < 1000 ? ('000' + v).slice(-3) : String(v); }
function isDate_(v) { return Object.prototype.toString.call(v) === '[object Date]' && !isNaN(v.getTime()); }
function fmt_(v, f) {
  var tz = SpreadsheetApp.getActiveSpreadsheet().getSpreadsheetTimeZone() || Session.getScriptTimeZone();
  return Utilities.formatDate(v, tz, f);
}
function date_(v) { return isDate_(v) ? fmt_(v, 'yyyy-MM-dd') : String(v).trim(); }
function time_(v) {
  if (isDate_(v)) return fmt_(v, 'HH:mm');
  var t = String(v).trim();
  return /^\d:\d{2}$/.test(t) ? '0' + t : t;
}
function yes_(v) { return v === true || v === 1 || /^(true|1)$/i.test(String(v)); }
/** 品目の列(JSON)を読む。古いデータは内容の列を1品目として扱う。 */
function items_(json, content, ready) {
  var arr = null;
  try { arr = json ? JSON.parse(json) : null; } catch (e) { arr = null; }
  if (Array.isArray(arr) && arr.length) {
    return arr.map(function (it, i) {
      var noQty = it.qty === '' || it.qty === null || it.qty === undefined;
      return { id: String(it.id || 'i' + i), name: String(it.name || ''), qty: noQty ? '' : n_(it.qty), ready: !!it.ready, done: n_(it.done) || '' };
    });
  }
  return content ? [{ id: 'i0', name: String(content), qty: '', ready: yes_(ready), done: '' }] : [];
}

/* ============================================================
 * PDF（Driveへ保存）
 * ============================================================ */

/** fit: 1枚に収めるための縮小率。画面側で測った値が届く */
function createPdf_(tripId, fit) {
  ensureSheets_(false);
  var st = readAll_().state;
  var body = Core.sheetHtml(st, tripId);
  var trip = Core.find(st.trips, tripId);
  var z = Core.sheetStyle(fit);
  var html = '<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8"><style>' +
    'body{font-family:sans-serif;color:#000;margin:4mm;overflow-wrap:anywhere;font-size:' + z.font + ';line-height:' + z.line + '}' +
    'h1{font-size:1.45em;margin:0}h2{font-size:1.09em;margin:1.2em 0 .4em}p{margin:0}' +
    'table{border-collapse:collapse;width:100%}th,td{border:1px solid #000;padding:' + z.pad + ' .55em;text-align:left}tr{break-inside:avoid}th{white-space:nowrap}' +
    '.num{text-align:right;white-space:nowrap}.total{font-weight:bold}.over{border:2px solid #000;padding:0 .55em}.ng{font-weight:bold;border:2px solid #000;padding:0 .36em;white-space:nowrap}</style></head><body>' + body + '</body></html>';
  var name = ('回収便_' + trip.date.replace(/-/g, '') + '_' + trip.time.replace(':', ''))
    .replace(/[\\\/:*?"<>|]/g, '_') + '.pdf';
  var blob = HtmlService.createHtmlOutput(html).getAs(MimeType.PDF).setName(name);
  var it = DriveApp.getFoldersByName(PDF_FOLDER_NAME), folder = null;
  while (it.hasNext() && !folder) { var f = it.next(); if (!f.isTrashed()) folder = f; }
  var file = (folder || DriveApp.createFolder(PDF_FOLDER_NAME)).createFile(blob);
  return { ok: true, url: file.getUrl(), name: name };
}

/* ==== ここから下は core.js と同じ内容 ==== */

/**
 * 備品送付管理 共通ロジック
 * 画面（ブラウザ）とサーバー（Apps Script）が同じものを使う。
 * サーバー側へは tools/build.mjs が gas/Code.gs の末尾に取り込む。
 *
 * applyOp(state, op) は検証をすべて済ませてから state を書き換える。
 * エラーのときは state を変えずに例外を投げる。
 */
var Core = (function () {
  var TRUCK_LIMIT = 23; // 1トラックのカゴ車上限（台）
  var KEYS = ['stores', 'trips', 'shipments', 'summaries', 'requests', 'tallies'];
  var CONTENTS = ['店間移動商品', '返品商品', '什器', '備品'];
  var CLASSES = ['新店店間移動', '返品', '既存店店間移動'];
  var CATEGORIES = ['ヘルス', 'ビューティー', 'ホームニーズ', 'フーズ', 'タバコ', '返品', 'その他'];

  function emptyState() {
    var s = {};
    KEYS.forEach(function (k) { s[k] = []; });
    return s;
  }
  function find(list, id) {
    for (var i = 0; i < list.length; i++) if (String(list[i].id) === String(id)) return list[i];
    return null;
  }
  function need(list, id, label) {
    var r = find(list, id);
    if (!r) throw new Error(label + 'が見つかりません。ほかの端末で削除された可能性があります');
    return r;
  }
  function removeWhere(list, fn) {
    for (var i = list.length - 1; i >= 0; i--) if (fn(list[i])) list.splice(i, 1);
  }
  function put(list, rec) {
    for (var i = 0; i < list.length; i++) if (String(list[i].id) === String(rec.id)) { list[i] = rec; return; }
    list.push(rec);
  }

  /* ---------- 検証 ---------- */
  function clean(v) {
    // 先頭の「=」はシートで数式になるため全角にする
    return String(v === null || v === undefined ? '' : v).trim().replace(/^=/, '＝');
  }
  function text(v, label) {
    var t = clean(v);
    if (!t) throw new Error(label + 'を入力してください');
    return t;
  }
  function idText(v) {
    var t = String(v || '');
    if (!/^[\w:\-]{1,80}$/.test(t)) throw new Error('IDが不正です');
    return t;
  }
  function count(v, label) {
    var s = String(v === null || v === undefined ? '' : v).trim();
    if (!/^\d{1,5}$/.test(s)) throw new Error(label + 'は0以上の整数で入力してください');
    return Number(s);
  }
  function storeNumber(v) {
    var s = String(v === null || v === undefined ? '' : v);
    if (!/^\d{3,4}$/.test(s)) throw new Error('店舗番号は3桁か4桁の数字で入力してください');
    return s;
  }
  function date(v, label) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(v));
    var d = m && new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
    if (!m || d.getUTCMonth() !== +m[2] - 1 || d.getUTCDate() !== +m[3]) throw new Error(label + 'を正しく入力してください');
    return String(v);
  }
  function time(v) {
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(v))) throw new Error('時間を正しく入力してください');
    return String(v);
  }
  function oneOf(v, list, label) {
    if (list.indexOf(v) < 0) throw new Error(label + 'が不正です');
    return v;
  }

  /* ---------- 品目 ---------- */
  /** 品目を整える。準備状態は、同じ品目IDの現在の状態(prev)を引き継ぐ。 */
  /** 用意できた数。入れていなければ ''（チェックだけで管理） */
  function doneOf(it) { return it.done === undefined || it.done === null ? '' : it.done; }
  /** 用意できた数が足りているか。数量のない品目は、1つでも用意できれば済 */
  function enough(qty, done) { return qty === '' ? done > 0 : done >= qty; }
  function normItems(items, prev) {
    if (!items || !items.length) throw new Error('品目を1つ以上入力してください');
    var used = {};
    return items.map(function (it, i) {
      var id = String(it.id || 'i' + i);
      while (used[id]) id += '_';
      used[id] = true;
      var old = find(prev || [], id);
      var q = it.qty === '' || it.qty === null || it.qty === undefined ? '' : count(it.qty, '数量');
      var from = old || it, d = doneOf(from) === '' ? '' : count(from.done, '用意できた数');
      return { id: id, name: text(it.name, '品目の内容'), qty: q, ready: d === '' ? !!from.ready : enough(q, d), done: d };
    });
  }
  function copyItems(items) {
    return (items || []).map(function (it) { return { id: it.id, name: it.name, qty: it.qty, ready: !!it.ready, done: doneOf(it) }; });
  }
  function allReady(items) {
    return items.length > 0 && items.every(function (it) { return it.ready; });
  }
  function summary(items) {
    return (items || []).map(function (it) { return it.name + (it.qty === '' ? '' : ' ×' + it.qty); }).join('、');
  }

  /* ---------- 依頼と明細の連動 ---------- */
  /** 振分済みの依頼の品目を、明細と同じ内容にそろえる。 */
  function syncRequest(state, ship) {
    state.requests.forEach(function (r) {
      if (r.shipmentId === ship.id) r.items = copyItems(ship.items);
    });
  }
  /** 明細を消し、紐づく依頼を未振分に戻す（準備状態は残す）。 */
  function dropShipment(state, ship) {
    syncRequest(state, ship);
    state.requests.forEach(function (r) { if (r.shipmentId === ship.id) r.shipmentId = ''; });
    removeWhere(state.shipments, function (s) { return s.id === ship.id; });
  }
  function dropTrip(state, tripId) {
    state.shipments.filter(function (s) { return s.tripId === tripId; })
      .forEach(function (s) { dropShipment(state, s); });
    removeWhere(state.summaries, function (s) { return s.tripId === tripId; });
    removeWhere(state.trips, function (t) { return t.id === tripId; });
  }
  function merged(base, set) {
    var o = {}, k;
    for (k in base) o[k] = base[k];
    for (k in (set || {})) if (k !== 'id') o[k] = set[k];
    return o;
  }
  /** 新規なら初期値、編集なら今の値。編集中に消されていたらエラー。 */
  function baseOf(list, op, label, defaults) {
    var ex = find(list, op.id);
    if (ex) return ex;
    if (!op.isNew) need(list, op.id, label);
    defaults.id = idText(op.id);
    return defaults;
  }
  function markItems(items, op) {
    // チェックで済にすると数の記録は消える。数を入れたときは、足りていれば自動で済になる
    if (op.itemId === undefined) return items.map(function (it) { return it.ready && op.ready ? it : merged(it, { ready: !!op.ready, done: '' }); });
    need(items, op.itemId, '品目');
    var n = op.done === undefined ? 0 : count(op.done, '用意できた数');
    return items.map(function (it) {
      if (it.id !== op.itemId) return it;
      return op.done === undefined ? merged(it, { ready: !!op.ready, done: '' }) : merged(it, { ready: n > 0 && enough(it.qty, n), done: n || '' });
    });
  }

  /* ---------- 操作 ---------- */
  var OPS = {
    'store.save': function (st, op) {
      var b = baseOf(st.stores, op, '店舗', { number: '', name: '', rentalCarts: 0, rentalOricons: 0 });
      var m = merged(b, op.set);
      var rec = {
        id: b.id, number: storeNumber(m.number), name: text(m.name, '店舗名'),
        rentalCarts: count(m.rentalCarts, 'レンタルカゴ車'), rentalOricons: count(m.rentalOricons, 'レンタルオリコン')
      };
      if (rec.number !== b.number && st.stores.some(function (s) { return s.id !== rec.id && s.number === rec.number; })) {
        throw new Error('店舗番号 ' + rec.number + ' はすでに登録されています');
      }
      put(st.stores, rec);
    },
    'store.delete': function (st, op) {
      // 便は複数の店舗を回るので消さない（旧データに残る店舗の指定だけ外す）
      st.trips.forEach(function (t) { if (t.storeId === op.id) t.storeId = ''; });
      removeWhere(st.tallies, function (t) { return t.storeId === op.id; });
      removeWhere(st.stores, function (s) { return s.id === op.id; });
    },
    'trip.save': function (st, op) {
      var b = baseOf(st.trips, op, '便', { storeId: '', date: '', time: '' });
      var m = merged(b, op.set);
      // storeId は v16 までの項目。新しい便では空のまま
      put(st.trips, { id: b.id, storeId: String(m.storeId || ''), date: date(m.date, '日付'), time: time(m.time) });
    },
    'trip.delete': function (st, op) { dropTrip(st, op.id); },

    'ship.save': function (st, op) {
      var b = baseOf(st.shipments, op, '明細', { tripId: '', number: '', name: '', carts: 0, oricons: 0, items: [], requestId: '' });
      var m = merged(b, op.set);
      need(st.trips, m.tripId, '便');
      var free = !b.requestId && !clean(m.number);
      var rec = {
        // 空のカゴ車の返却などは店舗がないので、番号も店舗名も空でよい（依頼から振り分けた明細は必要）
        id: b.id, tripId: m.tripId, number: free ? '' : storeNumber(m.number), name: free ? clean(m.name) : text(m.name, '店舗名'),
        carts: count(m.carts, 'カゴ車'), oricons: count(m.oricons, 'オリコン'),
        items: normItems(m.items, b.items), requestId: b.requestId || ''
      };
      put(st.shipments, rec);
      syncRequest(st, rec);
    },
    'ship.ready': function (st, op) {
      var s = need(st.shipments, op.id, '明細');
      s.items = markItems(s.items, op);
      syncRequest(st, s);
    },
    'ship.delete': function (st, op) {
      var s = find(st.shipments, op.id);
      if (s) dropShipment(st, s);
    },

    /** 便の商品集計を、指定したカテゴリーだけ書き換える。 */
    'sum.set': function (st, op) {
      need(st.trips, op.tripId, '便');
      oneOf(op.classification, CLASSES, '分類');
      var rows = op.rows.map(function (r) {
        return { id: idText(r.id), category: oneOf(r.category, CATEGORIES, 'カテゴリー'),
          carts: count(r.carts, 'カゴ車'), oricons: count(r.oricons, 'オリコン') };
      });
      rows.forEach(function (r) { setSummary(st, op.tripId, op.classification, r); });
    },

    /** 商品集計の一部を別の便へ移す。片方だけ変わることがないよう、1つの操作で行う。 */
    'sum.move': function (st, op) {
      need(st.trips, op.tripId, '便');
      need(st.trips, op.toId, '移す先の便');
      if (op.tripId === op.toId) throw new Error('別の便を選んでください');
      oneOf(op.classification, CLASSES, '分類');
      var rows = op.rows.map(function (r) {
        var o = { id: idText(r.id), category: oneOf(r.category, CATEGORIES, 'カテゴリー'), carts: count(r.carts, 'カゴ車'), oricons: count(r.oricons, 'オリコン') };
        var now = getSummary(st, op.tripId, op.classification, o.category);
        if (o.carts > now.carts || o.oricons > now.oricons) throw new Error(o.category + 'は、この便にある数より多く移せません');
        return o;
      }).filter(function (r) { return r.carts || r.oricons; });
      if (!rows.length) throw new Error('移す数を入れてください');
      rows.forEach(function (r) {
        var from = getSummary(st, op.tripId, op.classification, r.category), to = getSummary(st, op.toId, op.classification, r.category);
        setSummary(st, op.tripId, op.classification, { id: r.id, category: r.category, carts: from.carts - r.carts, oricons: from.oricons - r.oricons });
        setSummary(st, op.toId, op.classification, { id: r.id, category: r.category, carts: to.carts + r.carts, oricons: to.oricons + r.oricons });
      });
    },

    'tally.set': function (st, op) {
      need(st.stores, op.storeId, '店舗');
      var rows = op.rows.map(function (r) {
        return { id: op.storeId + ':' + oneOf(r.category, CATEGORIES, 'カテゴリー'), storeId: op.storeId,
          category: r.category, carts: count(r.carts, 'カゴ車'), oricons: count(r.oricons, 'オリコン') };
      });
      rows.forEach(function (r) { put(st.tallies, r); });
    },
    /** 店舗の集計を便へ加算し、店舗側は0に戻す。 */
    'tally.apply': function (st, op) {
      need(st.trips, op.tripId, '便');
      oneOf(op.classification, CLASSES, '分類');
      var from = st.tallies.filter(function (t) { return t.storeId === op.storeId && (t.carts || t.oricons); });
      if (!from.length) throw new Error('反映する台数がありません');
      from.forEach(function (t) { idText(op.ids[t.category] || op.id + t.id); });
      from.forEach(function (t) {
        var now = getSummary(st, op.tripId, op.classification, t.category);
        setSummary(st, op.tripId, op.classification, {
          id: op.ids[t.category] || op.id + t.id, category: t.category,
          carts: now.carts + t.carts, oricons: now.oricons + t.oricons
        });
        t.carts = 0; t.oricons = 0;
      });
    },

    'req.save': function (st, op) {
      var b = baseOf(st.requests, op, '依頼', { date: '', number: '', name: '', items: [], shipmentId: '' });
      var m = merged(b, op.set);
      var ship = b.shipmentId ? find(st.shipments, b.shipmentId) : null;
      var rec = {
        id: b.id, date: date(m.date, '入力日'), number: storeNumber(m.number), name: text(m.name, '店舗名'),
        items: normItems(m.items, ship ? ship.items : b.items), shipmentId: ship ? b.shipmentId : ''
      };
      put(st.requests, rec);
      if (ship) { ship.number = rec.number; ship.name = rec.name; ship.items = copyItems(rec.items); }
    },
    'req.ready': function (st, op) {
      var r = need(st.requests, op.id, '依頼');
      var ship = r.shipmentId ? find(st.shipments, r.shipmentId) : null;
      var items = markItems(ship ? ship.items : r.items, op);
      r.items = items;
      if (ship) ship.items = copyItems(items);
    },
    /** 依頼を消す。作成済みの明細は残し、紐づけだけ外す。 */
    'req.delete': function (st, op) {
      st.shipments.forEach(function (s) { if (s.requestId === op.id) s.requestId = ''; });
      removeWhere(st.requests, function (r) { return r.id === op.id; });
    },
    'req.assign': function (st, op) {
      var r = need(st.requests, op.id, '依頼');
      if (r.shipmentId && find(st.shipments, r.shipmentId)) {
        if (r.shipmentId === op.shipmentId) return;
        throw new Error('この依頼はすでに振り分け済みです');
      }
      need(st.trips, op.tripId, '便');
      var id = idText(op.shipmentId);
      if (find(st.shipments, id)) throw new Error('明細IDが重複しています');
      var rec = {
        id: id, tripId: op.tripId, number: r.number, name: r.name,
        carts: count(op.carts, 'カゴ車'), oricons: count(op.oricons, 'オリコン'),
        items: normItems(r.items), requestId: r.id
      };
      st.shipments.push(rec);
      r.shipmentId = id;
    },
    'req.unassign': function (st, op) {
      var r = need(st.requests, op.id, '依頼');
      var s = r.shipmentId ? find(st.shipments, r.shipmentId) : null;
      if (s) dropShipment(st, s);
      r.shipmentId = '';
    }
  };

  function applyOp(state, op) {
    if (!op || !OPS.hasOwnProperty(op.type)) throw new Error('不明な操作です');
    OPS[op.type](state, op);
  }

  /* ---------- 集計 ---------- */
  function sum(list, f) { return list.reduce(function (a, x) { return a + (Number(x[f]) || 0); }, 0); }
  function sameSum(tripId, cls, cat) {
    return function (s) { return s.tripId === tripId && s.classification === cls && s.category === cat; };
  }
  /** 同じ分類・カテゴリーの行が複数あっても合計で見る（旧データ対策）。 */
  function getSummary(st, tripId, cls, cat) {
    var l = st.summaries.filter(sameSum(tripId, cls, cat));
    return { carts: sum(l, 'carts'), oricons: sum(l, 'oricons') };
  }
  function setSummary(st, tripId, cls, r) {
    var l = st.summaries.filter(sameSum(tripId, cls, r.category));
    var keep = l[0] ? l[0].id : r.id;
    removeWhere(st.summaries, function (s) { return l.indexOf(s) > 0 || (l.indexOf(s) === 0 && !r.carts && !r.oricons); });
    if (r.carts || r.oricons) {
      put(st.summaries, { id: keep, tripId: tripId, classification: cls, category: r.category, carts: r.carts, oricons: r.oricons });
    }
  }
  function load(st, tripId) {
    var sh = st.shipments.filter(function (s) { return s.tripId === tripId; });
    var su = st.summaries.filter(function (s) { return s.tripId === tripId; });
    var items = [];
    sh.forEach(function (s) { items = items.concat(s.items); });
    var o = {
      shipments: sh, summaries: su,
      shipCarts: sum(sh, 'carts'), shipOricons: sum(sh, 'oricons'),
      sumCarts: sum(su, 'carts'), sumOricons: sum(su, 'oricons'),
      ready: items.filter(function (i) { return i.ready; }).length, items: items.length
    };
    o.carts = o.shipCarts + o.sumCarts;
    o.oricons = o.shipOricons + o.sumOricons;
    return o;
  }

  /* ---------- 表示 ---------- */
  function esc(v) {
    return String(v === null || v === undefined ? '' : v)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  /** 9:00 → 9時便 / 9:30 → 9:30便（分がある便を取り違えないように） */
  function timeLabel(t) {
    var m = /^(\d{1,2}):(\d{2})$/.exec(String(t || ''));
    if (!m) return String(t || '');
    return m[2] === '00' ? Number(m[1]) + '時便' : Number(m[1]) + ':' + m[2] + '便';
  }
  /** 印刷・PDFの文字の大きさ。k は 1（ふつう）〜 0.73（約8pt）。小さくするほど行間もつめる */
  function sheetStyle(k) {
    var n = Math.min(1, Math.max(0.73, Number(k) || 1)), less = 1 - n;
    return { font: (11 * n).toFixed(2) + 'pt', pad: (0.36 - less * 0.95).toFixed(3) + 'em', line: (1.5 - less).toFixed(2) };
  }
  /** 印刷・PDF共通の本文 */
  function sheetHtml(st, tripId) {
    var trip = need(st.trips, tripId, '便');
    var L = load(st, tripId);
    function num(n) { return '<td class="num">' + n + '</td>'; }
    // 品目ごとに1行。準備できていないものは「在庫なし」か「一部 30/50」を枠で囲み、品目も太字にする
    function state(it) {
      if (!it) return '';
      var d = doneOf(it);
      if (it.ready) return '済' + (d === '' ? '' : ' ' + d);
      return '<span class="ng">' + (d === '' ? '在庫なし' : '一部 ' + d + '/' + it.qty) + '</span>';
    }
    var ships = L.shipments.map(function (s) {
      var n = s.items.length || 1, span = ' rowspan="' + n + '"';
      function tail(first) { return first ? num(s.carts).replace('<td', '<td' + span) + num(s.oricons).replace('<td', '<td' + span) : ''; }
      return (s.items.length ? s.items : [null]).map(function (it, k) {
        var name = it ? esc(summary([it])) : '';
        return '<tr>' + (k ? '' : '<td' + span + '>' + esc(s.number) + '</td><td' + span + '>' + esc(s.name || (s.number ? '' : '店舗なし')) + '</td>') +
          '<td>' + (it && !it.ready ? '<b>' + name + '</b>' : name) + '</td>' +
          '<td>' + state(it) + '</td>' + tail(!k) + '</tr>';
      }).join('');
    }).join('') || '<tr><td colspan="6">明細なし</td></tr>';
    var sums = L.summaries.map(function (s) {
      return '<tr><td>' + esc(s.classification) + '</td><td>' + esc(s.category) + '</td>' + num(s.carts) + num(s.oricons) + '</tr>';
    }).join('') || '<tr><td colspan="4">集計なし</td></tr>';
    var nh = '<th class="num">カゴ車</th><th class="num">オリコン</th></tr>';
    return '<h1>' + esc(trip.date) + ' ' + esc(timeLabel(trip.time)) + '</h1>' +
      '<p>カゴ車 ' + L.carts + '/' + TRUCK_LIMIT +
      '台　オリコン ' + L.oricons + '個' + (L.carts > TRUCK_LIMIT ? '　<b class="over">上限超過</b>' : '') + '</p>' +
      '<h2>送付明細</h2><table><tr><th>店舗番号</th><th>店舗名</th><th>内容</th><th>準備</th>' + nh + ships +
      '<tr class="total"><td colspan="4">小計</td>' + num(L.shipCarts) + num(L.shipOricons) + '</tr></table>' +
      '<h2>商品集計</h2><table><tr><th>分類</th><th>カテゴリー</th>' + nh + sums +
      '<tr class="total"><td colspan="2">小計</td>' + num(L.sumCarts) + num(L.sumOricons) + '</tr></table>' +
      '<h2>合計</h2><table><tr><th></th>' + nh + '<tr class="total"><td>合計</td>' + num(L.carts) + num(L.oricons) + '</tr></table>';
  }

  return {
    TRUCK_LIMIT: TRUCK_LIMIT, KEYS: KEYS, CONTENTS: CONTENTS, CLASSES: CLASSES, CATEGORIES: CATEGORIES,
    emptyState: emptyState, find: find, applyOp: applyOp, load: load, getSummary: getSummary,
    allReady: allReady, summary: summary, esc: esc, timeLabel: timeLabel, sheetHtml: sheetHtml, sheetStyle: sheetStyle, doneOf: doneOf
  };
})();
