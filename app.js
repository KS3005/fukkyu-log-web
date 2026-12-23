'use strict';
const VERSION = '1.1.0';
const LABEL = { done: '完了', none: '操作なし', exception: '例外' };
const $ = (s, r = document) => r.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => crypto.randomUUID ? crypto.randomUUID() : '10000000-1000-4000-8000-100000000000'.replace(/[018]/g, c => (c ^ crypto.getRandomValues(new Uint8Array(1))[0] & 15 >> c / 4).toString(16));
const norm = s => s.normalize('NFKC').toLowerCase().replace(/\s+/g, '');
const when = iso => new Date(iso).toLocaleString('ja-JP', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });

/* ===== 端末内の保存 (IndexedDB) ===== */
let db, master = { properties: [], library: [] }, records = [], drafts = {}, conf = { url: '', key: '' };
let sync = { dirty: false, revs: [], savedAt: null, conflict: null, error: '', mailTo: '' };

const openDb = () => new Promise((ok, ng) => {
  const q = indexedDB.open('fukkyu_log_web', 1);
  q.onupgradeneeded = () => { q.result.createObjectStore('kv'); q.result.createObjectStore('records', { keyPath: 'id' }); };
  q.onsuccess = () => ok(q.result); q.onerror = () => ng(q.error);
});
const tx = fn => new Promise((ok, ng) => {
  const t = db.transaction(['kv', 'records'], 'readwrite');
  fn(t.objectStore('kv'), t.objectStore('records'));
  t.oncomplete = ok; t.onerror = t.onabort = () => ng(t.error);
});
const read = (store, m, ...a) => new Promise((ok, ng) => { const q = db.transaction(store).objectStore(store)[m](...a); q.onsuccess = () => ok(q.result); q.onerror = () => ng(q.error); });
const guard = p => p.catch(e => { alertDlg('端末に保存できませんでした', '空き容量を確認してください。今の操作は保存されていない可能性があります。（' + (e && e.message || e) + '）'); throw e; });
const put = (k, v) => guard(tx(kv => kv.put(v, k)));

let pushTimer;
function saveMaster() {
  sync.dirty = true; edits++;
  clearTimeout(pushTimer); pushTimer = setTimeout(runSync, 3000);
  return guard(tx(kv => { kv.put(master, 'master'); kv.put(sync, 'sync'); }));
}

/* ===== 通信 ===== */
let edits = 0, syncing = null;
async function api(action, data = {}) {
  const ac = new AbortController(), t = setTimeout(() => ac.abort(), 60000);
  try {
    const r = await fetch(conf.url, { method: 'POST', body: JSON.stringify({ key: conf.key, action, ...data }), signal: ac.signal });
    const text = await r.text();
    let j; try { j = JSON.parse(text); } catch { throw new Error('Apps Scriptから正しい応答がありません。URLと「アクセスできるユーザー：全員」を確認してください'); }
    if (!j.ok) throw Object.assign(new Error(j.message || '失敗しました'), { res: j });
    return j;
  } catch (e) {
    if (e.name === 'AbortError' || e instanceof TypeError) throw new Error('通信できませんでした。電波の良い場所で再送されます');
    throw e;
  } finally { clearTimeout(t); }
}
const unsent = () => records.filter(r => !r.sent);

function runSync() {
  if (!syncing) syncing = doSync().finally(() => { syncing = null; statusChanged(); });
  statusChanged();
  return syncing;
}
async function doSync() {
  if (!conf.url || !conf.key) return;
  sync.error = '';
  for (const r of unsent().sort((a, b) => a.at < b.at ? -1 : 1)) {
    try {
      const { sent, ...record } = r;
      await api('record', { record });
      r.sent = true;
      await tx((kv, rs) => rs.put(r));
      statusChanged();
    } catch (e) { sync.error = e.message; break; }
  }
  if (sync.dirty && !sync.conflict) try { await push(); } catch (e) {
    if (e.res && e.res.code === 'conflict') sync.conflict = { savedAt: e.res.savedAt, properties: e.res.properties };
    else sync.error = e.message;
  }
  await put('sync', sync);
}
async function push(force) {
  const at = edits, rev = uid();
  sync.revs.push(rev);              // 応答だけ届かなかった場合に、自分の保存だと見分けるため
  await put('sync', sync);
  const r = await api('push', { master, rev, knownRevs: sync.revs, force });
  sync.revs = [rev]; sync.savedAt = r.savedAt; sync.conflict = null;
  if (at === edits) sync.dirty = false; else { clearTimeout(pushTimer); pushTimer = setTimeout(runSync, 1000); }
}
async function restore() {
  const r = await api('pull');
  if (!r.master) throw new Error('シートに保存された内容がありません');
  const mine = new Map(records.map(x => [x.id, x]));
  for (const x of r.records) { const m = mine.get(x.id); mine.set(x.id, { ...x, sent: x.sent || !!(m && m.sent) }); }
  master = r.master; records = [...mine.values()];
  const ids = new Set(master.properties.flatMap(p => p.equipments.map(q => q.id)));
  for (const k in drafts) if (!ids.has(k)) delete drafts[k];
  Object.assign(sync, { dirty: false, conflict: null, revs: [r.rev], savedAt: r.savedAt, error: '' });
  await guard(tx((kv, rs) => { kv.put(master, 'master'); kv.put(drafts, 'drafts'); kv.put(sync, 'sync'); records.forEach(x => rs.put(x)); }));
}

