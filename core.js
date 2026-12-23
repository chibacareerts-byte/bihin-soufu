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
    // 品目ごとに1行。準備できていないものは「在庫なし」か「一部 30/50」を枠で囲む（文字は太くしない）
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
          '<td>' + name + '</td>' +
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
      '<h2>合計</h2><table><tr><th></th>' + nh.replace('カゴ車', '使用カゴ車').replace('オリコン', '使用オリコン') + '<tr class="total"><td>合計</td>' + num(L.carts) + num(L.oricons) + '</tr></table>';
  }

  return {
    TRUCK_LIMIT: TRUCK_LIMIT, KEYS: KEYS, CONTENTS: CONTENTS, CLASSES: CLASSES, CATEGORIES: CATEGORIES,
    emptyState: emptyState, find: find, applyOp: applyOp, load: load, getSummary: getSummary,
    allReady: allReady, summary: summary, esc: esc, timeLabel: timeLabel, sheetHtml: sheetHtml, sheetStyle: sheetStyle, doneOf: doneOf
  };
})();
