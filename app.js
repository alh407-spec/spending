'use strict';
/* Records live only on this phone, in the store that store.js opens, as these documents:
   setup      {accts, cats, debts, recs, prefs}, each a map of id -> record
   m-YYYY-MM  {tx: id -> transaction}
   A deleted record is stored as null.
   recs hold everything that repeats: {freq, tpl, anchor, k, bill}. Occurrence k is the next one not yet logged.
   bill is {sub, auto, trial}; an expense repeat without it is an automatic bill. A bill with auto false waits to be marked paid.
   Money is whole cents. */
const $ = s => document.querySelector(s), main = $('#main'), sheet = $('#sheet');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const pad = n => String(n).padStart(2, '0');
const iso = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const today = () => iso(new Date());
const day = s => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d || 1); };
const shiftMonth = (m, n) => { const d = day(m); d.setMonth(d.getMonth() + n); return iso(d).slice(0, 7); };
const fmtDate = (s, o) => day(s).toLocaleDateString(undefined, o);
const sum = a => a.reduce((x, y) => x + y, 0);
const CURRENCIES = ['USD', 'CAD', 'AUD', 'NZD', 'GBP', 'EUR', 'INR', 'ZAR', 'MXN', 'SGD', 'CHF'];
const FREQ = { week: 'Every week', fortnight: 'Every 2 weeks', month: 'Every month', quarter: 'Every 3 months', half: 'Every 6 months', year: 'Every year' };
const STEP = { month: 1, quarter: 3, half: 6, year: 12 };

const ICON = {
  tag: 'M3 12V4h8l10 10-8 8z M7.5 8.5h.01', chart: 'M4 20V10 M10 20V4 M16 20v-8 M21 20H3', plus: 'M12 5v14 M5 12h14',
  list: 'M5 3h14v18l-3-2-2 2-2-2-2 2-2-2-3 2z M9 8h6 M9 12h6', bank: 'M3 9l9-6 9 6z M5 9v9 M10 9v9 M14 9v9 M19 9v9 M3 21h18',
  flag: 'M5 21V4 M5 4c5-3 8 3 14 0v10c-6 3-9-3-14 0', gear: 'M4 7h10 M18 7h2 M4 17h2 M10 17h10 M16 5v4 M8 15v4', left: 'M15 5l-7 7 7 7', right: 'M9 5l7 7-7 7',
  bill: 'M6 3h12v18l-3-2-3 2-3-2-3 2z M9 8h6 M9 12h6', inbox: 'M12 3v11 M7.5 10l4.5 4.5 4.5-4.5 M4 15v5h16v-5',
  edit: 'M4 20l1-5L16 4l4 4L9 19z', x: 'M6 6l12 12 M18 6L6 18'
};
const icon = n => `<svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="${ICON[n]}"/></svg>`;

/* ---------- store ---------- */
const installed = navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
let offline = false, raw = {}, db = null, mode = 'wait', ready = false, stale = false, S = null;
let view = 'budget', month = today().slice(0, 7), debtId = null, query = '', acctFilter = '', catFilter = '', openGroup = null, shown = 150, billFilter = 'all', draft = null;
let queue = Promise.resolve();
const KINDS = ['accts', 'cats', 'debts', 'recs'];
const monthDoc = date => 'm-' + date.slice(0, 7);

function derive() {
  const setup = raw.setup || {}, s = { prefs: setup.prefs || {}, tx: [] };
  for (const k of KINDS) s[k] = Object.entries(setup[k] || {}).filter(e => e[1]).map(([id, v]) => ({ ...v, id })).sort((a, b) => (a.o || 0) - (b.o || 0));
  for (const [id, d] of Object.entries(raw)) if (id !== 'setup') for (const [t, v] of Object.entries(d.tx || {})) if (v) s.tx.push({ ...v, id: t });
  s.tx.sort((a, b) => a.date < b.date ? 1 : a.date > b.date ? -1 : (b.at || 0) - (a.at || 0));
  s.cat = Object.fromEntries(s.cats.map(c => [c.id, c]));
  s.acct = Object.fromEntries(s.accts.map(c => [c.id, c]));
  S = s;
}
const merge = (a, b) => { const o = { ...a }; for (const k in b) o[k] = b[k] && typeof b[k] === 'object' && !Array.isArray(b[k]) && o[k] ? merge(o[k], b[k]) : b[k]; return o; };
const limit = p => { let t; return Promise.race([p, new Promise((_, no) => t = setTimeout(() => no({ code: 'timeout' }), 15000))]).finally(() => clearTimeout(t)); };
async function attempt(fn) {
  try { return await limit(fn()); } catch (e) {
    if (e?.code !== 'unavailable') throw e;
    await new Promise(r => setTimeout(r, 600 + Math.random() * 600));
    return limit(fn());
  }
}
const why = e => e?.code === 'quota_exceeded' ? 'Your iPhone is out of storage, so this was not saved.' : e?.code === 'loading' ? 'Still opening your records. Try again in a moment.' : 'The phone couldn’t save that. Tap Save again.';

/* patch: {docId: {kind: {id: record|null}}}. Returns the patch that undoes it. */
function write(patch) {
  const run = async () => {
    if (mode !== 'sample' && !ready) throw { code: 'loading' };
    const undo = {};
    for (const d in patch) for (const k in patch[d]) for (const id in patch[d][k]) {
      const old = raw[d]?.[k]?.[id] ?? null, now = patch[d][k][id];
      ((undo[d] ??= {})[k] ??= {})[id] = old && now && typeof old === 'object' && !Array.isArray(now) ? { ...Object.fromEntries(Object.keys(now).filter(x => !(x in old)).map(x => [x, null])), ...old } : old;   // a field this adds goes back to null
    }
    for (const d in patch) {
      if (mode !== 'sample') {
        const ref = db.doc('ledger/' + d), had = !!raw[d];
        await attempt(() => had ? ref.update(patch[d]) : ref.set(patch[d]));
      }
      raw = { ...raw, [d]: merge(raw[d] || {}, patch[d]) };
    }
    derive(); render();
    return undo;
  };
  const p = queue.then(run); queue = p.catch(() => {}); return p;
}
/* Swap every record for another full set (restore, erase). */
function replaceAll(next) {
  const run = async () => {
    if (mode !== 'sample' && !ready) throw { code: 'loading' };
    const before = raw;
    if (mode !== 'sample') {
      for (const d in next) await attempt(() => db.doc('ledger/' + d).set(next[d]));
      for (const d in before) if (!next[d]) await attempt(() => db.doc('ledger/' + d).delete());
    }
    raw = next; derive(); render();
    return before;
  };
  const p = queue.then(run); queue = p.catch(() => {}); return p;
}

async function connect() {
  const late = setTimeout(() => { if (!ready) { stale = true; if (mode === 'wait') mode = 'slow'; render(); } }, 10000);
  if (!installed) { clearTimeout(late); mode = 'browser'; render(); return; }   // Safari keeps separate storage, so records never start there
  db = phoneStore;
  liveSub();
  function liveSub() {
    db.collection('ledger').onSnapshot(snap => {
      const docs = {}; for (const d of snap.docs) docs[d.id] = d.data();
      live = docs; liveReady = !snap.metadata.fromCache;
      if (liveReady) { clearTimeout(late); stale = false; }
      if (mode !== 'sample') adopt();
    }, () => { clearTimeout(late); ready = liveReady = false; stale = true; if (mode !== 'sample') { if (mode !== 'live') mode = 'slow'; render(); } });
  }
}
let live = {}, liveReady = false;
function adopt() {
  raw = live; ready = liveReady; derive();
  if (raw.setup) mode = 'live'; else if (ready) mode = 'new'; else return;
  render(); if (ready && mode === 'live') repeat();
}

/* ---------- repeating transactions ---------- */
function occurrence(anchor, freq, k) {
  const d = day(anchor);
  if (freq === 'week' || freq === 'fortnight') { d.setDate(d.getDate() + k * (freq === 'week' ? 7 : 14)); return iso(d); }
  const n = d.getDate(); d.setDate(1); d.setMonth(d.getMonth() + k * STEP[freq]);
  d.setDate(Math.min(n, new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate())); return iso(d);
}
const nextK = (anchor, freq) => { let k = 1; while (occurrence(anchor, freq, k) <= today()) k++; return k; };
let repeating = false;
async function repeat() {
  if (repeating) return; repeating = true;
  const patch = {}, recs = {};
  for (const r of S.recs) {
    if (isBill(r) && !isAuto(r)) continue;   // waits to be marked paid
    let k = r.k, date;
    while ((date = occurrence(r.anchor, r.freq, k)) <= today()) {
      const id = payId(r, date), d = monthDoc(date);   // a fixed id, so nothing is added twice
      if (raw[d]?.tx?.[id] === undefined) ((patch[d] ??= { tx: {} }).tx)[id] = { ...r.tpl, date, rec: r.id, due: date, cleared: false, at: Date.now() };
      k++;
    }
    if (k !== r.k) recs[r.id] = { k };
  }
  try { if (Object.keys(recs).length) await write({ ...patch, setup: { recs } }); } catch { /* tried again next time the app opens */ }
  repeating = false;
}

