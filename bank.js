'use strict';
/* Reads a transaction file downloaded from a bank (CSV, OFX or QFX). It only turns text into rows; nothing is stored or sent. */
const bankFile = (() => {
  const MON = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'], p2 = n => String(n).padStart(2, '0');
  const ymd = (y, m, d) => { y = Number(y); m = Number(m); d = Number(d); if (y < 100) y += 2000; const t = new Date(y, m - 1, d); return y > 1970 && y < 2100 && t.getMonth() === m - 1 && t.getDate() === d ? `${y}-${p2(m)}-${p2(d)}` : null; };
  function date(s, dmy) {
    s = String(s ?? '').trim(); let m;
    if ((m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?!\d)/)) || (m = s.match(/^(\d{4})(\d{2})(\d{2})(?!\d)/))) return ymd(m[1], m[2], m[3]);
    if (m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4}|\d{2})(?!\d)/)) return dmy ? ymd(m[3], m[2], m[1]) : ymd(m[3], m[1], m[2]);
    if (m = s.match(/^(?:[a-z]{3,9},? )?([a-z]{3})[a-z]*\.? (\d{1,2}),? (\d{4})/i)) return ymd(m[3], MON.indexOf(m[1].toLowerCase()) + 1, m[2]);
    if (m = s.match(/^(\d{1,2})[- ]([a-z]{3})[a-z]*\.?[-, ]+(\d{4}|\d{2})(?!\d)/i)) return ymd(m[3], MON.indexOf(m[2].toLowerCase()) + 1, m[1]);
    return null;
  }
  /* '1,234.56', '(12.00)', '12.00-', '$5', '12.00 DR', '1.234,56' -> whole cents, or null */
  function cents(s) {
    s = String(s ?? '').trim().replace(/[\u2212\u2013]/g, '-'); if (!/\d/.test(s)) return null;
    if (/[a-z]/i.test(s.replace(/\b(cr|dr|usd|cad|aud|nzd|gbp|eur|inr|zar|mxn|sgd|chf)\b/gi, '').replace(/(C|A|US|NZ|S|MX)\$/g, ''))) return null;
    const neg = /^\(.*\)$/.test(s) || /-/.test(s) || /\bdr\b/i.test(s);
    s = s.replace(/[^\d.,]/g, '');
    const m = s.match(/[.,](\d{1,2}|\d{4,})$/) || (/^\d*\.\d{3}$/.test(s) && !/^[1-9]\d{0,2}\./.test(s) ? s.match(/\.(\d{3})$/) : null);
    const whole = (m ? s.slice(0, m.index) : s).replace(/\D/g, ''), n = Math.round((Number(whole || 0) + (m ? Number('0.' + m[1]) : 0)) * 100);
    return Number.isSafeInteger(n) ? (neg && n ? -n : n) : null;
  }
  function table(text) {
    const first = text.split(/\r?\n/).slice(0, 30).join('\n').replace(/"[^"]*"/g, ''), sep = [',', ';', '\t'].map(c => [c, first.split(c).length]).sort((a, b) => b[1] - a[1])[0][0];
    const rows = []; let row = [], cell = '', q = false;
    const end = () => { row.push(cell.trim()); cell = ''; }, line = () => { end(); if (row.some(c => c)) rows.push(row); row = []; };
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (q) { if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; }
      else if (c === '"' && !cell.trim()) { q = true; cell = ''; } else if (c === sep) end(); else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; line(); } else cell += c;
    }
    line(); return rows;
  }
  const none = -1;
  function columns(head) {
    const h = head.map(c => c.toLowerCase().replace(/[^a-z$/ ]/g, ' ').replace(/\s+/g, ' ').trim());
    const pick = (...tests) => { for (const t of tests) { const i = h.findIndex(c => t.test(c)); if (i >= 0) return i; } return none; };
    const kind = h.findIndex(c => /debit.*credit|credit.*debit|dr ?\/ ?cr/.test(c)), side = re => h.findIndex((c, i) => i !== kind && re.test(c) && !/card|date|type|balance|limit/.test(c));
    const m = { date: pick(/^trans(action)?\.? ?date/, /^date$/, /^date/, /post.*date/, /date/), desc: pick(/^(transaction )?description/, /^(payee|merchant)/, /^name$/, /description/, /details?|narrative|particulars/, /^transaction$/, /^memo/, /reference/),
      amt: h.findIndex(c => /amount|^(cad|usd|aud|gbp|eur) ?\$?$/.test(c) && !/balance|foreign|original|debit|credit/.test(c)), out: side(/debit|withdraw|money out|paid out|^charges?$/), in: side(/credit|deposit|money in|paid in/),
      type: kind >= 0 ? kind : pick(/^(transaction )?type$/, /indicator/), status: pick(/^status$/), bal: pick(/balance/) };
    if (m.out >= 0 && m.in >= 0) m.amt = none; else if (m.amt >= 0) m.out = m.in = none;
    return m;
  }
  const usable = m => m.date >= 0 && m.desc >= 0 && (m.amt >= 0 || (m.out >= 0 && m.in >= 0));
  /* No heading line: work out the columns from what is in them. */
  function infer(rows) {
    const some = rows.slice(0, 60), n = Math.max(...some.map(r => r.length)), col = i => some.map(r => r[i] || ''), share = (i, f) => col(i).filter(f).length / some.length;
    const idx = [...Array(n).keys()], dates = idx.filter(i => share(i, c => date(c) || date(c, true)) > .8), nums = idx.filter(i => !dates.includes(i) && share(i, c => c && cents(c) !== null && /[.,]\d{2}\D*$/.test(c)) > 0 && share(i, c => c && cents(c) === null) === 0);
    const words = idx.filter(i => !dates.includes(i) && !nums.includes(i)).sort((a, b) => col(b).join('').length - col(a).join('').length);
    const m = { date: dates[0] ?? none, desc: words[0] ?? none, amt: none, out: none, in: none, type: none, status: none, bal: none };
    if (nums.length > 1 && some.every(r => !!r[nums[0]] !== !!r[nums[1]])) { m.out = nums[0]; m.in = nums[1]; } else m.amt = nums[0] ?? none;
    return m;
  }
  function readCsv(text, opt) {
    const all = table(text); if (!all.length) throw 'That file is empty.';
    let at = all.slice(0, 40).findIndex(r => r.length > 1 && usable(columns(r)) && !r.some(c => date(c)));
    const odd = at < 0 && all.length > 1 && !all[0].some(c => date(c) || date(c, true)) && all[1].some(c => date(c) || date(c, true));   // a heading line in other words
    const guess = at >= 0 ? columns(all[at]) : infer(odd ? all.slice(1) : all), map = opt.map || guess; let body = all.slice(odd ? 1 : at + 1);
    const heads = at >= 0 || odd ? all[Math.max(at, 0)] : all.reduce((a, r) => r.length > a.length ? r : a, []).map((_, i) => `Column ${i + 1}`);
    const nums = body.map(r => String(r[map.date] ?? '').match(/^(\d{1,2})[-/.](\d{1,2})[-/.]\d/)).filter(Boolean);
    const big = nums.some(m => m[1] > 12), us = nums.some(m => m[2] > 12), unsure = nums.length > 0 && big === us, dmy = opt.dmy ?? (unsure ? !opt.us : big);
    const rows = []; let skipped = 0, pending = 0;
    if (usable(map)) for (const r of body) {
      const d = date(r[map.date], dmy); let amt;
      if (map.amt >= 0) amt = cents(r[map.amt]); else { const o = cents(r[map.out]), i = cents(r[map.in]); amt = o === null && i === null ? null : Math.abs(i || 0) - Math.abs(o || 0); }
      if (map.status >= 0 && /pending/i.test(r[map.status])) { pending++; continue; }
      if (!d || !amt) { skipped++; continue; }
      rows.push({ date: d, amt, desc: String(r[map.desc] || '').replace(/\s+/g, ' ').slice(0, 160), side: map.type >= 0 ? r[map.type] : '' });
    }
    if (map.amt >= 0 && rows.length && rows.every(r => r.amt > 0)) {
      const o = /debit|\bdr\b|withdraw|purchase|sale|payment|fee|^d$/i, i = /credit|\bcr\b|deposit|refund|return|^c$/i;
      if (rows.every(r => o.test(r.side) !== i.test(r.side))) rows.forEach(r => { if (o.test(r.side)) r.amt = -r.amt; });
    }
    return { kind: 'csv', rows, skipped, pending, heads, map, dmy, unsure, first: body[0] || [], ok: usable(map) && rows.length > 0 };
  }
  function readOfx(text) {
    const un = s => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ').replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&');
    const tag = (b, t) => { const m = b.match(new RegExp(`<${t}>([^<\\r\\n]*)`, 'i')); return m ? un(m[1]).trim() : ''; };
    const rows = []; let skipped = 0;
    for (const b of text.split(/<STMTTRN>/i).slice(1)) {
      const t = b.split(/<\/STMTTRN>|<\/BANKTRANLIST>/i)[0], d = date(tag(t, 'DTPOSTED').slice(0, 8)), amt = cents(tag(t, 'TRNAMT')), name = tag(t, 'NAME') || tag(t, 'PAYEE'), memo = tag(t, 'MEMO');
      if (!d || !amt) { skipped++; continue; }
      rows.push({ date: d, amt, desc: (name && memo && !memo.toLowerCase().startsWith(name.toLowerCase()) ? `${name} ${memo}` : memo.length > name.length ? memo : name).replace(/\s+/g, ' ').slice(0, 160), fit: tag(t, 'FITID') });
    }
    return { kind: 'ofx', rows, skipped, pending: 0, ok: rows.length > 0 };
  }
  function read(buf, opt = {}) {
    const bytes = new Uint8Array(buf); let text;
    const sig = String.fromCharCode(...bytes.slice(0, 4));
    if (sig === '%PDF') throw 'That’s a PDF statement. Download the transactions as CSV, QFX or OFX instead.';
    if (sig.startsWith('PK') || sig === '\xd0\xcf\x11\xe0') throw 'That’s an Excel file. Download the transactions as CSV, QFX or OFX instead.';
    if (bytes[0] === 0xff && bytes[1] === 0xfe) text = new TextDecoder('utf-16le').decode(bytes);
    else try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { text = new TextDecoder('windows-1252').decode(bytes); }
    text = text.replace(/^\ufeff/, '');
    if (/<OFX>|<STMTTRN>/i.test(text)) return readOfx(text);
    if (/^\s*[{<]/.test(text) || text.includes('\0')) throw 'That isn’t a bank transaction file. Look for a CSV, QFX or OFX download.';
    return readCsv(text, opt);
  }
  return { read, date, cents };
})();
if (typeof module === 'object') module.exports = bankFile;