/* ===== ダイアログ ===== */
const dlg = $('#dlg');
function open_(html, wire) {
  return new Promise(ok => {
    dlg.innerHTML = html; dlg.returnValue = '';
    let val = null;
    const close = v => { val = v; dlg.close(); };
    dlg.onclose = () => ok(val);
    dlg.onclick = e => { if (e.target === dlg) return dlg.close(); const b = e.target.closest('[data-r]'); if (b) close(b.dataset.r || null); };
    wire && wire(close);
    if (dlg.open) dlg.close();
    dlg.showModal();
  });
}
const alertDlg = (t, m) => open_(`<h3>${esc(t)}</h3><p>${esc(m)}</p><div class="acts"><button class="btn main" data-r="">閉じる</button></div>`);
const confirmDlg = (t, m, yes, danger) => open_(`<h3>${esc(t)}</h3><p>${esc(m)}</p><div class="acts"><button class="btn" data-r="">キャンセル</button><button class="btn ${danger ? 'danger' : 'main'}" data-r="1">${esc(yes)}</button></div>`);
const menuDlg = (t, list) => open_(`<h3>${esc(t)}</h3><div class="menu">${list.filter(Boolean).map(([k, l, d]) => `<button class="btn ${d ? 'danger' : ''}" data-r="${k}">${esc(l)}</button>`).join('')}<button class="btn" data-r="">キャンセル</button></div>`);
const nameDlg = (title, val, max, used, yes = '保存') => open_(
  `<h3>${esc(title)}</h3><form><label class="field"><input value="${esc(val)}" aria-label="${esc(title)}" autocomplete="off" enterkeyhint="done"></label><p class="err" role="alert"></p>
   <div class="acts"><button type="button" class="btn" data-r="">キャンセル</button><button class="btn main">${yes}</button></div></form>`,
  close => { $('form', dlg).onsubmit = e => {
    e.preventDefault(); const v = $('input', dlg).value.trim();
    const msg = !v ? '名前を入力してください' : [...v].length > max ? `${max}文字以内で入力してください（今は${[...v].length}文字）` : used.includes(v) ? '同じ名前がすでにあります' : '';
    if (msg) $('.err', dlg).textContent = msg; else close(v);
  }; });
const pickDlg = (title, groups, yes) => open_(
  `<h3>${esc(title)}</h3>${groups.map(g => `${g.name ? `<h2>${esc(g.name)}</h2>` : ''}${g.items.map(i => `<label class="pick"><input type="checkbox" value="${esc(i.id)}"><span>${esc(i.name)}<br><small class="sub">${esc(i.sub)}</small></span></label>`).join('')}`).join('')}
   <div class="acts"><button class="btn" data-r="">キャンセル</button><button class="btn main" id="ok" disabled>${yes}</button></div>`,
  close => { const got = () => [...dlg.querySelectorAll('input:checked')].map(i => i.value);
    dlg.onchange = () => { const b = $('#ok', dlg); if (b) b.disabled = !got().length; };
    $('#ok', dlg).onclick = () => close(got()); });

/* ===== データ操作 ===== */
const prop = id => master.properties.find(p => p.id === id);
const names = (a, except) => a.filter(x => x !== except).map(x => x.name);
const cloneItems = a => a.map(i => ({ id: uid(), name: i.name }));
const cloneEq = (q, name = q.name) => ({ id: uid(), name, items: cloneItems(q.items) });
function freeName(name, used) {
  if (!used.includes(name)) return name;
  const base = name.replace(/（\d+）$/, '') || name;   // 「A（2）」の次は「A（3）」
  for (let n = 2; ; n++) { const s = `（${n}）`, v = [...base].slice(0, 50 - s.length).join('') + s; if (!used.includes(v)) return v; }
}
/** 設備をコピーして追加。同名があれば番号を付け、1件だけのときは名前を確認・変更できる */
async function copyEqs(p, src) {
  if (src.length === 1 && names(p.equipments).includes(src[0].name)) {
    const v = await nameDlg('設備名を確認（棟や階の名前にもできます）', freeName(src[0].name, names(p.equipments)), 50, names(p.equipments), '追加');
    if (!v) return false;
    p.equipments.push(cloneEq(src[0], v));
  } else src.forEach(q => p.equipments.push(cloneEq(q, freeName(q.name, names(p.equipments)))));
  return true;
}
const newest = f => records.reduce((m, r) => f(r) && (!m || r.at > m.at) ? r : m, null);
const tally = r => { const n = { done: 0, none: 0, exception: 0 }; r.items.forEach(i => n[i.result]++); return n; };

