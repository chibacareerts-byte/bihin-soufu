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