/* ---------- bills ---------- */
const payId = (r, due) => `r-${r.id}-${due}`;
const isBill = r => r.tpl.type === 'out', isAuto = r => r.bill ? !!r.bill.auto : true, isSub = r => r.bill ? !!r.bill.sub : r.tpl.cat === 'subs';
const dueOn = (r, k = r.k) => occurrence(r.anchor, r.freq, k), onTrial = r => !!r.bill?.trial && r.bill.trial === dueOn(r);
const daysTo = (a, b = today()) => Math.round((day(a) - day(b)) / 864e5);
const monthly = r => Math.round(r.tpl.amt * ({ week: 52 / 12, fortnight: 26 / 12 }[r.freq] || 1 / STEP[r.freq]));
const bills = () => S.recs.filter(isBill).map(r => ({ r, due: dueOn(r) })).sort((a, b) => a.due < b.due ? -1 : a.due > b.due ? 1 : 0);
const WEAK = new Set('payment payments bill bills online purchase card debit credit store market company service services subscription monthly the and inc llc com www autopay account transfer deposit bank check insurance loan city'.split(' '));
const words = s => String(s || '').toLowerCase().replace(/['’]/g, '').split(/[^a-z\u00c0-\u024f]+/).filter(w => w.length > 2 && !WEAK.has(w));
/* Do two names look like the same business? 2 for yes ("Netflix", "NETFLIX.COM 866-579 CA"), 1 for perhaps (they share a word), 0 for no. */
function alike(a, b) {
  const A = words(a), B = words(b); if (!A.length || !B.length) return 0;
  const ja = A.join(''), jb = B.join('');
  if (A.every(w => B.includes(w)) || (ja.length > 5 && jb.includes(ja)) || (jb.length > 5 && ja.includes(jb))) return 2;
  return A.some(w => w.length > 3 && B.includes(w)) ? 1 : 0;
}
function billNotice() {
  if (view === 'bills') return '';
  const soon = bills().filter(b => daysTo(b.due) <= 3), wait = soon.filter(b => !isAuto(b.r) && !(onTrial(b.r) && b.due >= today())), late = wait.filter(b => b.due < today()), trial = soon.filter(b => onTrial(b.r) && b.due >= today());
  const text = [trial.length && `${trial[0].r.tpl.payee} free trial ends ${near(trial[0].due)}.`, late.length ? `${late.length === 1 ? `${late[0].r.tpl.payee} is` : `${late.length} bills are`} overdue.` : wait.length && `${wait.length === 1 ? `${wait[0].r.tpl.payee} is` : `${wait.length} bills are`} due ${wait.length === 1 ? near(wait[0].due) : 'in the next 3 days'}.`].filter(Boolean).join(' ');
  return text && `<div class="banner row"><span>${esc(text)}</span><button class="soft sm" data-a="go:bills">See bills</button></div>`;
}
const near = d => { const n = daysTo(d); return n === 0 ? 'today' : n === 1 ? 'tomorrow' : n === -1 ? 'yesterday' : 'on ' + fmtDate(d, { weekday: 'short', month: 'short', day: 'numeric' }); };

/* ---------- sums ---------- */
const money = c => new Intl.NumberFormat(undefined, { style: 'currency', currency: CURRENCIES.includes(S?.prefs.cur) ? S.prefs.cur : 'USD' }).format((Number(c) || 0) / 100);
function parseAmount(str) {
  let s = String(str).replace(/[^\d.,-]/g, '');
  const neg = s.startsWith('-'), m = s.match(/[.,](\d{0,2})$/);
  const whole = (m ? s.slice(0, m.index) : s).replace(/\D/g, ''), cents = m ? (m[1] + '00').slice(0, 2) : '00';
  if (!whole && !(m && m[1])) return null;
  return (neg ? -1 : 1) * (Number(whole || 0) * 100 + Number(cents));
}
const plain = c => (c / 100).toFixed(2);
const parts = t => t.splits?.length ? t.splits : [{ cat: t.cat, amt: t.amt }];
const happened = t => t.date <= today();
const inMonth = m => S.tx.filter(t => t.date.startsWith(m) && happened(t));
function balance(a) {
  return (a.open || 0) + sum(S.tx.filter(happened).map(t => t.type === 'move' ? (t.to === a.id ? t.amt : 0) - (t.acc === a.id ? t.amt : 0) : t.acc !== a.id ? 0 : t.type === 'in' ? t.amt : -t.amt));
}
function spentByCat(m) {
  const o = {};
  for (const t of inMonth(m)) if (t.type !== 'move') for (const p of parts(t)) {
    const c = S.cat[p.cat]; if (t.type === 'in' && (!c || c.kind === 'in')) continue;
    o[c ? c.id : ''] = (o[c ? c.id : ''] || 0) + (t.type === 'in' ? -p.amt : p.amt);
  }
  return o;
}
const spendCats = () => S.cats.filter(c => c.kind !== 'in');
const groups = () => [...new Set(spendCats().map(c => c.group || 'Everyday'))];
const payments = d => S.tx.filter(t => t.debt === d.id && happened(t));
function debtInfo(d) {
  const pays = payments(d), paidIn = sum(pays.map(t => t.amt)), owed = Math.max(0, d.owed0 - paidIn), start = Math.max(d.start, owed);
  const paid = start - owed, week = new Date(); week.setDate(week.getDate() - 6);
  const recent = Math.min(paid, sum(pays.filter(t => t.date >= iso(week)).map(t => t.amt)));
  let bal = owed, n = 0, interest = 0;
  if (d.pay > 0) while (bal > 0 && n < 1200) { const i = bal * d.rate / 1200; if (d.pay <= i) { n = Infinity; break; } interest += i; bal += i - d.pay; n++; }
  return { pays, paidIn, owed, start, paid, recent, pct: start ? paid / start * 100 : 100, n: d.pay > 0 ? (n >= 1200 ? Infinity : n) : null, interest };
}
const span = n => { const y = Math.floor(n / 12), m = n % 12; return [y && `${y} yr`, m && `${m} mo`].filter(Boolean).join(' '); };

/* ---------- views ---------- */
const TABS = [['budget', 'tag', 'Categories'], ['insights', 'chart', 'Insights'], ['+', 'plus', 'Add'], ['tx', 'list', 'Transactions'], ['bills', 'bill', 'Bills'], ['accounts', 'bank', 'Accounts'], ['debts', 'flag', 'Debts'], ['settings', 'gear', 'Settings']];
const head = (title, extra = '') => `<header><h1>${esc(title)}</h1>${extra}<button class="phone" data-a="go:settings" aria-label="Settings">${icon('gear')}</button></header>`;
const monthBar = () => `<div class="month"><button data-a="month:-1" aria-label="Previous month">${icon('left')}</button><strong>${fmtDate(month, { month: 'long', year: 'numeric' })}</strong><button data-a="month:1" aria-label="Next month">${icon('right')}</button></div>`;
const meter = (v, of) => `<div class="meter${v > of ? ' over' : ''}"><i style="width:${of > 0 ? Math.max(0, Math.min(100, v / of * 100)) : v > 0 ? 100 : 0}%"></i></div>`;
const stat = (l, v, c = '') => `<div><span>${l}</span><b class="${c}">${v}</b></div>`;

function render() {
  const inApp = mode === 'live' || mode === 'sample';
  $('#nav').hidden = !inApp; document.body.style.paddingLeft = inApp ? '' : '0';
  if (!inApp) { if (!main.querySelector('form.start') || mode !== 'new') main.innerHTML = welcome(); return; }
  const cur = view === 'debt' ? 'debts' : view;
  $('#nav').innerHTML = TABS.map(([v, i, l]) => v === '+'
    ? `<button class="add" data-a="tx" aria-label="Add transaction">${icon(i)}<span>${l}</span></button>`
    : `<button data-a="go:${v}" class="${v === 'debts' || v === 'settings' || v === 'bills' ? 'side' : ''}" ${cur === v || (v === 'tx' && cur === 'bills' && innerWidth < 760) || (v === 'accounts' && cur === 'debts' && innerWidth < 760) ? 'aria-current="page"' : ''}>${icon(i)}<span>${l}</span></button>`).join('');
  const f = document.activeElement?.id, sel = f === 'q' ? document.activeElement.selectionStart : 0;
  main.innerHTML = (mode === 'sample' ? `<div class="banner row"><span>You’re looking at sample data.</span><button class="soft sm" data-a="leave">Use my own</button></div>` : stale ? `<p class="banner" style="padding:12px 14px">Your records are slow to open. If this stays, close the app and open it again.</p>` : '') + (view !== 'settings' && backupDue() ? `<div class="banner row"><span>${S.prefs.backup ? 'It’s been a month since your last backup.' : 'Your records are only on this phone. Save a backup.'}</span><button class="soft sm" data-a="go:settings">Back up</button></div>` : '') + billNotice() + VIEWS[view]();
  if (f === 'q' && $('#q')) { $('#q').focus(); $('#q').setSelectionRange(sel, sel); }
}

function backupDue() {
  if (mode !== 'live' || S.tx.length < 10) return false;
  const d = new Date(); d.setDate(d.getDate() - 30); return !S.prefs.backup || S.prefs.backup < iso(d);
}

function welcome() {
  if (mode === 'wait') return `<p class="wait">Opening your records…</p>`;
  const sample = `<button class="soft" type="button" data-a="sample">Look around with sample data</button>`;
  if (mode === 'browser') return `<div class="welcome"><h1>Put this on your iPhone</h1><p>Install it from Safari so your records have a permanent home on the phone.</p><section class="card"><ol class="steps"><li>In Safari, tap the Share button. It may be inside the ••• menu.</li><li>Choose <b>Add to Home Screen</b>. If you see <b>Open as Web App</b>, leave it on. Then tap <b>Add</b>.</li><li>Open <b>Spending</b> from your Home Screen once while you’re online. After that it works without internet.</li></ol>${sample}</section></div>`;
  if (mode !== 'new') return `<div class="welcome"><h1>Your records didn’t open</h1><p>Swipe the app closed and open it again. If this keeps happening, restart your iPhone. Don’t delete the app, because that would delete your records.</p></div>`;
  return `<div class="welcome"><h1>Know where your money goes</h1><p>Log what you spend, set monthly budgets and watch debts shrink.</p>
  <form class="card start"><h2>Set up your records</h2>
  <label class="f">Main account name<input id="w-name" name="name" value="Checking" required maxlength="40"></label>
  <div class="two"><label class="f">Balance today<input id="w-bal" name="bal" inputmode="decimal" placeholder="0.00"></label>
  <label class="f">Currency<select id="w-cur" name="cur">${CURRENCIES.map(c => `<option>${c}</option>`).join('')}</select></label></div>
  <p class="sm mute"><b>Where this is kept:</b> only on this iPhone. Nothing is sent anywhere, and it never connects to your bank. That also means nobody can recover it for you: deleting the app deletes your records, so save a backup now and then.</p>
  <p class="err" role="alert"></p><button class="primary">Start my records</button>${sample}<button class="soft" type="button" data-a="restore">Restore a backup</button><input id="file" type="file" accept=".json,application/json,text/plain" hidden></form></div>`;
}

const VIEWS = {
  budget() {
    const spent = spentByCat(month), cats = spendCats(), total = sum(cats.map(c => c.budget || 0)), used = sum(Object.values(spent));
    const row = c => { const s = spent[c.id] || 0, b = c.budget || 0; return `<button class="item" data-a="cat:${esc(c.id)}"><div class="row"><span class="t name">${esc(c.name)}${icon('edit')}</span><span class="num">${b ? `<b class="${s > b ? 'neg' : ''}">${money(Math.abs(b - s))}</b> <span class="mute sm">${s > b ? 'over' : 'left'}</span>` : money(s)}</span></div>${b ? meter(s, b) : ''}<div class="s">${b ? `${money(s)} of ${money(b)}` : 'No budget set'}</div></button>`; };
    const addTo = (label, g) => `<button class="item link" data-a="newcat:${esc(g)}">+ Add ${g ? `to ${esc(label)}` : 'an income type'}</button>`;
    return head('Categories', `<button data-a="cat" aria-label="Add a category">${icon('plus')}</button>`) + monthBar() + `<section class="card stats" style="margin-bottom:14px">${stat('Budgeted', money(total))}${stat('Spent', money(used))}${total ? stat(total - used < 0 ? 'Over' : 'Left', money(Math.abs(total - used)), total - used < 0 ? 'neg' : 'pos') : ''}</section>
    <div class="grid tiles">${groups().map(g => `<section class="card list"><div class="row"><h2>${esc(g)}</h2><button class="link" data-a="groupedit:${esc(g)}">Rename</button></div>${cats.filter(c => (c.group || 'Everyday') === g).map(row).join('')}${addTo(g, g)}</section>`).join('')}
    ${spent[''] ? `<section class="card"><h2>Uncategorized</h2><div class="row"><span class="mute">Spending with no category</span><b class="num">${money(spent[''])}</b></div></section>` : ''}
    <section class="card list"><h2>Income</h2>${S.cats.filter(c => c.kind === 'in').map(c => `<button class="item" data-a="cat:${esc(c.id)}"><div class="row"><span class="t name">${esc(c.name)}${icon('edit')}</span><span class="num">${money(sum(inMonth(month).filter(t => t.type === 'in').flatMap(parts).filter(p => p.cat === c.id).map(p => p.amt)))}</span></div></button>`).join('')}${addTo('income', '')}</section></div>
    <p class="center" style="margin-top:16px"><button class="soft" data-a="cat">Add a category or group</button></p>`;
  },

  insights() {
    const spent = spentByCat(month), list = inMonth(month).filter(t => t.type !== 'move'), inc = {};
    for (const t of list) if (t.type === 'in') for (const p of parts(t)) { const c = S.cat[p.cat]; if (!c || c.kind === 'in') inc[c?.name || 'Other income'] = (inc[c?.name || 'Other income'] || 0) + p.amt; }
    const out = groups().map(g => ({ name: g, amt: sum(spendCats().filter(c => (c.group || 'Everyday') === g).map(c => spent[c.id] || 0)), g }));
    if (spent['']) out.push({ name: 'Uncategorized', amt: spent[''], g: '' });
    const right = out.filter(o => o.amt > 0), left = Object.entries(inc).map(([name, amt]) => ({ name, amt }));
    const tin = sum(left.map(x => x.amt)), tout = sum(out.map(x => x.amt)), flowOut = sum(right.map(x => x.amt));
    const payees = {}; for (const t of list) if (t.type === 'out') payees[t.payee || 'No payee'] = (payees[t.payee || 'No payee'] || 0) + t.amt;
    const top = Object.entries(payees).sort((a, b) => b[1] - a[1]).slice(0, 6);
    const six = [...Array(6)].map((_, i) => { const m = shiftMonth(month, i - 5), a = inMonth(m); const sp = sum(Object.values(spentByCat(m))); return { m, i: sum(a.filter(t => t.type === 'in').flatMap(parts).filter(p => !S.cat[p.cat] || S.cat[p.cat].kind === 'in').map(p => p.amt)), o: Math.max(0, sp) }; });
    const max = Math.max(1, ...six.flatMap(x => [x.i, x.o]));
    if (!right.some(r => r.g === openGroup)) openGroup = right.length ? [...right].sort((a, b) => b.amt - a.amt)[0].g : null;
    const picked = right.find(r => r.g === openGroup);
    if (tin > flowOut) right.push({ name: 'Kept', amt: tin - flowOut, kept: 1 }); else if (flowOut > tin) left.push({ name: 'From balance', amt: flowOut - tin, kept: 1 });
    return head('Insights') + monthBar() + (list.length ? `<div class="grid tiles">
    <section class="card wide"><h2>Where your money went</h2><div class="stats" style="max-width:460px">${stat('Money in', money(tin))}${stat('Money out', money(tout))}${stat(tin < tout ? 'Short' : 'Kept', money(Math.abs(tin - tout)), tin < tout ? 'neg' : 'pos')}</div>${flow(left, right)}
    ${picked ? `<div class="row" style="padding-top:12px;border-top:1px solid var(--line)"><h3>${esc(picked.name)}</h3><b class="num">${money(picked.amt)}</b></div>${spendCats().filter(c => (c.group || 'Everyday') === picked.g && spent[c.id]).sort((a, b) => spent[b.id] - spent[a.id]).map(c => `<div class="row mute" style="padding-top:8px"><span>${esc(c.name)}</span><span class="num">${money(spent[c.id])}</span></div>`).join('')}` : ''}</section>
    <section class="card"><h2>Top payees</h2>${top.length ? `<div class="bars">${top.map(([n, a]) => `<span>${esc(n)}</span><span class="num">${money(a)}</span><div class="meter"><i style="width:${a / top[0][1] * 100}%"></i></div>`).join('')}</div>` : '<p class="mute">No spending this month.</p>'}</section>
    <section class="card"><h2>Six months</h2><div class="key"><span><i></i>In</span><span><i></i>Out</span></div><div class="cols">${six.map(x => { const l = `${fmtDate(x.m, { month: 'long' })}: ${money(x.i)} in, ${money(x.o)} out`; return `<button data-a="setmonth:${x.m}" title="${esc(l)}" aria-label="${esc(l)}" ${x.m === month ? 'aria-current="true"' : ''}><div><i style="height:${x.i / max * 100}%"></i><i style="height:${x.o / max * 100}%"></i></div>${fmtDate(x.m, { month: 'short' })}</button>`; }).join('')}</div></section></div>`
      : `<section class="card empty"><h2>Nothing logged this month</h2><p>Add a few transactions and this page shows where the money went.</p><button class="primary" data-a="tx">Add transaction</button></section>`);
  },

  tx() {
    return head('Transactions', `<button data-a="bank" aria-label="Import a bank file">${icon('inbox')}</button>`) + seg('tx') + monthBar() + `<div class="filters"><input id="q" type="search" placeholder="Search all months" value="${esc(query)}" aria-label="Search all transactions"><select id="fa" aria-label="Account"><option value="">All accounts</option>${S.accts.map(a => `<option value="${esc(a.id)}" ${a.id === acctFilter ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}</select></div>
    ${catFilter ? `<div class="banner row"><span>Only ${esc(S.cat[catFilter]?.name)}</span><button class="soft sm" data-a="clearcat">Show all</button></div>` : ''}
    <div id="list">${txList()}</div>
    ${S.recs.some(r => !isBill(r)) ? `<section class="card" style="margin-top:14px"><h2>Repeating income and transfers</h2>${S.recs.filter(r => !isBill(r)).map(r => `<div class="item row"><div><div class="t">${esc(r.tpl.payee || 'Transfer')} · ${money(r.tpl.amt)}</div><div class="s">${FREQ[r.freq] || ''}, next ${fmtDate(occurrence(r.anchor, r.freq, r.k), { month: 'short', day: 'numeric' })}</div></div><button class="soft sm" data-a="stop:${esc(r.id)}">Stop</button></div>`).join('')}</section>` : ''}
    <p class="center" style="margin-top:16px"><button class="soft" data-a="bank">Import a bank file</button></p>`;
  },

  bills() {
    const all = bills(), L = all.filter(b => billFilter === 'all' || isSub(b.r)), end = iso(new Date(new Date().getFullYear(), new Date().getMonth() + 1, 0)), now = today();
    const left = sum(L.map(({ r }) => { let k = r.k, n = 0; while (dueOn(r, k) <= end) { n += r.tpl.amt; k++; } return n; }));
    const ids = new Set(L.map(b => b.r.id)), paid = S.tx.filter(t => ids.has(t.rec) && t.date.startsWith(now.slice(0, 7)) && happened(t));
    const subs = all.filter(b => isSub(b.r)), live = sum(subs.filter(b => !onTrial(b.r)).map(b => monthly(b.r))), trials = sum(subs.filter(b => onTrial(b.r)).map(b => monthly(b.r)));
    const row = ({ r, due }) => { const n = daysTo(due); return `<div class="item bill"><button data-a="bill:${esc(r.id)}"><div class="row"><span class="t">${esc(r.tpl.payee || 'No name')}</span><b class="num">${money(r.tpl.amt)}</b></div><div class="s">${onTrial(r) ? `<b class="neg">Free trial ends ${near(due)}</b>` : `<span class="${n < 0 ? 'neg' : ''}">${n < 0 ? 'Was due' : 'Due'} ${near(due)}</span> · ${FREQ[r.freq]}`}</div></button>${isAuto(r) ? '<span class="tag">Automatic</span>' : `<button class="soft sm" data-a="paybill:${esc(r.id)}" aria-label="Mark ${esc(r.tpl.payee)} paid">Mark paid</button>`}</div>`; };
    const part = (title, f) => { const x = L.filter(f); return x.length ? `<section class="card list"><h2>${title}</h2>${x.map(row).join('')}</section>` : ''; };
    return head('Bills', `<button data-a="bill" aria-label="Add a bill">${icon('plus')}</button>`) + seg('bills') + (all.length ? `<div class="chips pick" style="margin-bottom:14px"><button data-a="billfilter:all" aria-pressed="${billFilter === 'all'}">All bills</button><button data-a="billfilter:subs" aria-pressed="${billFilter === 'subs'}">Subscriptions</button></div>
    <section class="card stats" style="margin-bottom:14px">${billFilter === 'all' ? stat('Still due this month', money(left)) + stat('Paid this month', money(sum(paid.map(t => t.amt))), 'pos') + (subs.length ? stat('Subscriptions a month', money(live)) : '') : stat('A month', money(live)) + stat('A year', money(live * 12)) + (trials ? stat('More after trials', money(trials)) : '')}</section>
    <div class="grid tiles">${part('Overdue', b => b.due < now)}${part('Next 7 days', b => b.due >= now && daysTo(b.due) <= 7)}${part('Later', b => daysTo(b.due) > 7)}${L.length ? '' : '<section class="card empty"><h2>No subscriptions yet</h2><p>Tap a bill and turn on Subscription, or add one.</p></section>'}
    ${paid.length ? `<section class="card list"><h2>Paid this month</h2>${paid.map(txRow).join('')}</section>` : ''}</div>
    <p class="center" style="margin-top:16px"><button class="soft" data-a="bill">Add a bill</button> <button class="soft" data-a="cal">Add dates to Calendar</button></p>`
      : `<section class="card empty"><h2>No bills yet</h2><p>Add rent, utilities and subscriptions to see what’s due and what’s paid.</p><button class="primary" data-a="bill">Add a bill</button></section>`);
  },

  accounts() {
    const live = S.accts.filter(a => !a.closed), row = a => { const b = balance(a), un = S.tx.filter(t => (t.acc === a.id || t.to === a.id) && !t.cleared && happened(t)).length; return `<button class="item" data-a="acct:${esc(a.id)}"><div class="row"><div><div class="t">${esc(a.name)}</div><div class="s">${esc(a.closed ? 'Closed' : a.kind)}${un ? ` · ${un} not cleared` : ''}</div></div><b class="num ${b < 0 ? 'neg' : ''}">${money(b)}</b></div></button>`; };
    return head('Accounts') + seg('accounts') + `<section class="card center" style="margin-bottom:14px"><p class="mute">Total in accounts</p><p class="big">${money(sum(S.accts.map(balance)))}</p></section>
    <section class="card list">${live.map(row).join('')}${S.accts.filter(a => a.closed).map(row).join('') || ''}${S.accts.length ? '' : '<p class="empty">No accounts yet.</p>'}</section>
    <p class="center" style="margin-top:16px"><button class="soft" data-a="acct">Add an account</button> <button class="soft" data-a="move">Move money</button></p>`;
  },

  debts() {
    const L = S.debts.map(d => ({ d, i: debtInfo(d) })), owed = sum(L.map(x => x.i.owed)), paid = sum(L.map(x => x.i.paid));
    return head('Debts') + seg('debts') + (L.length ? `<section class="card stats" style="margin-bottom:14px">${stat('Still owed', money(owed))}${stat(`Paid off ${Math.round(paid / (paid + owed || 1) * 100)}%`, money(paid), 'pos')}</section><div class="grid tiles">${L.map(({ d, i }) => `<button class="card ${i.owed ? '' : 'done'}" style="text-align:left" data-a="debt:${esc(d.id)}"><div class="row"><h3>${esc(d.name)}</h3><b class="num ${i.owed ? '' : 'pos'}">${i.owed ? money(i.owed) : 'Paid off'}</b></div><p class="sm mute">${esc(d.kind)} · ${Number(d.rate)}%</p>${meter(i.pct, 100)}<div class="row sm mute"><span>${i.pct.toFixed(1)}% paid off</span><span>${i.owed ? (i.n && isFinite(i.n) ? `Clear in ${span(i.n)}` : '') : `${money(i.start)} cleared`}</span></div></button>`).join('')}</div>`
      : `<section class="card empty"><h2>No debts tracked</h2><p>Add a card or loan to follow it down to zero.</p></section>`) + `<p class="center" style="margin-top:16px"><button class="soft" data-a="debtedit">Add a debt</button></p>`;
  },

  debt() {
    const d = S.debts.find(x => x.id === debtId); if (!d) { view = 'debts'; return VIEWS.debts(); }
    const i = debtInfo(d);
    return `<header><button data-a="go:debts" aria-label="Back to debts">${icon('left')}</button><div style="flex:1"><h1>${esc(d.name)}</h1></div><button data-a="debtedit:${esc(d.id)}" aria-label="Edit debt">${icon('edit')}</button></header>
    <div class="grid tiles"><section class="card center"><p class="big pos">${i.pct.toFixed(1)}%</p><p class="mute">${money(i.paid)} paid of ${money(i.start)}</p>${path(i)}${i.recent ? `<p class="sm mute"><i style="display:inline-block;width:11px;height:11px;border-radius:50%;background:var(--amber)"></i> ${money(i.recent)} in the last 7 days</p>` : ''}</section>
    <div class="grid"><section class="card stats">${stat('Still owed', money(i.owed))}${stat('Paid off', money(i.paid), 'pos')}</section>
    ${i.owed ? `<button class="primary" style="min-height:54px" data-a="pay:${esc(d.id)}">Log a payment</button><section class="card"><h3>${i.n === null ? 'Add a monthly payment to see a payoff date' : !isFinite(i.n) ? 'This payment doesn’t cover the interest' : `Clear in about ${span(i.n)}`}</h3><p class="mute sm" style="margin-top:4px">${i.n && isFinite(i.n) ? `Paying ${money(d.pay)} a month at ${Number(d.rate)}%, with about ${money(i.interest)} more in interest.` : i.n === null ? 'Tap the pencil to add one.' : `At ${Number(d.rate)}%, ${money(d.pay)} a month would never clear it.`} When a statement adds interest or fees, tap the pencil and update what you owe.</p></section>` : ''}
    <section class="card list"><h2>Payments</h2>${i.pays.map(txRow).join('') || '<p class="mute">None logged yet.</p>'}</section></div></div>`;
  },

  settings() {
    const b = S.prefs.backup;
    return `<header><h1>Settings</h1></header><div class="grid tiles"><section class="card"><h2>Currency</h2><select id="cur" aria-label="Currency">${CURRENCIES.map(c => `<option ${c === (S.prefs.cur || 'USD') ? 'selected' : ''}>${c}</option>`).join('')}</select><p class="sm mute" style="margin-top:8px">This changes the symbol only. Amounts aren’t converted.</p></section>
    <section class="card"><h2>Backup</h2><p class="mute sm">${b ? `Last backup ${fmtDate(b, { month: 'long', day: 'numeric', year: 'numeric' })}.` : 'No backup yet.'} Choose Save to Files, then iCloud Drive, so a copy survives if you lose your phone.</p>
    <div class="row wrap" style="justify-content:flex-start;margin-top:12px"><button class="primary" style="flex:none" data-a="backup">Save a backup</button><button class="soft" data-a="csv">Export CSV</button><button class="soft" data-a="restore">Restore a backup</button></div><input id="file" type="file" accept=".json,application/json,text/plain" hidden></section>
    <section class="card"><h2>Import from your bank</h2><p class="mute sm">Download your transactions from your bank’s website as a CSV, QFX or OFX file, then open it here. The file is read on this phone and isn’t sent anywhere.</p><button class="soft" style="margin-top:12px" data-a="bank">Choose a bank file</button></section>
    <section class="card wide"><h2>Where your records are</h2><p class="mute">Only on this iPhone. The app sends nothing anywhere. Deleting the app from your Home Screen, or erasing your iPhone, deletes them.</p><p class="sm" style="margin-top:8px">${offline ? 'Ready to work without internet.' : 'Not ready to work without internet yet. Open the app once while you’re online.'}</p>${mode === 'live' ? `<button class="danger" style="padding:0;margin-top:8px" data-a="erase" data-sure="Tap again to erase everything">Erase all records</button>` : ''}</section></div>`;
  }
};
const SEGS = [[['accounts', 'Accounts'], ['debts', 'Debts']], [['tx', 'Transactions'], ['bills', 'Bills']]];
const seg = v => `<div class="seg phone">${SEGS.find(g => g.some(x => x[0] === v)).map(([k, l]) => `<button data-a="go:${k}" aria-pressed="${k === v}">${l}</button>`).join('')}</div>`;

function txRow(t) {
  const p = parts(t), name = t.type === 'move' ? `${S.acct[t.acc]?.name || 'Account'} to ${S.acct[t.to]?.name || 'account'}` : t.payee || 'No payee';
  const cats = t.type === 'move' ? 'Transfer' : p.length > 1 ? `Split: ${p.map(x => S.cat[x.cat]?.name || 'Uncategorized').join(', ')}` : S.cat[p[0].cat]?.name || 'Uncategorized';
  return `<button class="item" data-a="tx:${esc(t.id)}"><div class="row"><div><div class="t">${esc(name)}</div><div class="s">${esc([cats, t.type !== 'move' && S.acct[t.acc]?.name, t.rec && (t.type === 'out' ? 'Bill' : 'Repeats'), t.cleared && 'Cleared'].filter(Boolean).join(' · '))}</div></div><span class="num ${t.type === 'in' ? 'pos' : ''}" style="font-weight:600">${t.type === 'in' ? '+' : t.type === 'out' ? '−' : ''}${money(t.amt)}</span></div></button>`;
}
function txList() {
  const q = query.trim().toLowerCase();
  const all = S.tx.filter(t => (q || t.date.startsWith(month)) && (!acctFilter || t.acc === acctFilter || t.to === acctFilter) && (!catFilter || (t.type !== 'move' && parts(t).some(p => p.cat === catFilter)))
    && (!q || [t.payee, t.note, plain(t.amt), S.acct[t.acc]?.name, ...parts(t).map(p => S.cat[p.cat]?.name)].join(' ').toLowerCase().includes(q)));
  if (!all.length) return `<section class="card empty"><h2>${q || catFilter || acctFilter ? 'No matches' : 'Nothing logged this month'}</h2><p>${q ? 'Try a shorter word or an amount.' : 'Tap the plus button to add a transaction.'}</p></section>`;
  let last = ''; const y = new Date(); y.setDate(y.getDate() - 1);
  return `<section class="card list">${all.slice(0, shown).map(t => { const h = t.date !== last ? `<div class="day">${t.date === today() ? 'Today' : t.date === iso(y) ? 'Yesterday' : fmtDate(t.date, { weekday: 'long', month: 'short', day: 'numeric', ...(q ? { year: 'numeric' } : {}) })}${t.date > today() ? ' · upcoming' : ''}</div>` : ''; last = t.date; return h + txRow(t); }).join('')}</section>${all.length > shown ? `<p class="center" style="margin-top:12px"><button class="soft" data-a="more">Show more</button></p>` : ''}`;
}

/* Money-in on the left, one trunk, money-out on the right. Band height is the amount. */
function flow(left, right) {
  const W = Math.max(290, Math.min(900, main.clientWidth - 66)), wide = W > 520, lab = wide ? 170 : 104, x1 = lab, x2 = W - lab, mid = W / 2, total = sum(left.map(n => n.amt)) || 1;
  const plot = Math.max(190, 48 * Math.max(left.length, right.length)), k = (plot - 10) / total;
  const place = ns => { let y = 0; ns.forEach(n => { n.h = Math.max(2, n.amt * k); n.slot = Math.max(42, n.h + 8); n.y = y + (n.slot - n.h) / 2; y += n.slot; }); return y; };
  const H = Math.max(place(left), place(right)), trunk = total * k, ty = (H - trunk) / 2;
  for (const ns of [left, right]) { const off = (H - sum(ns.map(n => n.slot))) / 2; let y = ty; for (const n of ns) { n.y += off; n.ty = y; y += n.amt * k; } }
  const band = (a, ya, b, yb, h, c) => { const m = (a + b) / 2; return `<path d="M${a} ${ya}C${m} ${ya} ${m} ${yb} ${b} ${yb}v${h}C${m} ${yb + h} ${m} ${ya + h} ${a} ${ya + h}z" fill="${c}"/>`; };
  const cut = s => { const n = wide ? 20 : 12; return s.length > n ? s.slice(0, n - 1) + '…' : s; };
  const text = (n, x, a) => `<text x="${x}" y="${n.y + n.h / 2 - 3}" text-anchor="${a}" ${n.g === openGroup && n.g !== undefined ? 'text-decoration="underline"' : ''}>${esc(cut(n.name))}</text><text class="v" x="${x}" y="${n.y + n.h / 2 + 14}" text-anchor="${a}">${money(n.amt)}</text>`;
  return `<svg class="flow" viewBox="0 0 ${W} ${H}" role="group" aria-label="Money in to money out" style="margin:14px 0">
  ${left.map(n => `<g><title>${esc(n.name)}: ${money(n.amt)}</title>${band(x1 + 10, n.y, mid - 5, n.ty, n.h, 'var(--pale)')}<rect x="${x1}" y="${n.y}" width="10" height="${n.h}" rx="2" fill="${n.kept ? 'var(--amber)' : 'var(--green)'}"/>${text(n, x1 - 8, 'end')}</g>`).join('')}
  ${right.map(n => `<g ${n.kept ? '' : `role="button" tabindex="0" data-a="group:${esc(n.g)}"`}><title>${esc(n.name)}: ${money(n.amt)}</title><rect x="${mid}" y="${n.y + n.h / 2 - 21}" width="${W - mid}" height="42" fill="transparent"/>${band(mid + 5, n.ty, x2 - 10, n.y, n.h, n.g === openGroup && !n.kept ? 'var(--mid)' : 'var(--pale)')}<rect x="${x2 - 10}" y="${n.y}" width="10" height="${n.h}" rx="2" fill="${n.kept ? 'var(--mid)' : 'var(--green)'}"/>${text(n, x2 + 8, 'start')}</g>`).join('')}
  <rect x="${mid - 5}" y="${ty}" width="10" height="${trunk}" rx="2" fill="var(--ink)"/></svg>`;
}
/* One hundred steps from start to finish; amber marks the last seven days. */
function path(i) {
  const d = 'M44 286H276a28 28 0 0 0 0-56H44a28 28 0 0 1 0-56H276a28 28 0 0 0 0-56H44a28 28 0 0 1 0-56H276';
  const r = i.start ? i.recent / i.start * 100 : 0, old = Math.max(0, i.pct - r), line = (c, dash, w = 34) => `<path d="${d}" pathLength="100" fill="none" stroke="${c}" stroke-width="${w}" ${dash ? `stroke-dasharray="${dash}"` : ''}/>`;
  return `<svg class="path" viewBox="0 0 320 336" role="img" aria-label="${i.pct.toFixed(1)} percent of the way to debt free">${line('var(--soft)')}${old > 0 ? line('var(--green)', `${old} 200`) : ''}${r > 0 ? line('var(--amber)', `0 ${old} ${r} 200`) : ''}${line('var(--card)', '.22 .78', 36)}<text x="44" y="326">Start</text><text x="276" y="32" text-anchor="end">Debt free</text></svg>`;
}

/* ---------- sheets ---------- */
let F = null;   // the open sheet: {name, arg, id, ...}
const foot = (del, label = 'Save') => `<p class="err" role="alert"></p><div class="foot">${del || ''}<button type="button" class="soft" data-a="close">Cancel</button><button class="primary">${label}</button></div>`;
const del = (a, sure, label = 'Delete') => `<button type="button" class="danger" data-a="${a}" data-sure="${sure}">${label}</button>`;
const field = (id, label, value, attrs = '') => `<label class="f">${label}<input id="${id}" name="${id}" value="${esc(value)}" ${attrs}></label>`;
const options = (list, v) => list.map(o => `<option ${o === v ? 'selected' : ''}>${esc(o)}</option>`).join('');
function open(name, arg, extra = {}) {
  F = { name, arg, id: arg || uid(), ...extra };
  sheet.innerHTML = SHEETS[name](); if (!sheet.open) sheet.showModal(); sheet.scrollTop = 0;
  if (name === 'tx') { syncTx(); if (!arg) $('#t-amt').focus(); }
}
const catOptions = (type, v) => { const o = l => l.map(c => `<option value="${esc(c.id)}" ${c.id === v ? 'selected' : ''}>${esc(c.name)}</option>`).join(''); const inc = `<optgroup label="Income">${o(S.cats.filter(c => c.kind === 'in'))}</optgroup>`; const sp = groups().map(g => `<optgroup label="${esc(type === 'in' ? 'Refund: ' + g : g)}">${o(spendCats().filter(c => (c.group || 'Everyday') === g))}</optgroup>`).join(''); return `<option value="">Uncategorized</option>` + (type === 'in' ? inc + sp : sp); };
const pickCat = (type, v) => catOptions(type, v) + '<option value="+new">+ New category…</option>';
const acctOptions = v => S.accts.filter(a => !a.closed || a.id === v).map(a => `<option value="${esc(a.id)}" ${a.id === v ? 'selected' : ''}>${esc(a.name)}</option>`).join('');
const splitRow = (p = {}) => `<div class="split"><select name="s-cat" aria-label="Split category">${catOptions(F.type, p.cat)}</select><input name="s-amt" inputmode="decimal" placeholder="0.00" aria-label="Split amount" value="${p.amt ? plain(p.amt) : ''}"><button type="button" data-a="unsplit" aria-label="Remove this part">${icon('x')}</button></div>`;

const SHEETS = {
  tx() {
    const t = S.tx.find(x => x.id === F.arg), d = S.debts.find(x => x.id === (t?.debt || F.debt)), open = S.accts.filter(a => !a.closed);
    const lastAcc = S.tx.find(x => x.type !== 'move' && S.acct[x.acc] && !S.acct[x.acc].closed)?.acc || open[0]?.id;
    const v = t || { type: F.type || 'out', date: null, payee: d?.name || '', cat: d ? S.cats.find(c => c.debt)?.id : '', acc: lastAcc, amt: d?.pay || 0 };
    F.type = v.type; F.old = t; F.debt = d?.id || null; F.touched = !!t || !!d; F.dated = !!t;
    const rec = S.recs.find(r => r.id === t?.rec), types = [['out', 'Expense'], ['in', 'Income'], ['move', 'Transfer']];
    return `<form class="${v.type}"><h2 id="sheet-title">${d ? 'Payment toward ' + esc(d.name) : t ? 'Edit transaction' : 'Add transaction'}</h2>
    ${d ? `<input type="radio" name="type" value="out" checked hidden>` : `<div class="seg" role="radiogroup" aria-label="Type">${types.map(([k, l]) => `<label><input type="radio" name="type" value="${k}" ${k === v.type ? 'checked' : ''}>${l}</label>`).join('')}</div>`}
    <input id="t-amt" name="amt" class="amount" inputmode="decimal" autocomplete="off" placeholder="0.00" aria-label="Amount" value="${v.amt ? plain(v.amt) : ''}">
    <div class="nomove"><label class="f">Payee<input id="t-payee" name="payee" value="${esc(v.payee)}" autocomplete="off" maxlength="80" placeholder="Who was it with?"></label><div class="chips" id="chips" style="margin-top:8px"></div></div>
    <div class="nomove" id="one"><label class="f"><span class="row" style="color:var(--mute)">Category<span id="left" class="pos"></span></span><select id="t-cat" name="cat">${pickCat(v.type, v.cat)}</select></label><div id="newcat" class="two" style="margin-top:10px" hidden><label class="f">New category<input id="t-new" name="newcat" maxlength="40" autocomplete="off"></label><label class="f" id="t-newg-l">Group<select id="t-newg" name="newgroup">${options(groups().length ? groups() : ['Everyday'], 'Everyday')}</select></label></div></div>
    <div class="nomove"><div id="splits">${(v.splits || []).map(splitRow).join('')}</div><div class="row"><button type="button" class="soft sm" style="flex:none" data-a="split">Split across categories</button><span id="splitleft" class="sm mute"></span></div></div>
    <div class="two"><label class="f"><span class="mute" id="acc-l">Account</span><select id="t-acc" name="acc">${acctOptions(v.acc)}</select></label><label class="f onlymove">To<select id="t-to" name="to">${acctOptions(v.to || open.find(a => a.id !== v.acc)?.id)}</select></label>
    <label class="f nomove">Date<input id="t-date" name="date" type="date" value="${v.date || today()}" required></label></div><label class="f onlymove">Date<input id="t-date2" type="date" value="${v.date || today()}"></label>
    <label class="f">Notes<textarea id="t-note" name="note" rows="2" maxlength="500">${esc(v.note)}</textarea></label>
    <div class="two"><label class="c"><input type="checkbox" id="t-clr" name="cleared" ${v.cleared ? 'checked' : ''}>Cleared</label>${rec?.bill ? `<button type="button" class="soft" data-a="bill:${esc(rec.id)}">Open its bill</button>` : `<select id="t-freq" name="freq" aria-label="Repeat"><option value="">Doesn’t repeat</option>${Object.entries(FREQ).map(([k, l]) => `<option value="${k}" ${rec?.freq === k ? 'selected' : ''}>${l}</option>`).join('')}</select>`}</div>
    ${rec ? `<p class="sm mute">${rec.bill ? 'Changes here affect only this payment.' : 'Changes here also apply to future repeats.'}</p>` : ''}${foot(t ? del('deltx', 'Tap to confirm') : '')}</form>`;
  },
  cat() {
    const c = S.cat[F.arg] || { kind: F.group === '' ? 'in' : 'out', group: F.group || 'Everyday' };
    return `<form><h2 id="sheet-title">${F.arg ? 'Edit category' : 'Add a category'}</h2>${field('name', 'Name', c.name, 'required maxlength="40"')}
    <label class="f">Used for<select id="c-kind" name="kind"><option value="out">Spending</option><option value="in" ${c.kind === 'in' ? 'selected' : ''}>Income</option></select></label>
    <div class="two" id="c-spend" ${c.kind === 'in' ? 'hidden' : ''}>${field('group', 'Group', c.group || 'Everyday', 'list="gl" maxlength="30" autocomplete="off"')}${field('budget', 'Monthly budget', c.budget ? plain(c.budget) : '', 'inputmode="decimal" placeholder="None"')}<datalist id="gl">${options(groups())}</datalist><p class="sm mute" style="grid-column:1/-1">Type a new group name to start a new group.</p></div>
    ${F.arg ? `<button type="button" class="soft" data-a="seecat:${esc(F.arg)}">See transactions</button>` : ''}${foot(F.arg ? del('delcat', 'Tap to confirm') : '')}</form>`;
  },
  bill() {
    const r = S.recs.find(x => x.id === F.arg), t = r?.tpl || {}, open = S.accts.filter(a => !a.closed), sub = r ? isSub(r) : billFilter === 'subs';
    F.rec = r; F.touched = !!r; F.due = r ? dueOn(r) : '';
    return `<form class="out"><h2 id="sheet-title">${r ? 'Edit bill' : 'Add a bill'}</h2>
    ${field('name', 'Name', t.payee, 'required maxlength="80" autocomplete="off" placeholder="Such as Rent or Netflix"')}
    <div class="two">${field('amt', 'Amount', t.amt ? plain(t.amt) : '', 'inputmode="decimal" required placeholder="0.00" autocomplete="off"')}<label class="f">How often<select id="b-freq" name="freq">${Object.entries(FREQ).map(([k, l]) => `<option value="${k}" ${k === (r?.freq || 'month') ? 'selected' : ''}>${l}</option>`).join('')}</select></label></div>
    <div class="two"><label class="f"><span class="mute" id="b-due-l">Next due</span><input id="b-due" name="due" type="date" value="${F.due}" required></label><label class="f">Paid from<select id="b-acc" name="acc">${acctOptions(t.acc || open[0]?.id)}</select></label></div>
    <label class="f">Category<select id="b-cat" name="cat">${catOptions('out', r ? t.cat : sub && S.cat.subs ? 'subs' : '')}</select></label>
    <label class="c"><input type="checkbox" id="b-sub" name="sub" ${sub ? 'checked' : ''}>This is a subscription</label>
    <label class="c" id="b-trial-l"><input type="checkbox" id="b-trial" name="trial" ${r && onTrial(r) ? 'checked' : ''}>I’m on a free trial</label>
    <label class="c"><input type="checkbox" id="b-auto" name="auto" ${r && isAuto(r) ? 'checked' : ''}>Log it for me on the due date</label><p class="sm mute" style="margin-top:-8px">Use this for autopay with a steady amount. Otherwise you mark it paid yourself.</p>
    ${r ? `<div class="two"><button type="button" class="soft" data-a="cal:${esc(r.id)}">Add to Calendar</button><button type="button" class="soft" data-a="skip:${esc(r.id)}">Skip this one</button></div>` : ''}${foot(r ? del('stopbill', 'Tap to confirm', 'Remove') : '')}</form>`;
  },
  paybill() {
    const r = F.rec = S.recs.find(x => x.id === F.arg), due = F.due = dueOn(r), had = S.tx.filter(t => t.type === 'out' && !t.rec && !t.debt === !r.tpl.debt && Math.abs(daysTo(t.date, due)) <= 10 && (alike(t.payee, r.tpl.payee) || t.amt === r.tpl.amt)).sort((a, b) => Math.abs(daysTo(a.date, due)) - Math.abs(daysTo(b.date, due)))[0];
    return `<form class="out"><h2 id="sheet-title">Pay ${esc(r.tpl.payee)}</h2><p class="mute sm">Due ${fmtDate(due, { weekday: 'long', month: 'long', day: 'numeric' })}. Saving adds it to Transactions.</p>
    ${had ? `<div class="banner row" style="margin:0"><span>Already logged? ${esc(had.payee || 'No payee')}, ${money(had.amt)}, ${fmtDate(had.date, { month: 'short', day: 'numeric' })}</span><button type="button" class="soft sm" data-a="uselogged:${esc(had.id)}">Use that</button></div>` : ''}
    <input id="p-amt" name="amt" class="amount" inputmode="decimal" autocomplete="off" aria-label="Amount paid" value="${plain(r.tpl.amt)}">
    <div class="two"><label class="f">Paid on<input id="p-date" name="date" type="date" value="${today()}" required></label><label class="f">Paid from<select id="p-acc" name="acc">${acctOptions(r.tpl.acc)}</select></label></div>${foot('', 'Mark paid')}</form>`;
  },
  groupedit() {
    return `<form><h2 id="sheet-title">Rename group</h2>${field('name', 'Name', F.arg, 'required maxlength="30"')}<p class="sm mute">To move one category to another group, tap that category.</p>${foot()}</form>`;
  },
  acct() {
    const a = S.acct[F.arg], b = a ? balance(a) : 0;
    return `<form><h2 id="sheet-title">${a ? 'Edit account' : 'Add an account'}</h2>${field('name', 'Name', a?.name, 'required maxlength="40"')}
    <label class="f">Type<select id="a-kind" name="kind">${options(['Checking', 'Savings', 'Cash', 'Credit card', 'Other'], a?.kind)}</select></label>
    ${field('bal', 'Balance today', a ? plain(Math.abs(b)) : '', 'inputmode="decimal" placeholder="0.00"')}
    <label class="c"><input type="checkbox" id="a-neg" name="neg" ${b < 0 ? 'checked' : ''}>This is money I owe</label>
    ${a ? `<label class="c"><input type="checkbox" id="a-closed" name="closed" ${a.closed ? 'checked' : ''}>Account is closed</label>` : ''}${foot(a ? del('delacct', 'Tap to confirm') : '')}</form>`;
  },
  debtedit() {
    const d = S.debts.find(x => x.id === F.arg), i = d && debtInfo(d);
    return `<form><h2 id="sheet-title">${d ? 'Edit debt' : 'Add a debt'}</h2>${field('name', 'Name', d?.name, 'required maxlength="40" placeholder="Such as Visa or Car"')}
    <div class="two"><label class="f">Type<select id="d-kind" name="kind">${options(['Credit card', 'Vehicle loan', 'Student loan', 'Mortgage', 'Personal loan', 'Medical', 'Other'], d?.kind)}</select></label>${field('rate', 'Interest rate %', d?.rate, 'inputmode="decimal" placeholder="0"')}</div>
    <div class="two">${field('owed', 'You owe now', i ? plain(i.owed) : '', 'inputmode="decimal" required placeholder="0.00"')}${field('start', 'Starting amount', d ? plain(i.start) : '', 'inputmode="decimal" placeholder="Same as now"')}</div>
    ${field('pay', 'Monthly payment you plan', d?.pay ? plain(d.pay) : '', 'inputmode="decimal" placeholder="Optional"')}${foot(d ? del('deldebt', 'Tap to confirm') : '')}</form>`;
  }
};

function syncTx() {
  const f = sheet.querySelector('form'), type = f.elements.type.value;
  f.className = type;
  if (type !== F.type) { const keep = $('#t-cat').value; F.type = type; $('#t-cat').innerHTML = pickCat(type, keep); if (keep === '+new') $('#t-cat').value = keep; for (const s of f.querySelectorAll('.split select')) s.innerHTML = catOptions(type, s.value); }
  $('#acc-l').textContent = type === 'move' ? 'From' : 'Account';
  const q = $('#t-payee').value.trim().toLowerCase(), seen = new Set(), names = [];
  for (const t of S.tx) { const n = t.payee; if (n && !t.debt && t.type === type && !seen.has(n.toLowerCase()) && n.toLowerCase().includes(q) && n.toLowerCase() !== q) { seen.add(n.toLowerCase()); names.push(n); if (names.length > 5) break; } }
  $('#chips').innerHTML = F.debt ? '' : names.map(n => `<button type="button" data-a="payee" data-v="${esc(n)}">${esc(n)}</button>`).join('');
  const rows = [...f.querySelectorAll('.split')], total = parseAmount($('#t-amt').value) || 0; $('#one').hidden = rows.length > 0;
  if (rows.length) { const left = total - sum(rows.map(r => parseAmount(r.querySelector('input').value) || 0)); $('#splitleft').textContent = left ? `${money(Math.abs(left))} ${left > 0 ? 'left to assign' : 'too much'}` : 'Adds up'; } else $('#splitleft').textContent = '';
  $('#newcat').hidden = $('#t-cat').value !== '+new'; $('#t-newg-l').hidden = type === 'in';
  const c = S.cat[$('#t-cat').value], m = (f.elements.date.value || today()).slice(0, 7);
  const left = c?.budget && type === 'out' ? c.budget - (spentByCat(m)[c.id] || 0) : null;
  $('#left').textContent = left === null ? '' : `${money(Math.abs(left))} ${left < 0 ? 'over' : 'left'}`; $('#left').className = left < 0 ? 'neg' : 'pos';
}
function syncBill(changed) {
  const sub = $('#b-sub').checked; $('#b-trial-l').hidden = !sub; $('#b-due-l').textContent = sub && $('#b-trial').checked ? 'Trial ends' : 'Next due';
  if (changed === 'b-sub' && !F.touched && S.cat.subs) $('#b-cat').value = sub ? 'subs' : HINTS.find(([id, re]) => S.cat[id]?.kind === 'out' && re.test($('#name').value))?.[0] || '';
}
function fillFromPayee(name) {
  if (F.touched) return;
  const t = S.tx.find(x => x.payee?.toLowerCase() === name.trim().toLowerCase() && x.type === F.type && !x.debt);
  if (t) { if (S.cat[t.cat]) $('#t-cat').value = t.cat; if (S.acct[t.acc] && !S.acct[t.acc].closed) $('#t-acc').value = t.acc; }
}

const sameCat = (name, kind, but) => S.cats.find(c => c.id !== but && c.kind === kind && c.name.trim().toLowerCase() === name.trim().toLowerCase());
/* Each returns a patch, or throws a sentence for the person. */
const SAVE = {
  tx(v, f) {
    const amt = parseAmount(v.amt), type = v.type, move = type === 'move';
    if (!amt || amt < 0) throw 'Enter an amount.';
    if (!v.acc) throw 'Add an account first, on the Accounts page.';
    if (move && v.acc === v.to) throw 'Choose two different accounts.';
    const date = move ? $('#t-date2').value : v.date; if (!date) throw 'Choose a date.';
    const splits = move ? [] : [...f.querySelectorAll('.split')].map(r => ({ cat: r.querySelector('select').value, amt: parseAmount(r.querySelector('input').value) || 0 })).filter(p => p.amt);
    if (splits.some(p => p.amt < 0)) throw 'Split amounts can’t be negative.';
    if (splits.length && sum(splits.map(p => p.amt)) !== amt) throw 'The split amounts need to add up to the total.';
    let cat = v.cat, made = null;
    if (!move && !splits.length && cat === '+new') {
      const name = v.newcat.trim(), kind = type === 'in' ? 'in' : 'out', dup = name && sameCat(name, kind); if (!name) throw 'Name the new category.';
      cat = dup ? dup.id : F.id + 'c'; if (!dup) made = { [cat]: { name, kind, group: kind === 'in' ? '' : v.newgroup, budget: 0, debt: false, o: Date.now() } };
    }
    const old = F.old, base = { type, amt, payee: move ? '' : v.payee.trim(), cat: move ? '' : splits.length ? splits[0].cat : cat, splits, acc: v.acc, to: move ? v.to : '', note: v.note.trim(), debt: move ? null : F.debt };
    const patch = {}, rec = S.recs.find(r => r.id === old?.rec); let recId = rec && (v.freq || rec.bill) ? rec.id : null;
    if (v.freq && !rec && type === 'out' && base.payee && bills().some(b => b.r.tpl.payee.trim().toLowerCase() === base.payee.toLowerCase())) throw `${base.payee} is already in Bills, so choose “Doesn’t repeat” here.`;
    if (v.freq) {
      recId ??= F.id + 'r';
      const same = rec && rec.freq === v.freq && old.date === date;
      patch.setup = { recs: { [recId]: { freq: v.freq, tpl: base, anchor: same ? rec.anchor : date, k: same ? rec.k : nextK(date, v.freq) } } };
    } else if (rec && !rec.bill) patch.setup = { recs: { [rec.id]: null } };
    if (made) patch.setup = { ...patch.setup, cats: made };
    const stay = F.dated || date !== F.opened; // an untouched date means the day it is saved, even if the sheet stayed open past midnight
    const when = stay ? date : today();
    patch[monthDoc(when)] = { tx: { [F.id]: { ...base, date: when, cleared: !!v.cleared, rec: recId, at: old?.at || Date.now(), ...Object.fromEntries(['due', 'imp', 'imp2', 'bank', 'legs'].filter(k => old?.[k]).map(k => [k, old[k]])) } } };
    if (old && monthDoc(old.date) !== monthDoc(when)) patch[monthDoc(old.date)] = { tx: { [F.id]: null } };
    return patch;
  },
  bill(v) {
    const r = F.rec, amt = parseAmount(v.amt), name = v.name.trim(), sub = !!v.sub, auto = !!v.auto; if (!amt || amt < 0) throw 'Enter an amount.'; if (!v.acc) throw 'Add an account first, on the Accounts page.';
    if (bills().some(b => b.r.id !== r?.id && b.r.tpl.payee.trim().toLowerCase() === name.toLowerCase())) throw `${name} is already in Bills.`;
    const same = r && r.freq === v.freq && F.due === v.due, t = r?.tpl, keep = t && t.amt === amt && t.cat === v.cat;
    if (auto && v.due < today()) throw 'To log it for you, the next due date has to be today or later.';
    return { setup: { recs: { [F.id]: { freq: v.freq, anchor: same ? r.anchor : v.due, k: same ? r.k : 0, bill: { sub, auto, trial: sub && v.trial ? v.due : null },
      tpl: { type: 'out', amt, payee: name, cat: v.cat, splits: keep ? t.splits || [] : [], acc: v.acc, to: '', note: t?.note || '', debt: t?.debt || null } } } } };
  },
  paybill(v) {
    const r = F.rec, amt = parseAmount(v.amt); if (!amt || amt < 0) throw 'Enter an amount.'; if (!v.date) throw 'Choose a date.';
    return { [monthDoc(v.date)]: { tx: { [payId(r, F.due)]: { ...r.tpl, amt, splits: amt === r.tpl.amt ? r.tpl.splits || [] : [], acc: v.acc, date: v.date, rec: r.id, due: F.due, cleared: false, at: Date.now() } } }, setup: { recs: { [r.id]: { k: r.k + 1 } } } };
  },
  cat(v) {
    const dup = sameCat(v.name, v.kind, F.id); if (dup) throw `You already have a category called ${dup.name}.`;
    const old = S.cat[F.arg], budget = v.budget ? parseAmount(v.budget) : 0; if (budget === null || budget < 0) throw 'Enter the budget as a number.';
    return { setup: { cats: { [F.id]: { name: v.name.trim(), kind: v.kind, group: v.kind === 'in' ? '' : v.group.trim() || 'Everyday', budget: v.kind === 'in' ? 0 : budget, debt: !!old?.debt, o: old?.o ?? Date.now() } } } };
  },
  groupedit(v) {
    return { setup: { cats: Object.fromEntries(spendCats().filter(c => (c.group || 'Everyday') === F.arg).map(c => [c.id, { group: v.name.trim() }])) } };
  },
  acct(v) {
    const old = S.acct[F.arg]; let bal = v.bal ? parseAmount(v.bal) : 0; if (bal === null) throw 'Enter the balance as a number.';
    bal = v.neg ? -Math.abs(bal) : bal;
    return { setup: { accts: { [F.id]: { name: v.name.trim(), kind: v.kind, open: old ? (old.open || 0) + bal - balance(old) : bal, closed: !!v.closed, o: old?.o ?? Date.now() } } } };
  },
  debtedit(v) {
    const old = S.debts.find(d => d.id === F.arg), owed = parseAmount(v.owed), start = v.start ? parseAmount(v.start) : owed, pay = v.pay ? parseAmount(v.pay) : 0, rate = v.rate ? Number(v.rate.replace(',', '.').replace('%', '')) : 0;
    if (owed === null || owed < 0) throw 'Enter what you owe now.'; if (start === null || pay === null || pay < 0) throw 'Enter amounts as numbers.'; if (!(rate >= 0 && rate < 100)) throw 'Enter the rate as a percentage, such as 19.99.';
    return { setup: { debts: { [F.id]: { name: v.name.trim(), kind: v.kind, rate, start: Math.max(start, owed), owed0: owed + (old ? debtInfo(old).paidIn : 0), pay, o: old?.o ?? Date.now() } } } };
  }
};

let toastT;
function toast(text, undo) {
  const el = $('#toast'); el.innerHTML = `<span>${esc(text)}</span>${undo ? '<button>Undo</button>' : ''}`; el.classList.add('on'); clearTimeout(toastT); toastT = setTimeout(() => el.classList.remove('on'), undo ? 8000 : 5000);
  if (undo) el.querySelector('button').onclick = async () => { el.classList.remove('on'); try { await undo(); toast('Undone'); } catch (e) { toast(why(e)); } };
}
const remove = async (patch, text) => { try { const u = await write(patch); sheet.close(); toast(text, () => write(u)); } catch (e) { const p = sheet.open && sheet.querySelector('.err'); if (p) p.textContent = why(e); else toast(why(e)); } };

/* Calendar file: one repeating all-day event per bill, with an alert at 9 the morning before. */
function calendar(list) {
  const t = s => String(s).replace(/[\\;,]/g, '\\$&').replace(/\r?\n/g, '\\n'), c = d => d.replace(/-/g, ''), next = d => { const x = day(d); x.setDate(x.getDate() + 1); return iso(x); };
  const rule = r => { if (!STEP[r.freq]) return `FREQ=WEEKLY;INTERVAL=${r.freq === 'week' ? 1 : 2}`; const n = Number(r.anchor.slice(8)); return `FREQ=MONTHLY;INTERVAL=${STEP[r.freq]};BYMONTHDAY=${n < 29 ? n : [28, 29, 30, 31].filter(x => x <= n).join(',') + ';BYSETPOS=-1'}`; };
  const stamp = new Date().toISOString().replace(/[-:]|\.\d+/g, '');
  const event = (id, on, rr, title, alert) => ['BEGIN:VEVENT', `UID:${id}@my-spending`, `DTSTAMP:${stamp}`, `DTSTART;VALUE=DATE:${c(on)}`, `DTEND;VALUE=DATE:${c(next(on))}`, ...(rr ? [`RRULE:${rr}`] : []), `SUMMARY:${t(title)}`, 'TRANSP:TRANSPARENT', 'BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${t(alert)}`, 'TRIGGER:-PT15H', 'END:VALARM', 'END:VEVENT'];
  const fold = l => { const out = []; let cur = '', size = 0; for (const ch of l) { const n = new TextEncoder().encode(ch).length; if (size + n > 73) { out.push(cur); cur = ' '; size = 1; } cur += ch; size += n; } return out.concat(cur).join('\r\n'); };
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//My spending//EN', 'CALSCALE:GREGORIAN', ...list.flatMap(({ r, due }) => onTrial(r) ? [...event(`${r.id}-trial`, due, '', `${r.tpl.payee} free trial ends`, `${r.tpl.payee} trial ends tomorrow, then ${money(r.tpl.amt)}`), ...event(r.id, dueOn(r, r.k + 1), rule(r), `${r.tpl.payee} due, ${money(r.tpl.amt)}`, `${r.tpl.payee} is due tomorrow`)]
    : event(r.id, due, rule(r), `${r.tpl.payee} due, ${money(r.tpl.amt)}`, `${r.tpl.payee} is due tomorrow`)), 'END:VCALENDAR', ''].map(fold).join('\r\n');
}
async function saveFile(filename, data) {
  const file = new File([data], filename, { type: filename.endsWith('.csv') ? 'text/csv' : filename.endsWith('.ics') ? 'text/calendar' : 'application/json' });
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file] }); return true; } catch (e) { if (e?.name === 'AbortError') return false; }
  }
  const a = document.createElement('a'); a.href = URL.createObjectURL(file); a.download = filename; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  return true;
}
function readBackup(text) {
  const b = JSON.parse(text); if (b?.app !== 'my-spending' || !b.ledger?.setup) throw 0;
  const out = {}, id = /^[\w-]{1,60}$/, d8 = /^\d{4}-\d{2}-\d{2}$/;
  for (const [k, doc] of Object.entries(b.ledger)) {
    if (k === 'setup') { out.setup = { prefs: doc.prefs || {} }; for (const n of KINDS) out.setup[n] = Object.fromEntries(Object.entries(doc[n] || {}).filter(([i, v]) => id.test(i) && (v === null || typeof v === 'object'))); for (const r of Object.values(out.setup.recs)) if (r && (!d8.test(r.anchor) || !FREQ[r.freq] || !(r.k >= 0) || !r.tpl)) throw 0; }
    else if (/^m-\d{4}-\d{2}$/.test(k)) { const tx = Object.entries(doc.tx || {}); if (tx.some(([i, v]) => !id.test(i) || (v && (!d8.test(v.date) || !Number.isInteger(v.amt) || !['out', 'in', 'move'].includes(v.type))))) throw 0; out[k] = { tx: Object.fromEntries(tx) }; }
    else throw 0;
  }
  return out;
}
function csv() {
  const q = s => { s = String(s ?? ''); if (/^[=+\-@\t]/.test(s)) s = "'" + s; return `"${s.replace(/"/g, '""')}"`; };
  return '\ufeffDate,Type,Payee,Category,Amount,Account,To account,Cleared,Notes\r\n' + S.tx.flatMap(t => parts(t).map(p => [q(t.date), q({ out: 'Expense', in: 'Income', move: 'Transfer' }[t.type]), q(t.payee), q(t.type === 'move' ? '' : S.cat[p.cat]?.name || 'Uncategorized'), (t.type === 'out' ? '-' : '') + plain(p.amt), q(S.acct[t.acc]?.name), q(S.acct[t.to]?.name), t.cleared ? 'Yes' : 'No', q(t.note)].join(','))).join('\r\n');
}