/* ===== 画面 ===== */
let search = {}, sorting = false, lastRoute = '';
const route = () => (location.hash.slice(2) || 'props').split('/').map(decodeURIComponent);
const go = h => { location.hash = '#/' + h; };
const head = (title, o = {}) => `<header>${o.crumb ? `<p class="crumb">${esc(o.crumb)}</p>` : ''}<div class="bar">${o.back ? `<button class="icon" data-act="go" data-to="${o.back}" aria-label="戻る">‹</button>` : ''}<h1>${esc(title)}</h1>${o.right || ''}</div>${o.below || ''}</header>`;
const searchBox = (k, ph) => `<input class="search" type="search" data-search="${k}" value="${esc(search[k] || '')}" placeholder="${ph}" aria-label="${ph}" enterkeyhint="search">`;
const sortBtn = a => a.length > 1 ? `<button class="icon txt" data-act="sort">${sorting ? '完了' : '並べ替え'}</button>` : '';
const more = (act, id, name) => sorting ? `<button class="grip" data-grip aria-label="${esc(name)}を移動">≡</button>` : `<button class="icon" data-act="${act}" data-id="${id}" aria-label="${esc(name)}の操作">⋯</button>`;
const filt = (a, k, f) => { const q = norm(search[k] || ''); return q && !sorting ? a.filter(x => norm(f(x)).includes(q)) : a; };
const countLine = (n, all, unit, k) => `<p class="count">${search[k] && !sorting ? `${n}件／全${all}件` : `${all}${unit}`}</p>`;
const mailTag = r => r.sent ? '<span class="tag">送信済み</span>' : '<span class="tag wait">未送信</span>';
const exTag = r => { const n = tally(r).exception; return n ? `<span class="tag ex">例外${n}件</span>` : ''; };

function notes() {
  let h = '';
  const standalone = navigator.standalone || matchMedia('(display-mode:standalone)').matches;
  if (!standalone && /iPhone|iPad|Android/.test(navigator.userAgent)) h += `<p class="note">先に「ホーム画面に追加」し、そのアイコンから開いて使ってください。ブラウザで入力した内容は、アイコン側には引き継がれません。</p>`;
  if (!conf.url || !conf.key) h += `<div class="note">メール送信とスプレッドシート保存が未設定です。<br><button class="btn" data-act="go" data-to="settings">設定を開く</button></div>`;
  else if (sync.conflict) h += `<div class="note">スプレッドシートに、この端末と違う内容があります。<br><button class="btn" data-act="go" data-to="settings">どちらを使うか選ぶ</button></div>`;
  return h;
}
const views = {
  props() {
    return { tab: 'props', html: head('物件', { right: sortBtn(master.properties) + '<button class="icon" data-act="addProp" aria-label="物件を追加">＋</button>', below: sorting ? '' : searchBox('p', '物件を検索') }) + '<div id="list"></div>', list() {
      const a = filt(master.properties, 'p', p => p.name);
      return notes() + countLine(a.length, master.properties.length, '件', 'p') + (a.length ? `<ul class="list" data-sort="props">${a.map(p => {
        const l = newest(r => r.propertyId === p.id);
        return `<li data-id="${p.id}"><button class="row" data-act="openProp" data-id="${p.id}"><b>${esc(p.name)}</b><span>設備 ${p.equipments.length}件${l ? `・最終確認 ${when(l.at)}` : '・確認記録なし'}</span></button>${more('propMenu', p.id, p.name)}</li>`;
      }).join('')}</ul>` : `<p class="empty">${search.p ? '一致する物件がありません' : 'まだ物件がありません'}</p>`) + (sorting ? '' : '<button class="btn main wide" data-act="addProp">物件を追加</button>');
    } };
  },
  p(id) {
    const p = prop(id); if (!p) return views.props();
    return { tab: 'props', html: head(p.name, { back: 'props', right: sortBtn(p.equipments) + '<button class="icon" data-act="addEq" aria-label="設備を追加">＋</button>', below: sorting ? '' : searchBox('e', '設備を検索') }) + '<div id="list"></div>', list() {
      const a = filt(p.equipments, 'e', q => q.name);
      return countLine(a.length, p.equipments.length, '設備', 'e') + (a.length ? `<ul class="list" data-sort="eqs">${a.map(q => {
        const l = newest(r => r.equipmentId === q.id), d = drafts[q.id];
        return `<li data-id="${q.id}"><button class="row" data-act="go" data-to="c/${id}/${q.id}"><b>${esc(q.name)}</b>${d ? '<span class="tag wait">入力途中</span>' : ''}${l ? exTag(l) : ''}<span>${q.items.length ? `${q.items.length}項目` : 'チェック項目なし'}${l ? `・前回 ${when(l.at)}` : ''}</span></button>${more('eqMenu', q.id, q.name)}</li>`;
      }).join('')}</ul>` : `<p class="empty">${search.e ? '一致する設備がありません' : 'まだ設備がありません'}</p>`) + (sorting ? '' : '<button class="btn main wide" data-act="addEq">設備を追加</button>');
    } };
  },
  c(pid, eid) {
    const p = prop(pid), q = p && p.equipments.find(x => x.id === eid); if (!q) return views.props();
    const d = drafts[eid] || {}, left = q.items.filter(i => !d[i.id]).length, n = q.items.length;
    const h = head(q.name, { crumb: p.name, back: 'p/' + pid, right: `<button class="icon txt" data-act="go" data-to="t/${pid}/${eid}">項目編集</button>`,
      below: n ? `<div class="sub" aria-live="polite">${left ? `未確認 <b>${left}</b>件／全${n}件` : `全${n}件の判定が済みました`}</div><div class="prog"><i style="width:${(n - left) / n * 100}%"></i></div>` : '' });
    if (!n) return { tab: 'props', html: h + `<p class="empty">チェック項目がありません</p><button class="btn main wide" data-act="go" data-to="t/${pid}/${eid}">チェック項目を追加</button>` };
    return { foot: '<button class="btn main" data-act="commit">復旧確認（記録して送信）</button>', html: h + q.items.map((i, x) => {
      const v = d[i.id] || {};
      return `<section class="chk ${v.r || ''}" data-item="${i.id}"><p><small>${x + 1}</small>${esc(i.name)}</p><div class="seg" role="group" aria-label="判定">${Object.keys(LABEL).map(k => `<button data-act="judge" data-v="${k}" aria-pressed="${v.r === k}">${LABEL[k]}</button>`).join('')}</div>${v.r === 'exception' ? `<textarea data-reason maxlength="300" placeholder="例外の理由（必須・300文字まで）" aria-label="例外の理由">${esc(v.why)}</textarea>` : ''}</section>`;
    }).join('') + (drafts[eid] ? '<button class="btn danger wide" data-act="discard">入力を破棄する</button>' : '') + '<p class="sub">選んだ判定をもう一度押すと「未確認」に戻ります。</p>' };
  },
  t(pid, eid) {
    const lib = pid === 'lib', p = !lib && prop(pid), o = lib ? master.library.find(t => t.id === eid) : p && p.equipments.find(x => x.id === eid);
    if (!o) return views.props();
    return { html: head(o.name, { crumb: lib ? '共通テンプレート' : p.name + '・チェック項目', back: lib ? 'lib' : `c/${pid}/${eid}` }) +
      `<p class="count">${o.items.length}項目</p>` + (o.items.length ? `<ul class="list" data-sort="items">${o.items.map(i => `<li data-id="${i.id}"><button class="row" data-act="itemMenu" data-id="${i.id}"><b>${esc(i.name)}</b></button><button class="grip" data-grip aria-label="${esc(i.name)}を移動">≡</button></li>`).join('')}</ul>` : '<p class="empty">まだ項目がありません</p>') +
      (lib || !o.items.length ? '' : '<button class="btn wide" data-act="toLib">この項目一式を共通テンプレートに登録</button>'), foot: '<button class="btn main" data-act="addItem">チェック項目を追加</button>' };
  },
  lib() {
    return { tab: 'settings', html: head('共通テンプレート', { back: 'settings', right: sortBtn(master.library) + '<button class="icon" data-act="addLib" aria-label="共通テンプレートを追加">＋</button>', below: sorting ? '' : searchBox('l', '共通テンプレートを検索') }) + '<div id="list"></div>', list() {
      const a = filt(master.library, 'l', t => t.name);
      return countLine(a.length, master.library.length, '件', 'l') + (a.length ? `<ul class="list" data-sort="lib">${a.map(t => `<li data-id="${t.id}"><button class="row" data-act="go" data-to="t/lib/${t.id}"><b>${esc(t.name)}</b><span>${t.items.length}項目</span></button>${more('libMenu', t.id, t.name)}</li>`).join('')}</ul>` : '<p class="empty">共通テンプレートがありません</p>') + (sorting ? '' : '<button class="btn main wide" data-act="addLib">共通テンプレートを追加</button>');
    } };
  },
  history(eid) {
    const base = records.filter(r => !eid || r.equipmentId === eid).sort((a, b) => a.at < b.at ? 1 : -1);
    const f = eid && base[0];
    const live = eid && master.properties.find(p => p.equipments.some(q => q.id === eid));
    return { tab: 'history', html: head(eid ? '設備の履歴' : '履歴', { crumb: f ? `${f.propertyName}／${f.equipmentName}` : '', back: live ? 'p/' + live.id : eid ? 'history' : '', below: searchBox('h', '物件・設備・項目を検索') }) + '<div id="list"></div>', list() {
      const a = filt(base, 'h', r => [r.propertyName, r.equipmentName, ...r.items.map(i => i.name + (i.reason || ''))].join('\n')), w = unsent().length;
      return (w ? `<div class="note">未送信の記録が${w}件あります。${esc(sync.error)}<br><button class="btn" data-act="sync" ${syncing ? 'disabled' : ''}>${syncing ? '送信中…' : '今すぐ送信'}</button></div>` : '') + countLine(a.length, base.length, '件', 'h') +
        (a.length ? `<ul class="list">${a.map(r => `<li><button class="row" data-act="go" data-to="r/${r.id}"><b>${esc(r.propertyName)}</b><span>${esc(r.equipmentName)}・${when(r.at)}</span><br>${mailTag(r)}${exTag(r)}</button></li>`).join('')}</ul>` : '<p class="empty">記録がありません</p>');
    } };
  },
  r(id) {
    const r = records.find(x => x.id === id); if (!r) return views.history();
    return { tab: 'history', html: head(r.propertyName, { back: 'history' }) + `<div class="card"><b>${esc(r.equipmentName)}</b><p class="sub">${when(r.at)}</p>${mailTag(r)}${exTag(r)}${r.sent ? '' : `<p class="sub">${esc(sync.error)}</p><button class="btn wide" data-act="sync">今すぐ送信</button>`}</div>${sum(r)}<div class="card">${r.items.map(i => `<div class="res"><b class="c-${i.result}">${LABEL[i.result]}</b><div>${esc(i.name)}${i.reason ? `<div class="why">理由：${esc(i.reason)}</div>` : ''}</div></div>`).join('')}</div>` };
  },
  done(id) {
    const r = records.find(x => x.id === id); if (!r) return views.props();
    const st = r.sent ? '<p><b>指定アドレスへ送信しました。</b></p>' : syncing ? '<p><b>送信中…</b></p><p class="sub">このまま閉じても記録は残っています。</p>' :
      `<div class="note"><b>まだ送信されていません。</b><br>${!conf.url || !conf.key ? '設定画面で送信設定をすると送られます。' : esc(sync.error || '次に通信できるときに送信します。') + '<br>電波のある場所でこのアプリを開くと、自動で送信します。<br><button class="btn" data-act="sync">今すぐ送信</button>'}</div>`;
    return { html: head('記録を保存しました') + `<div class="card"><b>${esc(r.propertyName)}</b><br>${esc(r.equipmentName)}<p class="sub">${when(r.at)}</p><div aria-live="polite">${st}</div></div>${sum(r)}<button class="btn wide" data-act="go" data-to="r/${id}">記録の詳細を見る</button>`,
      foot: `<button class="btn main" data-act="go" data-to="${prop(r.propertyId) ? 'p/' + r.propertyId : 'props'}">次回用リストを作成（設備一覧へ）</button>` };
  },
  settings() {
    const w = unsent().length, on = conf.url && conf.key;
    const st = !on ? '未設定' : syncing ? '通信中…' : sync.conflict ? '確認が必要です' : w ? `未送信の記録 ${w}件` : sync.dirty ? 'シートに未保存の変更があります' : 'すべて送信・保存済み';
    return { tab: 'settings', html: head('設定') + (sync.conflict ? `<div class="note"><b>どちらの内容を使いますか？</b><br>シート：物件${sync.conflict.properties}件（${when(sync.conflict.savedAt)} 保存）<br>この端末：物件${master.properties.length}件<br><button class="btn" data-act="restore">シートの内容を使う</button><button class="btn" data-act="force">この端末の内容を使う</button></div>` : '') +
      `<button class="btn wide" data-act="go" data-to="lib">共通テンプレート（${master.library.length}件）</button>
      <h2>送信と保存の状況</h2><div class="card"><b>${st}</b>${sync.error ? `<p class="why">${esc(sync.error)}</p>` : ''}${sync.mailTo ? `<p>送信先：${esc(sync.mailTo)}</p>` : ''}<p class="sub">物件・設備の最終保存：${sync.savedAt ? when(sync.savedAt) : 'まだありません'}</p><button class="btn wide" data-act="sync" ${on && !syncing ? '' : 'disabled'}>今すぐ送信・保存</button><button class="btn wide" data-act="restore" ${on && !syncing ? '' : 'disabled'}>スプレッドシートから復元</button></div>
      <h2>接続設定</h2><form class="card" id="conf"><label class="field">ウェブアプリのURL<input name="url" type="url" value="${esc(conf.url)}" placeholder="https://script.google.com/macros/s/…/exec" autocomplete="off" autocapitalize="off"></label><label class="field">合言葉<input name="key" value="${esc(conf.key)}" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false"></label><p class="err" role="alert"></p><button class="btn main wide">保存して接続を確認</button></form><p class="sub">現場復旧Log Web版 ${VERSION}</p>` };
  }
};
const sum = r => { const n = tally(r); return `<div class="card sum">${Object.keys(LABEL).map(k => `<div class="c-${k}"><b>${n[k]}</b>${LABEL[k]}</div>`).join('')}</div>`; };