/* ---------- bank import ---------- */
const hash = s => { let a = 0xdeadbeef, b = 0x41c6ce57; for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); a = Math.imul(a ^ c, 2654435761); b = Math.imul(b ^ c, 1597334677); } a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909); b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909); return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36); };
const signed = (t, acc) => t.type === 'move' ? (t.to === acc ? t.amt : 0) - (t.acc === acc ? t.amt : 0) : t.acc !== acc ? 0 : t.type === 'in' ? t.amt : -t.amt;
const bankKey = s => String(s || '').toLowerCase().replace(/[^a-z]+/g, ' ').trim();
/* "POS PURCHASE SQ *MORNING BEAN #0412 SEATTLE" reads better as "Morning Bean Seattle". */
function tidy(s) {
  const t = s.replace(/^(pos|debit card|visa|checkcard|recurring|ach|online|point of sale|card|contactless|interac)\b.{0,12}?\b(purchase|payment|debit|withdrawal|authorized on)\b( authorized on)?[ :-]*/i, '').replace(/\b(sq|tst|sp|py|pp|paypal) ?\*/gi, '').replace(/\b\d{1,2}\/\d{1,2}(\/\d{2,4})?\b/g, '').replace(/#? ?\b[x*\d-]{4,}\b/gi, '').replace(/#\s?\d+/g, '').replace(/\s{2,}/g, ' ').replace(/^[\s*\-:,]+|[\s*\-:,]+$/g, '') || s.trim() || 'Bank transaction';
  return (/[a-z]/.test(t) ? t : t.toLowerCase().replace(/(^|[\s\-&/.])([a-z\u00e0-\u024f])/g, (_, a, b) => a + b.toUpperCase()).replace(/\.Com\b/g, '.com')).slice(0, 80);
}
const HINTS = [['rent', /\brent\b|mortgage/i], ['groceries', /grocer|supermarket|safeway|kroger|aldi|trader joe|whole ?foods|publix|wegmans|costco|loblaw|sobeys|food lion|h-?e-?b\b|instacart/i], ['dining', /restaurant|cafe|coffee|starbucks|mcdonald|chipotle|pizza|doordash|uber ?eats|grubhub|dunkin|taco|burger|chick-?fil/i], ['transport', /\buber\b|\blyft\b|shell|chevron|exxon|\bbp\b|fuel|gas station|parking|transit|sunoco|speedway/i], ['subs', /netflix|spotify|hulu|disney ?plus|apple\.com\/bill|youtube|audible|patreon|prime video/i], ['health', /pharmacy|\bcvs\b|walgreens|dental|medical|clinic/i], ['phone', /verizon|t-?mobile|comcast|xfinity|at&t|spectrum/i], ['utilities', /electric|\bpower\b|water|energy|utilit/i], ['insurance', /insurance|geico|progressive|state farm|allstate/i], ['pay', /payroll|direct dep|salary/i]];
const MOVING = /transfer|xfer|payment|pmt|autopay|thank you|epay/i;

function suggest(row) {
  const type = row.amt < 0 ? 'out' : 'in', key = bankKey(row.desc), name = tidy(row.desc);
  const past = S.tx.find(t => t.bank && bankKey(t.bank) === key && signed(t, F.acc) * row.amt > 0) || S.tx.find(t => t.type === type && !t.debt && t.payee && (t.payee.toLowerCase() === name.toLowerCase() || alike(t.payee, row.desc) === 2));
  if (past?.type === 'move') { const other = past.acc === F.acc ? past.to : past.acc; if (S.acct[other]) return { cat: 'to:' + other, payee: name }; }
  if (past) return { cat: S.cat[past.cat] ? past.cat : '', payee: past.bank && bankKey(past.bank) === key || alike(past.payee, row.desc) === 2 ? past.payee : name };
  const other = MOVING.test(row.desc) && S.accts.find(a => a.id !== F.acc && !a.closed && (a.kind === 'Credit card' || /transfer|xfer/i.test(row.desc)) && alike(a.name, row.desc) === 2); if (other) return { cat: 'to:' + other.id, payee: name };
  const hint = HINTS.find(([id, re]) => S.cat[id] && (S.cat[id].kind === 'in') === (type === 'in') && re.test(row.desc));
  return { cat: hint ? hint[0] : '', payee: name };
}
/* Decide what each bank row is: new, already here, a bill being paid, or the other half of a transfer. */
function planBank() {
  const acc = F.acc, seen = {}, gone = new Set(), have = new Map(), used = new Set(), rows = F.rows;
  for (const [d, doc] of Object.entries(raw)) if (d !== 'setup') for (const [id, t] of Object.entries(doc.tx || {})) if (!t) gone.add(id);
  for (const t of S.tx) { have.set(t.id, t); if (t.imp) have.set(t.imp, t); if (t.imp2) have.set(t.imp2, t); }
  for (const x of rows) {
    const base = `${acc}|${x.fit ? 'f' + x.fit : 'c'}|${x.date}|${Math.abs(x.amt)}|${bankKey(x.desc)}`; seen[base] = (seen[base] || 0) + 1;
    x.id = 'i-' + hash(base + '|' + seen[base]); x.t = x.bill = null; x.as = null; Object.assign(x, suggest(x));
    const t = have.get(x.id); x.kind = t ? 'done' : 'new'; if (t) used.add(t.id); x.gone = !t && gone.has(x.id); x.on = !x.gone;
  }
  const pairs = (test, kind) => {
    const all = []; for (const x of rows) if (x.kind === 'new' && !x.gone) for (const t of S.tx) if (!used.has(t.id)) { const n = Math.abs(daysTo(t.date, x.date)); if (n <= 5) { const like = alike(t.payee, x.desc); if (test(x, t, n, like)) all.push({ x, t, n: n - (like ? 10 : 0) }); } }
    all.sort((a, b) => a.n - b.n); for (const { x, t } of all) if (x.kind === 'new' && !used.has(t.id)) { x.kind = kind; x.t = t; used.add(t.id); }
  };
  const fromBank = t => t.imp || t.id.startsWith('i-');
  pairs((x, t, n, like) => signed(t, acc) === x.amt && (!fromBank(t) || (n === 0 && (like || bankKey(t.bank) === bankKey(x.desc))) || (t.type === 'move' && !t.legs?.includes(acc))), 'same');
  pairs((x, t, n, like) => like === 2 && t.rec && !t.cleared && !t.splits?.length && t.type !== 'move' && signed(t, acc) * x.amt > 0 && ratio(t.amt, x.amt), 'fix');
  const last = rows.reduce((a, x) => x.date > a ? x.date : a, '');
  for (const { r } of bills()) for (let k = r.k; k < r.k + 60; k++) {
    const due = dueOn(r, k); if (daysTo(due, last) > 5) break;
    const room = r.freq === 'week' ? 3 : 5, x = rows.filter(x => x.kind === 'new' && !x.gone && x.amt < 0 && Math.abs(daysTo(x.date, due)) <= room && (alike(r.tpl.payee, x.desc) === 2 ? ratio(r.tpl.amt, x.amt) : -x.amt === r.tpl.amt && (alike(r.tpl.payee, x.desc) || r.tpl.amt >= 5000))).sort((a, b) => Math.abs(daysTo(a.date, due)) - Math.abs(daysTo(b.date, due)))[0];
    if (!x) break; x.kind = 'bill'; x.bill = { r, k, due };
  }
  pairs((x, t, n) => t.type !== 'move' && t.acc !== acc && !t.debt && !t.rec && !t.splits?.length && signed(t, t.acc) === -x.amt && MOVING.test(x.desc) && MOVING.test(t.bank || t.payee), 'half');
}
const ratio = (a, b) => { const q = Math.abs(b) / (a || 1); return q >= .5 && q <= 2; };
const takeRow = x => x.as === 'skip' ? null : x.as === 'new' ? 'new' : x.kind;

function bankPatch(v) {
  const patch = {}, recs = {}, put = (t, id, rec) => ((patch[monthDoc(t)] ??= { tx: {} }).tx)[id] = { ...(patch[monthDoc(t)].tx[id] || {}), ...rec }, n = { new: 0, same: 0, bill: 0, fix: 0, half: 0 };
  let at = Date.now();
  for (const x of F.rows) {
    const as = takeRow(x), amt = Math.abs(x.amt), mark = x.t?.imp ? { imp2: x.id } : { imp: x.id, ...(x.t?.bank ? {} : { bank: x.desc }) }; at++;
    if (!as || as === 'done' || (as === 'new' && x.kind === 'new' && !x.on)) continue; n[as]++;
    if (as === 'same') put(x.t.date, x.t.id, { cleared: true, ...mark, ...(x.t.type === 'move' ? { legs: [...(x.t.legs || []), F.acc] } : {}) });
    else if (as === 'fix') put(x.t.date, x.t.id, { amt, cleared: true, ...mark });
    else if (as === 'half') put(x.t.date, x.t.id, { type: 'move', acc: x.amt < 0 ? F.acc : x.t.acc, to: x.amt < 0 ? x.t.acc : F.acc, payee: '', cat: '', legs: [x.t.acc, F.acc], ...mark });
    else if (as === 'bill') { const { r, k, due } = x.bill, id = payId(r, due); put(x.date, S.tx.some(t => t.id === id) ? x.id : id, { ...r.tpl, amt, splits: amt === r.tpl.amt ? r.tpl.splits || [] : [], acc: F.acc, date: x.date, rec: r.id, due, cleared: true, at, ...mark }); recs[r.id] = { k: k + 1 }; }
    else { const to = x.cat.startsWith('to:') && x.cat.slice(3); put(x.date, x.id, { type: to ? 'move' : x.amt < 0 ? 'out' : 'in', amt, payee: to ? '' : x.payee, cat: to ? '' : x.cat, splits: [], acc: to && x.amt > 0 ? to : F.acc, to: to ? (x.amt > 0 ? F.acc : to) : '', note: '', debt: null, date: x.date, cleared: true, rec: null, at, bank: x.desc, ...(to ? { legs: [F.acc] } : {}) }); }
  }
  /* What the account comes to afterwards, so the person can correct it to what the bank shows. */
  const after = new Map(S.tx.map(t => [t.id, t])); for (const d in patch) for (const id in patch[d].tx) after.set(id, { ...(after.get(id) || {}), ...patch[d].tx[id] });
  const a = S.acct[F.acc], total = (a.open || 0) + sum([...after.values()].filter(happened).map(t => signed(t, F.acc))), setup = {};
  if (Object.keys(recs).length) setup.recs = recs;
  if (v?.bal) { let b = parseAmount(v.bal); if (b === null) throw 'Enter the bank balance as a number, or leave it blank.'; if (v.neg) b = -Math.abs(b); if (b !== total) setup.accts = { [F.acc]: { open: (a.open || 0) + b - total } }; }
  if (Object.keys(setup).length) patch.setup = setup;
  return { patch, n, total };
}

SHEETS.bank = () => {
  const open = S.accts.filter(a => !a.closed); F.acc ||= open[0]?.id;
  return `<form class="out" novalidate><h2 id="sheet-title">Import a bank file</h2><label class="f">Which account is it from?<select id="i-acc" name="acc">${acctOptions(F.acc)}</select></label>
  <button type="button" class="soft" id="i-pick" data-a="pickbank">Choose the file</button><input id="i-file" type="file" hidden>
  <p class="sm mute" id="i-help">Download it from your bank’s website first, as CSV, QFX or OFX, and save it to Files. You check everything before it’s added.</p><div id="i-body" class="grid"></div>${foot('', 'Import')}</form>`;
};

function loadBank(opt) {
  const f = bankFile.read(F.buf, { us: /US$/.test(navigator.language) || (S.prefs.cur || 'USD') === 'USD', ...opt }); F.file = f; F.opt = opt || {};
  F.rows = f.rows.sort((a, b) => a.date < b.date ? 1 : a.date > b.date ? -1 : 0);
  const pos = F.rows.filter(x => x.amt > 0).length, neg = F.rows.length - pos;
  F.flip = f.kind === 'csv' && f.map.amt >= 0 && (S.acct[F.acc]?.kind === 'Credit card' ? pos > neg : S.acct[F.acc]?.kind !== 'Savings' && !neg && pos > 3); if (F.flip) F.rows.forEach(x => x.amt = -x.amt);
  planBank();
}
function showBank() {
  const f = F.file, R = F.rows, by = k => R.filter(x => x.kind === k), d = s => fmtDate(s, { month: 'short', day: 'numeric' }), cash = x => `<span class="num ${x.amt > 0 ? 'pos' : ''}">${x.amt > 0 ? '+' : '−'}${money(Math.abs(x.amt))}</span>`;
  $('#i-pick').textContent = 'Choose a different file'; $('#i-help').hidden = true;
  const opts = x => { const v = x.cat.startsWith('to:') ? '' : x.cat; let h = catOptions(x.amt < 0 ? 'out' : 'in', v); const o = S.accts.filter(a => a.id !== F.acc && !a.closed); if (o.length) h += `<optgroup label="Transfer">${o.map(a => `<option value="to:${esc(a.id)}" ${x.cat === 'to:' + a.id ? 'selected' : ''}>${x.amt < 0 ? 'To' : 'From'} ${esc(a.name)}</option>`).join('')}</optgroup>`; return h; };
  const says = x => x.kind === 'same' ? `Matches ${x.t.type === 'move' ? 'your transfer' : `“${x.t.payee || 'No payee'}”`} on ${d(x.t.date)}` : x.kind === 'fix' ? `Updates “${x.t.payee}” from ${money(x.t.amt)}` : x.kind === 'bill' ? `Pays your ${x.bill.r.tpl.payee} bill due ${d(x.bill.due)}` : `Other half of a transfer with ${S.acct[x.t.acc]?.name || 'another account'}`;
  const fresh = by('new'), matched = R.filter(x => ['same', 'fix', 'bill', 'half'].includes(x.kind)), done = by('done').length, out = R.filter(x => x.amt < 0).length;
  const fix = f.kind !== 'csv' ? '' : `<details ${f.ok ? '' : 'open'}><summary>${f.ok ? 'Something look wrong?' : 'Choose the columns'}</summary><div class="grid">${f.ok ? '' : '<p class="sm mute">I couldn’t tell which columns hold the date, description and amount. Choose them here.</p>'}<div class="two">${[['date', 'Date'], ['desc', 'Description'], ['amt', 'Amount'], ['out', 'Or money out'], ['in', 'and money in']].map(([k, l]) => `<label class="f">${l}<select data-map="${k}"><option value="-1">None</option>${f.heads.map((h, i) => `<option value="${i}" ${f.map[k] === i ? 'selected' : ''}>${esc((h || `Column ${i + 1}`) + (f.first[i] ? ': ' + f.first[i] : '')).slice(0, 90)}</option>`).join('')}</select></label>`).join('')}<label class="f">Date order<select data-map="dmy"><option value="">Month first</option><option value="1" ${f.dmy ? 'selected' : ''}>Day first</option></select></label></div>${f.map.amt >= 0 && R.length ? '<button type="button" class="soft" data-a="flip">Swap money in and money out</button>' : ''}</div></details>`;
  if (!R.length) { $('#i-body').innerHTML = `<p class="neg">${f.ok === false && f.kind === 'csv' ? 'No transactions could be read yet.' : 'There are no transactions in that file.'}</p>${fix}`; return; }
  const range = `${d(R[R.length - 1].date)} to ${d(R[0].date)}`, blank = fresh.filter(x => x.on && !x.cat).length;
  $('#i-body').innerHTML = `<p><b>${R.length} transactions, ${range}.</b> ${out} out, ${R.length - out} in.${done ? ` ${done} imported before, so ${done === 1 ? 'it’s' : 'they’re'} left out.` : ''}${f.skipped ? ` ${f.skipped} ${f.skipped === 1 ? 'line' : 'lines'} couldn’t be read.` : ''}${f.pending ? ` ${f.pending} still pending, left out until they clear.` : ''}${f.unsure ? ` Check the dates, because this file doesn’t show whether the month or day comes first.` : ''}</p>${fix}
  ${matched.length ? `<section><h3>Already in your app or a bill (${matched.length})</h3>${matched.map(x => `<div class="irow"><div><div class="row"><span class="t">${esc(tidy(x.desc))}</span>${cash(x)}</div><div class="s">${d(x.date)} · ${esc(says(x))}</div><select data-as="${R.indexOf(x)}" aria-label="What to do with this one"><option value="">Yes, that’s right</option><option value="new" ${x.as === 'new' ? 'selected' : ''}>No, add it as new</option><option value="skip" ${x.as === 'skip' ? 'selected' : ''}>Leave it out</option></select></div></div>`).join('')}</section>` : ''}
  ${fresh.length ? `<section><h3>New (${fresh.length})</h3>${blank ? `<p class="sm mute">${blank} ${blank === 1 ? 'has' : 'have'} no category yet. Set them here or later.</p>` : ''}${fresh.map(x => { const i = R.indexOf(x); return `<div class="irow"><input type="checkbox" data-on="${i}" aria-label="Include ${esc(x.payee)}" ${x.on ? 'checked' : ''}><div><div class="row"><span class="t">${esc(x.payee)}</span>${cash(x)}</div><div class="s">${d(x.date)}${x.gone ? ' · You deleted this before' : ''}</div><select data-cat="${i}" aria-label="Category for ${esc(x.payee)}">${opts(x)}</select></div></div>`; }).join('')}</section>` : ''}
  <section class="grid"><p id="i-total"></p><label class="f">${S.acct[F.acc].kind === 'Credit card' ? 'What your bank says you owe now' : 'What your bank says the balance is now'}<input id="i-bal" name="bal" inputmode="decimal" placeholder="Optional" autocomplete="off"></label><label class="c"><input type="checkbox" name="neg" ${S.acct[F.acc].kind === 'Credit card' ? 'checked' : ''}>This is money I owe</label></section>`;
  bankTotal();
}
function bankTotal() { const { total } = bankPatch(); $('#i-total').innerHTML = `${esc(S.acct[F.acc].name)} goes from ${money(balance(S.acct[F.acc]))} to <b class="num">${money(total)}</b>. If your bank shows something else, enter it below and the app will match it.`; }
async function bankChange(el) {
  const err = sheet.querySelector('.err'), again = opt => { try { loadBank(opt); err.textContent = ''; showBank(); } catch (e) { F.rows = null; $('#i-body').innerHTML = ''; err.textContent = typeof e === 'string' ? e : 'That file couldn’t be read. Try a CSV, QFX or OFX download.'; if (typeof e !== 'string') console.error(e); } };
  if (el.id === 'i-file' && el.files[0]) { const file = el.files[0]; if (file.size > 5e6) { err.textContent = 'That file is too big to be a month of transactions.'; return; } F.buf = await file.arrayBuffer(); el.value = ''; again(); }
  else if (el.id === 'i-acc') { F.acc = el.value; if (F.rows) again(F.opt); }
  else if (el.dataset.map) { const map = { ...F.file.map }, k = el.dataset.map; let dmy = F.file.dmy; if (k === 'dmy') dmy = !!el.value; else { map[k] = Number(el.value); if (k === 'amt' && map.amt >= 0) map.out = map.in = -1; if ((k === 'out' || k === 'in') && map[k] >= 0) map.amt = -1; } again({ map, dmy }); const box = sheet.querySelector('details'); if (box) box.open = true; }
  else if (el.dataset.on) { F.rows[el.dataset.on].on = el.checked; bankTotal(); }
  else if (el.dataset.as) { F.rows[el.dataset.as].as = el.value; bankTotal(); }
  else if (el.dataset.cat) {
    const x = F.rows[el.dataset.cat], was = x.cat; x.cat = el.value;
    F.rows.forEach((y, i) => { if (y !== x && y.kind === 'new' && y.payee === x.payee && y.cat === was && y.amt * x.amt > 0) { y.cat = x.cat; const s = sheet.querySelector(`[data-cat="${i}"]`); if (s) s.value = x.cat; } });
    bankTotal();
  }
}
async function importBank(v) {
  if (!F.rows?.length) throw 'Choose a file first.';
  const { patch, n } = bankPatch(v); if (!Object.keys(patch).length) throw 'There’s nothing new to add.';
  const { setup, ...months } = patch, before = raw; await write({ ...months, ...(setup ? { setup } : {}) });   // setup goes last, so a retry after a failure repeats safely
  F.before = before; const some = (k, one, many) => n[k] ? `<li>${n[k]} ${n[k] === 1 ? one : many}</li>` : '';
  const last = F.rows[0].date.slice(0, 7); month = last; render();
  sheet.innerHTML = `<form class="out"><h2 id="sheet-title">Import finished</h2><ul class="sum">${some('new', 'transaction added', 'transactions added')}${some('same', 'matched one you’d logged', 'matched ones you’d logged')}${some('bill', 'bill marked paid', 'bills marked paid')}${some('fix', 'amount updated to the bank’s', 'amounts updated to the bank’s')}${some('half', 'transfer joined up', 'transfers joined up')}</ul><p class="mute sm">You can undo the whole import until you close this.</p><p class="err" role="alert"></p><div class="foot"><button type="button" class="danger" data-a="undobank" data-sure="Tap to confirm">Undo import</button><button class="primary">Done</button></div></form>`; sheet.scrollTop = 0;
}

/* ---------- actions ---------- */
const ACT = {
  go(v) { view = v; catFilter = ''; shown = 150; render(); scrollTo(0, 0); },
  month(n) { month = shiftMonth(month, Number(n)); shown = 150; render(); }, setmonth(m) { month = m; render(); },
  group(g) { openGroup = g; render(); }, more() { shown += 300; $('#list').innerHTML = txList(); }, clearcat() { catFilter = ''; render(); },
  tx(id) { const t = S.tx.find(x => x.id === id); open('tx', t?.id, { opened: today() }); }, move() { open('tx', '', { type: 'move', opened: today() }); }, pay(id) { open('tx', '', { debt: id, opened: today() }); },
  cat(id) { open('cat', id); }, newcat(group) { open('cat', '', { group }); }, groupedit(g) { open('groupedit', g); }, acct(id) { open('acct', id); }, debtedit(id) { open('debtedit', id); }, debt(id) { debtId = id; view = 'debt'; render(); scrollTo(0, 0); },
  close() { sheet.close(); }, seecat(id) { sheet.close(); view = 'tx'; catFilter = id; query = ''; render(); scrollTo(0, 0); },
  split() { const el = $('#splits'), first = !el.children.length; if (first) el.insertAdjacentHTML('beforeend', splitRow({ cat: S.cat[$('#t-cat').value] ? $('#t-cat').value : '' })); el.insertAdjacentHTML('beforeend', splitRow()); syncTx(); },
  unsplit(_, b) { b.closest('.split').remove(); const r = sheet.querySelectorAll('.split'); if (r.length === 1) { $('#t-cat').value = r[0].querySelector('select').value; r[0].remove(); } syncTx(); },
  payee(_, b) { $('#t-payee').value = b.dataset.v; fillFromPayee(b.dataset.v); syncTx(); },
  deltx() {
    const t = F.old, r = S.recs.find(x => x.id === t.rec), back = r && isBill(r) && !isAuto(r) && t.due && r.k > 0 && dueOn(r, r.k - 1) === t.due;   // the bill is due again
    remove({ [monthDoc(t.date)]: { tx: { [t.id]: null } }, ...(back ? { setup: { recs: { [r.id]: { k: r.k - 1 } } } } : {}) }, back ? 'Deleted. The bill is due again.' : r ? 'Deleted. Future repeats continue.' : 'Transaction deleted');
  },
  bill(id) { open('bill', id); syncBill(); }, billfilter(v) { billFilter = v; render(); }, paybill(id) { open('paybill', id); },
  skip(id) { const r = S.recs.find(x => x.id === id); remove({ setup: { recs: { [id]: { k: r.k + 1 } } } }, `Skipped. Next due ${fmtDate(dueOn(r, r.k + 1), { month: 'short', day: 'numeric' })}.`); },
  stopbill() { remove({ setup: { recs: { [F.arg]: null } } }, 'Bill removed. Its past payments stay in Transactions.'); },
  uselogged(id) { const t = S.tx.find(x => x.id === id), r = F.rec; remove({ [monthDoc(t.date)]: { tx: { [id]: { rec: r.id, due: F.due } } }, setup: { recs: { [r.id]: { k: r.k + 1 } } } }, 'Marked paid'); },
  async cal(id) { const list = bills().filter(b => !id || b.r.id === id); if (list.length && await saveFile(id ? 'bill.ics' : 'bills.ics', calendar(list))) toast('If you saved it to Files, open it there to add the dates.'); },
  bank() { open('bank'); }, pickbank() { if (F.acc) $('#i-file').click(); else sheet.querySelector('.err').textContent = 'Add an account first, on the Accounts page.'; }, flip() { F.flip = !F.flip; F.rows.forEach(x => x.amt = -x.amt); planBank(); showBank(); },
  async undobank() { const b = F.before; try { await replaceAll(b); sheet.close(); toast('Import undone'); } catch (e) { sheet.querySelector('.err').textContent = 'The undo didn’t finish. Tap it again.'; } },
  stop(id) { remove({ setup: { recs: { [id]: null } } }, 'It won’t repeat any more'); },
  delcat() { remove({ setup: { cats: { [F.arg]: null } } }, 'Category deleted. Its transactions are now uncategorized.'); },
  delacct() { const n = S.tx.filter(t => t.acc === F.arg || t.to === F.arg).length + S.recs.filter(r => r.tpl.acc === F.arg || r.tpl.to === F.arg).length; if (n) sheet.querySelector('.err').textContent = 'This account still has transactions, so mark it closed instead.'; else remove({ setup: { accts: { [F.arg]: null } } }, 'Account deleted'); },
  deldebt() { remove({ setup: { debts: { [F.arg]: null } } }, 'Debt deleted. Its payments stay in Transactions.'); },
  sample() { mode = 'sample'; raw = sampleData(); derive(); view = 'insights'; render(); scrollTo(0, 0); repeat(); },
  leave() { sheet.open && sheet.close(); view = 'budget'; raw = {}; mode = 'wait'; if (!db) mode = 'browser'; else if (liveReady || live.setup) { adopt(); return; } else mode = 'slow'; render(); },
  async backup() { if (await saveFile(`spending-backup-${today()}.json`, JSON.stringify({ app: 'my-spending', version: 1, saved: today(), ledger: raw }))) { try { await write({ setup: { prefs: { backup: today() } } }); toast('Backup saved'); } catch (e) { toast('Backup saved'); } } },
  async csv() { if (await saveFile(`spending-${today()}.csv`, csv())) toast('CSV saved'); },
  restore() { $('#file').click(); },
  async erase() { try { const before = await replaceAll({}); mode = 'new'; render(); scrollTo(0, 0); toast('All records erased', async () => { await replaceAll(before); mode = 'live'; render(); }); } catch (e) { toast(why(e)); } }
};
document.addEventListener('click', e => {
  if (e.target === sheet) return sheet.close();
  const b = e.target.closest('[data-a]'); if (!b) return;
  if (b.dataset.sure && !b.dataset.armed) { const was = b.textContent; b.dataset.armed = 1; b.textContent = b.dataset.sure; setTimeout(() => { if (b.isConnected) { delete b.dataset.armed; b.textContent = was; } }, 4000); return; }
  const a = b.dataset.a, i = a.indexOf(':'); ACT[i < 0 ? a : a.slice(0, i)](i < 0 ? '' : a.slice(i + 1), b);
});
document.addEventListener('keydown', e => { if ((e.key === 'Enter' || e.key === ' ') && e.target.matches?.('g[data-a]')) { e.preventDefault(); ACT.group(e.target.dataset.a.slice(6)); } });
document.addEventListener('input', e => {
  if (e.target.id === 'q') { query = e.target.value; shown = 150; $('#list').innerHTML = txList(); }
  if (sheet.open && F.name === 'bill' && e.target.id === 'b-cat') F.touched = true;
  if (sheet.open && F.name === 'bill' && e.target.id === 'name' && !F.touched) { const h = HINTS.find(([id, re]) => S.cat[id]?.kind === 'out' && re.test(e.target.value)); $('#b-cat').value = h ? h[0] : $('#b-sub').checked && S.cat.subs ? 'subs' : ''; }
  if (sheet.open && F.name === 'tx') { if (e.target.id === 't-cat') F.touched = true; if (e.target.id === 't-date' || e.target.id === 't-date2') { F.dated = true; $('#t-date').value = $('#t-date2').value = e.target.value; } if (e.target.id === 't-payee') fillFromPayee(e.target.value); syncTx(); }
});
document.addEventListener('change', async e => {
  const el = e.target;
  if (el.id === 'fa') { acctFilter = el.value; $('#list').innerHTML = txList(); }
  if (sheet.open && F.name === 'bill') syncBill(el.id);
  if (sheet.open && F.name === 'bank') bankChange(el);
  if (el.id === 'c-kind') $('#c-spend').hidden = el.value === 'in';
  if (el.id === 'cur') try { await write({ setup: { prefs: { cur: el.value } } }); toast('Currency changed'); } catch (x) { toast(why(x)); render(); }
  if (el.id === 'file' && el.files[0]) {
    let next; try { next = readBackup(await el.files[0].text()); } catch { el.value = ''; return toast('That file isn’t a backup from this app. Nothing was changed.'); }
    try { const before = await replaceAll(next); toast('Backup restored', () => replaceAll(before)); } catch (x) { toast('The restore didn’t finish. Restore the same file again.'); }
  }
});
document.addEventListener('submit', async e => {
  e.preventDefault(); const f = e.target, err = f.querySelector('.err'), btn = f.querySelector('.primary'), v = Object.fromEntries(new FormData(f)), label = btn.textContent;
  if (btn.disabled) return; err.textContent = '';
  try {
    if (f.matches('.start')) {
      const bal = v.bal ? parseAmount(v.bal) : 0; if (bal === null) throw 'Enter the balance as a number.';
      btn.disabled = true; btn.textContent = 'Saving…';
      navigator.storage?.persist?.().catch(() => {}); mode = 'live'; try { await write({ setup: starter(v.name.trim() || 'Checking', bal, v.cur) }); } catch (x) { mode = 'new'; throw x; }
      view = 'budget'; render(); toast('You’re set up. Tap a category to set its budget.'); return;
    }
    if (F.name === 'bank') { if (F.before) return sheet.close(); btn.disabled = true; btn.textContent = 'Importing…'; await importBank(v); return; }
    if (v.name !== undefined && !v.name.trim()) throw 'Enter a name.';
    const patch = SAVE[F.name](v, f), edit = !!F.arg, name = F.name; btn.disabled = true; btn.textContent = 'Saving…';
    const undo = await write(patch); sheet.close(); toast(name === 'tx' ? (edit ? 'Changes saved' : 'Added') : name === 'paybill' ? 'Marked paid' : 'Saved', () => write(undo));
  } catch (x) { err.textContent = typeof x === 'string' ? x : x?.code ? why(x) : 'Something went wrong, so this was not saved.'; if (typeof x !== 'string' && !x?.code) console.error(x); btn.disabled = false; btn.textContent = label; err.scrollIntoView({ block: 'nearest' }); }
});
let rw = innerWidth; addEventListener('resize', () => { if (innerWidth !== rw) { rw = innerWidth; if (mode === 'live' || mode === 'sample') render(); } });
document.addEventListener('visibilitychange', () => { if (!document.hidden && S && ((mode === 'live' && ready) || mode === 'sample')) { render(); repeat(); } });

/* ---------- starting data ---------- */
function starter(name, open, cur) {
  const cats = {}, add = (group, kind, list) => list.forEach(([id, n, budget = 0]) => cats[id] = { name: n, kind, group, budget, debt: id === 'debtpay', o: Object.keys(cats).length });
  add('Bills', 'out', [['rent', 'Rent or mortgage'], ['utilities', 'Utilities'], ['phone', 'Phone and internet'], ['insurance', 'Insurance'], ['debtpay', 'Debt payments']]);
  add('Everyday', 'out', [['groceries', 'Groceries'], ['dining', 'Dining out'], ['transport', 'Transport'], ['health', 'Health'], ['household', 'Household'], ['subs', 'Subscriptions'], ['fun', 'Fun']]);
  add('', 'in', [['pay', 'Paycheck'], ['otherin', 'Other income']]);
  return { cats, accts: { main: { name, kind: 'Checking', open, closed: false, o: 0 } }, debts: {}, recs: {}, prefs: { cur } };
}
function sampleData() {
  const s = starter('Checking', 214000, 'USD'), out = { setup: s }, now = today(), M = now.slice(0, 7);
  s.accts.save = { name: 'Savings', kind: 'Savings', open: 380000, closed: false, o: 1 };
  Object.entries({ rent: 145000, utilities: 16000, phone: 9500, insurance: 12000, debtpay: 45000, groceries: 60000, dining: 18000, transport: 20000, health: 6000, household: 10000, subs: 4500, fun: 12000 }).forEach(([k, b]) => s.cats[k].budget = b);
  s.debts.visa = { name: 'Visa', kind: 'Credit card', rate: 19.99, start: 620000, owed0: 540000, pay: 30000, o: 0 };
  s.debts.car = { name: 'Car', kind: 'Vehicle loan', rate: 6.5, start: 1250000, owed0: 740000, pay: 15000, o: 1 };
  let n = 0; const put = (date, type, payee, cat, amt, x = {}) => { if (date > now) return; ((out['m-' + date.slice(0, 7)] ??= { tx: {} }).tx)['s' + n++] = { type, amt, payee, cat, splits: [], acc: 'main', to: '', note: '', debt: null, date, cleared: date < now, rec: null, at: n, ...x }; };
  for (let i = -5; i <= 0; i++) {
    const m = shiftMonth(M, i), d = x => `${m}-${pad(x)}`, w = (a, k) => a + ((i + 7) * 137 * k) % 1900;
    put(d(1), 'in', 'Northside Clinic', 'pay', 215000); put(d(15), 'in', 'Northside Clinic', 'pay', 215000); put(d(1), 'out', 'Maple Court Apartments', 'rent', 145000);
    put(d(2), 'out', 'Fresh Fields Market', 'groceries', w(9800, 1)); put(d(3), 'out', 'City Power', 'utilities', w(8900, 2)); put(d(4), 'out', 'Visa', 'debtpay', 30000, { debt: 'visa' }); put(d(5), 'out', 'Auto loan', 'debtpay', 15000, { debt: 'car' });
    put(d(6), 'out', 'Corner Noodle House', 'dining', w(2900, 3)); put(d(8), 'out', 'Fuel Stop', 'transport', w(4200, 4)); put(d(9), 'out', 'Fresh Fields Market', 'groceries', w(11200, 5)); put(d(10), 'out', 'Fibre Home', 'phone', 8900);
    put(d(12), 'out', 'Streaming bundle', 'subs', 2199); put(d(14), 'out', 'Everyday Superstore', 'groceries', 14250, { splits: [{ cat: 'groceries', amt: 9100 }, { cat: 'household', amt: 5150 }] }); put(d(16), 'move', '', '', 25000, { to: 'save' });
    put(d(18), 'out', 'Taqueria Sol', 'dining', w(3300, 6)); put(d(20), 'out', 'Fresh Fields Market', 'groceries', w(10400, 7)); put(d(21), 'out', 'Fuel Stop', 'transport', w(3900, 8)); put(d(23), 'out', 'Harbour Cinema', 'fun', w(2800, 9)); put(d(26), 'out', 'Insurance Direct', 'insurance', 11800);
  }
  const from = n => { const d = new Date(); d.setDate(d.getDate() + n); return iso(d); }, rec = (id, payee, cat, amt, anchor, freq, bill) => s.recs[id] = { freq, anchor, k: 0, bill, tpl: { type: 'out', amt, payee, cat, splits: [], acc: 'main', to: '', note: '', debt: null } };
  rec('b1', 'City Power', 'utilities', 9200, from(-1), 'month', { sub: false, auto: false, trial: null }); rec('b2', 'Fibre Home', 'phone', 8900, from(4), 'month', { sub: false, auto: false, trial: null });
  rec('b3', 'Streaming bundle', 'subs', 2199, from(9), 'month', { sub: true, auto: true, trial: null }); rec('b4', 'Recipe app', 'subs', 5999, from(2), 'year', { sub: true, auto: true, trial: from(2) }); rec('b5', 'Maple Court Apartments', 'rent', 145000, from(16), 'month', { sub: false, auto: false, trial: null });
  put(now, 'out', 'Morning Bean Café', 'dining', 675); const y = new Date(); y.setDate(y.getDate() - 2); put(iso(y), 'out', 'Visa', 'debtpay', 12000, { debt: 'visa', note: 'Extra payment' });
  return out;
}

/* ---------- start ---------- */
connect();
if ('serviceWorker' in navigator && isSecureContext) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
  navigator.serviceWorker.ready.then(() => { offline = true; if (view === 'settings' && (mode === 'live' || mode === 'sample')) render(); });
}