let cur;
function render() {
  const [n, ...a] = route(), key = location.hash, y = scrollY;
  if (key !== lastRoute) sorting = false;
  cur = Object.hasOwn(views, n) ? views[n](...a) : views.props();
  $('#app').innerHTML = cur.html;
  $('#fix').innerHTML = cur.foot ? `<div class="foot"><div>${cur.foot}</div></div>` : `<nav>${[['props', '物件'], ['history', '履歴'], ['settings', '設定']].map(([k, l]) => `<a href="#/${k}" ${cur.tab === k ? 'aria-current="page"' : ''}>${l}${k === 'history' && unsent().length ? `（未送信${unsent().length}）` : ''}</a>`).join('')}</nav>`;
  drawList();
  scrollTo(0, key === lastRoute ? y : 0); lastRoute = key;
}
function drawList() { if (cur.list) $('#list').innerHTML = cur.list(); }
function statusChanged() {
  if (['done', 'history', 'r', 'settings', 'props'].includes(route()[0]) && !dragging && !/INPUT|TEXTAREA/.test(document.activeElement.tagName)) render();
}

/* ===== 操作 ===== */
const here = () => { const [, a, b] = route(); const p = prop(a); return { p, q: p && p.equipments.find(x => x.id === b), o: a === 'lib' ? master.library.find(t => t.id === b) : p && p.equipments.find(x => x.id === b), eid: b }; };
const changed = async () => { await saveMaster(); render(); };
const drop = (a, x) => a.splice(a.indexOf(x), 1);

const acts = {
  go: b => go(b.dataset.to),
  sort() { sorting = !sorting; render(); },
  sync: () => runSync(),
  async addProp() {
    const name = await nameDlg('物件を追加', '', 50, names(master.properties), '追加'); if (!name) return;
    const p = { id: uid(), name, equipments: [] }; master.properties.unshift(p); await saveMaster(); search.e = ''; go('p/' + p.id);
  },
  async openProp(b) {
    if (sorting) return;
    const p = prop(b.dataset.id);
    if (master.properties[0] !== p) { drop(master.properties, p); master.properties.unshift(p); await saveMaster(); }
    search.e = ''; go('p/' + p.id);
  },
  async propMenu(b) {
    const p = prop(b.dataset.id), a = master.properties;
    const k = await menuDlg(p.name, [['ren', '名前を変更'], ['dup', '複製'], ['del', '削除', 1]]);
    if (k === 'ren') { const v = await nameDlg('物件名を変更', p.name, 50, names(a, p)); if (!v) return; p.name = v; }
    else if (k === 'dup') { const v = await nameDlg('複製した物件の名前', freeName(p.name, names(a)), 50, names(a), '複製'); if (!v) return; a.unshift({ id: uid(), name: v, equipments: p.equipments.map(q => cloneEq(q)) }); }
    else if (k === 'del') { if (!await confirmDlg('物件を削除しますか？', `「${p.name}」と設備${p.equipments.length}件を削除します。過去の履歴は残ります。`, '削除する', 1)) return; drop(a, p); p.equipments.forEach(q => delete drafts[q.id]); await put('drafts', drafts); }
    else return;
    changed();
  },
  async addEq() {
    const { p } = here(), others = master.properties.filter(x => x !== p && x.equipments.length), used = names(p.equipments);
    const k = await menuDlg('設備を追加', [['new', '空の設備を追加'], master.library.length && ['lib', '共通テンプレートから追加'], p.equipments.length && ['same', 'この物件の設備をコピー'], others.length && ['other', '他の物件からコピー']]);
    const one = q => ({ id: q.id, name: q.name, sub: `${q.items.length}項目${used.includes(q.name) ? `・登録済み →「${freeName(q.name, used)}」で追加` : ''}` });
    if (k === 'new') { const v = await nameDlg('設備を追加', '', 50, used, '追加'); if (!v) return; p.equipments.push({ id: uid(), name: v, items: [] }); }
    else if (k === 'lib') { const ids = await pickDlg('共通テンプレートを選ぶ', [{ items: master.library.map(one) }], '追加'); if (!ids) return; if (!await copyEqs(p, master.library.filter(t => ids.includes(t.id)))) return; }
    else if (k === 'same') { const ids = await pickDlg('コピーする設備を選ぶ', [{ items: p.equipments.map(one) }], 'コピー'); if (!ids) return; if (!await copyEqs(p, p.equipments.filter(q => ids.includes(q.id)))) return; }
    else if (k === 'other') {
      const ids = await pickDlg('コピーする設備を選ぶ', others.map(o => ({ name: o.name, items: o.equipments.map(one) })), 'コピー'); if (!ids) return;
      if (!await copyEqs(p, others.flatMap(o => o.equipments).filter(q => ids.includes(q.id)))) return;
    } else return;
    changed();
  },
  async eqMenu(b) {
    const { p } = here(), q = p.equipments.find(x => x.id === b.dataset.id);
    const k = await menuDlg(q.name, [['items', 'チェック項目を編集'], ['hist', 'この設備の履歴'], ['ren', '名前を変更'], ['del', '削除', 1]]);
    if (k === 'items') return go(`t/${p.id}/${q.id}`);
    if (k === 'hist') { search.h = ''; return go('history/' + q.id); }
    if (k === 'ren') { const v = await nameDlg('設備名を変更', q.name, 50, names(p.equipments, q)); if (!v) return; q.name = v; }
    else if (k === 'del') { if (!await confirmDlg('設備を削除しますか？', `「${q.name}」とチェック項目を削除します。過去の履歴は残ります。`, '削除する', 1)) return; drop(p.equipments, q); delete drafts[q.id]; await put('drafts', drafts); }
    else return;
    changed();
  },
  async addItem() {
    const { o } = here();
    const v = await nameDlg('チェック項目を追加', '', 100, names(o.items), '追加'); if (!v) return;
    o.items.push({ id: uid(), name: v }); await changed(); scrollTo(0, document.body.scrollHeight);
  },
  async itemMenu(b) {
    const { o } = here(), i = o.items.find(x => x.id === b.dataset.id);
    const k = await menuDlg(i.name, [['ren', '項目名を変更'], ['del', '削除', 1]]);
    if (k === 'ren') { const v = await nameDlg('項目名を変更', i.name, 100, names(o.items, i)); if (!v) return; i.name = v; }
    else if (k === 'del') { if (!await confirmDlg('項目を削除しますか？', `「${i.name}」を削除します。`, '削除する', 1)) return; drop(o.items, i); }
    else return;
    changed();
  },
  async toLib() {
    const { o } = here(), v = await nameDlg('共通テンプレート名', freeName(o.name, names(master.library)), 50, names(master.library), '登録'); if (!v) return;
    master.library.push({ id: uid(), name: v, items: cloneItems(o.items) }); await changed(); alertDlg('登録しました', `「${v}」を共通テンプレートに登録しました。`);
  },
  async addLib() {
    const v = await nameDlg('共通テンプレートを追加', '', 50, names(master.library), '追加'); if (!v) return;
    const t = { id: uid(), name: v, items: [] }; master.library.push(t); await saveMaster(); go('t/lib/' + t.id);
  },
  async libMenu(b) {
    const a = master.library, t = a.find(x => x.id === b.dataset.id), k = await menuDlg(t.name, [['ren', '名前を変更'], ['del', '削除', 1]]);
    if (k === 'ren') { const v = await nameDlg('テンプレート名を変更', t.name, 50, names(a, t)); if (!v) return; t.name = v; }
    else if (k === 'del') { if (!await confirmDlg('共通テンプレートを削除しますか？', `「${t.name}」を削除します。作成済みの設備には影響しません。`, '削除する', 1)) return; drop(a, t); }
    else return;
    changed();
  },
  async judge(b) {
    const { eid } = here(), id = b.closest('[data-item]').dataset.item, d = drafts[eid] ||= {}, v = b.dataset.v, old = d[id];
    if (old && old.r === v) {
      if (old.why && !await confirmDlg('未確認に戻しますか？', '入力した例外の理由は消えます。', '戻す', 1)) return;
      delete d[id];
    } else d[id] = { r: v, why: (old && old.why) || '' };
    if (!Object.keys(d).length) delete drafts[eid];
    await put('drafts', drafts); render();
    if (v === 'exception' && drafts[eid]?.[id]) $(`[data-item="${id}"] textarea`)?.focus({ preventScroll: true });
  },
  async discard() {
    if (!await confirmDlg('入力を破棄しますか？', '今回の判定と理由がすべて消えます。', '破棄する', 1)) return;
    delete drafts[here().eid]; await put('drafts', drafts); render();
  },
  async commit(b) {
    const { p, q } = here(), d = drafts[q.id] || {};
    const bad = q.items.find(i => !d[i.id] || d[i.id].r === 'exception' && !d[i.id].why.trim());
    if (bad) {
      await alertDlg('まだ確定できません', d[bad.id] ? `「${bad.name}」の例外理由を入力してください。` : `未確認が${q.items.filter(i => !d[i.id]).length}件残っています。`);
      const s = $(`[data-item="${bad.id}"]`); s.classList.add('miss'); s.scrollIntoView({ block: 'center' }); return;
    }
    b.disabled = true;
    const r = { id: uid(), at: new Date().toISOString(), propertyId: p.id, propertyName: p.name, equipmentId: q.id, equipmentName: q.name, sent: false,
      items: q.items.map(i => ({ id: i.id, name: i.name, result: d[i.id].r, ...(d[i.id].r === 'exception' ? { reason: d[i.id].why.trim() } : {}) })) };
    const rest = { ...drafts }; delete rest[q.id];
    try { await guard(tx((kv, rs) => { rs.put(r); kv.put(rest, 'drafts'); })); } catch { b.disabled = false; return; }
    records.push(r); drafts = rest;
    location.replace('#/done/' + r.id);
    if (syncing) await syncing;   // 送信中の処理があれば終わってから、この記録を送る
    runSync();
  },
  async restore() {
    const { ok, e } = await (async () => {
      if (!await confirmDlg('シートの内容を読み込みますか？', `この端末の物件・設備・共通テンプレート（物件${master.properties.length}件）は、シートの内容に置き換わります。履歴は両方とも残ります。`, '読み込む')) return {};
      if (syncing) await syncing;
      try { await restore(); return { ok: 1 }; } catch (e) { return { e }; }
    })();
    render();
    if (ok) await alertDlg('復元しました', `物件${master.properties.length}件、履歴${records.length}件です。`);
    if (e) await alertDlg('復元できませんでした', e.message);
    if (ok) runSync();
  },
  async force() {
    if (!await confirmDlg('シートを上書きしますか？', `シートの物件${sync.conflict.properties}件を、この端末の物件${master.properties.length}件に置き換えます。`, '上書きする', 1)) return;
    if (syncing) await syncing;
    try { await push(true); await put('sync', sync); render(); } catch (e) { alertDlg('保存できませんでした', e.message); }
  }
};
document.addEventListener('click', e => {
  const b = e.target.closest('[data-act]');
  if (b) acts[b.dataset.act](b);
  else if (!e.target.closest('input,textarea,label,dialog')) document.activeElement.blur?.();
});
let reasonTimer;
document.addEventListener('input', e => {
  const t = e.target;
  if (t.dataset.search) { search[t.dataset.search] = t.value; drawList(); }
  if ('reason' in t.dataset) { drafts[here().eid][t.closest('[data-item]').dataset.item].why = t.value; clearTimeout(reasonTimer); reasonTimer = setTimeout(() => put('drafts', drafts), 300); }
});
document.addEventListener('submit', async e => {
  if (e.target.id !== 'conf') return;
  e.preventDefault();
  const f = e.target, url = f.url.value.trim(), key = f.key.value.trim(), err = $('.err', f), btn = $('button', f);
  if (!/^https:\/\/script\.google\.com\/.+\/exec$/.test(url)) return err.textContent = 'URLは https://script.google.com/ で始まり /exec で終わるものを入力してください';
  if (!key) return err.textContent = '合言葉を入力してください';
  document.activeElement.blur(); btn.disabled = true; btn.textContent = '確認中…'; err.textContent = '';
  if (syncing) await syncing;
  if (url !== conf.url) { sync.revs = []; sync.conflict = null; sync.dirty = true; }
  conf = { url, key };
  await put('conf', conf);
  try {
    const r = await api('ping'); sync.mailTo = r.mailTo; await runSync();
    render(); if (!sync.conflict && !sync.error) alertDlg('接続できました', `送信先は ${r.mailTo} です。`);
  } catch (x) { sync.error = x.message; await put('sync', sync); render(); alertDlg('接続できませんでした', x.message); }
});

/* 並べ替え */
let dragging = null;
document.addEventListener('pointerdown', e => {
  const g = e.target.closest('[data-grip]'); if (!g) return;
  e.preventDefault(); dragging = g.closest('li'); dragging.classList.add('drag'); g.setPointerCapture(e.pointerId);
});
document.addEventListener('pointermove', e => {
  if (!dragging) return;
  const p = dragging.previousElementSibling, n = dragging.nextElementSibling, mid = x => { const r = x.getBoundingClientRect(); return r.top + r.height / 2; };
  if (p && e.clientY < mid(p)) p.before(dragging); else if (n && e.clientY > mid(n)) n.after(dragging);
  if (e.clientY < 140) scrollBy(0, -10); else if (e.clientY > innerHeight - 110) scrollBy(0, 10);
});
function dropRow() {
  if (!dragging) return;
  const ul = dragging.parentElement, k = ul.dataset.sort, ids = [...ul.children].map(l => l.dataset.id), h = here();
  dragging = null;
  const a = { props: () => master.properties, lib: () => master.library, eqs: () => h.p.equipments, items: () => h.o.items }[k]();
  const was = a.map(x => x.id).join();
  a.sort((x, y) => ids.indexOf(x.id) - ids.indexOf(y.id));
  if (was === ids.join()) render(); else changed();
}
document.addEventListener('pointerup', dropRow);
document.addEventListener('pointercancel', dropRow);

/* ===== 起動 ===== */
const wantSync = () => { if (unsent().length || sync.dirty) runSync(); };
(async () => {
  try {
    db = await openDb();
    const [m, d, c, s, r] = await Promise.all([...['master', 'drafts', 'conf', 'sync'].map(k => read('kv', 'get', k)), read('records', 'getAll')]);
    if (m) master = m; if (d) drafts = d; if (c) conf = c; if (s) sync = s; records = r;
  } catch (e) { $('#app').innerHTML = '<p class="empty">端末内のデータを開けませんでした。プライベートブラウズを解除し、開き直してください。</p>'; return; }
  addEventListener('hashchange', render); render();
  navigator.storage?.persist?.();
  addEventListener('online', wantSync);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) wantSync(); });
  setInterval(() => { if (!document.hidden && navigator.onLine) wantSync(); }, 60000);
  wantSync();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js');
})();
