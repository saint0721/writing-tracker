'use strict';
// Writing Tracker core: pure analysis shared by the Obsidian panel (main.js is core.js + plugin.part.js) and the CLI (wt.js).
const DEFAULT_SKIP = /^(반영한 원천|출처|참고문헌|references|bibliography)/i;
// Working sections that leave before submission (review memos): not part of the document, so nothing in them is
// tracked — no sentences, paragraphs, links, claims or citations (2026-12-01). `track_skip` adds sections by name.
const MEMO_SKIP = /검토\s*메모|작업\s*메모|제출본에서\s*삭제/;
const skipName = (name, extra) => { const n = String(name).trim(), bare = n.replace(/^[\d.)\s]+/, ''); return MEMO_SKIP.test(n) || (extra || []).some((x) => n.startsWith(x) || bare.startsWith(x)); };
// track_skip read straight from a note's frontmatter text (inline [a, b] or a block list), for callers that have only the text
function fmSkip(lines) {
  if (lines[0] !== '---') return [];
  const out = [];
  for (let j = 1; j < lines.length && lines[j] !== '---'; j++) {
    const m = /^track_skip:\s*(.*)$/.exec(lines[j]); if (!m) continue;
    const unq = (x) => x.trim().replace(/^["']|["']$/g, '');
    if (m[1].trim().startsWith('[')) out.push(...m[1].trim().replace(/^\[|\]$/g, '').split(',').map(unq).filter(Boolean));
    else for (let k = j + 1; k < lines.length && /^\s*-\s+/.test(lines[k]); k++) out.push(unq(lines[k].replace(/^\s*-\s+/, '')));
  }
  return out;
}
const WIKILINK = /\[\[([^\]|#^]+)(?:[#^][^\]|]*)?(?:\|[^\]]*)?\]\]/g;
const DEFAULT_CLAIMS = ['처음으로', '최초', '유일', '찾지 못함', '찾지 못했', '능가', '압도'];
const EVIDENCE = /\[\d+(?:\s*[,–-]\s*\d+)*\]|\[\[|\\cite|@tab:|@fig:|%%근거%%/;
const UNIT = '(명|억\\s*원|억|만|조|%|개|대|시간|쪽|편|배)';

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Whole-token match at ASCII edges: "Q1" is not "Q12", "문제 1" is not "문제 10".
const tokenRe = (n) => new RegExp((/^[A-Za-z0-9]/.test(n) ? '(?<![A-Za-z0-9])' : '') + esc(n) + (/[A-Za-z0-9]$/.test(n) ? '(?![A-Za-z0-9])' : ''));
// Ranges name every member: "Q1~Q3" -> Q1 Q2 Q3, "A01~A05" keeps the zero padding, "문제 2·3" -> 문제 2 문제 3.
function expandRanges(t) {
  t = t.replace(/(문제\s?|[A-Z]{1,2})(\d+)\s*[~∼–]\s*(?:문제\s?|[A-Z]{1,2})?(\d+)/g, (m, p, a, b) => {
    const x = Number(a), y = Number(b);
    if (!(y > x) || y - x > 12) return m;
    return Array.from({ length: y - x + 1 }, (_, k) => p + String(x + k).padStart(a.length, '0')).join(' ');
  });
  return t.replace(/(문제\s?|[A-Z]{1,2})(\d+)((?:\s*·\s*\d+)+)/g, (m, p, a, rest) => [p + a, ...rest.split('·').map((x) => x.trim()).filter(Boolean).map((x) => p + x)].join(' '));
}
const clean = (t) => t.replace(/%%[^%]*%%/g, '').trim();

// "ID | alias | 금지: a, b"
function parseTargets(fm) {
  if (!Array.isArray(fm.track)) return null;
  return fm.track.map((entry) => {
    const parts = String(entry).split('|').map((x) => x.trim()).filter(Boolean);
    const banned = [];
    const names = [];
    for (const p of parts) {
      const m = /^금지\s*[:：]\s*(.+)$/.exec(p);
      if (m) banned.push(...m[1].split(',').map((x) => x.trim()).filter(Boolean));
      else names.push(p);
    }
    return { id: names[0], names, res: names.map(tokenRe), banned };
  });
}

// resolveLink(linktext) -> vault path or null (link mode only)
function analyze(text, fm, resolveLink) {
  fm = fm || {};
  const targets = parseTargets(fm);
  const mode = targets ? 'track' : 'links';
  const skipExtra = Array.isArray(fm.track_skip) ? fm.track_skip.map(String) : [];
  const lines = text.split('\n');
  const sections = [];
  let cur = { name: '(top)', skip: false }; sections.push(cur);
  let inFront = lines[0] === '---', inFence = false, subSkip = 0;
  const units = [];
  lines.forEach((line, i) => {
    if (inFront) { if (i > 0 && line === '---') inFront = false; return; }
    if (/^\s*(```|~~~)/.test(line)) { inFence = !inFence; return; }
    if (inFence) return;
    const h = /^##\s+(.*)$/.exec(line);
    if (h) {
      const name = h[1].trim();
      cur = { name, skip: DEFAULT_SKIP.test(name.replace(/^[\d.)\s]+/, '')) || skipName(name, skipExtra) };
      sections.push(cur); subSkip = 0;
      return;
    }
    // a memo under a deeper heading (### 검토 메모) is skipped to the next heading of its level or above
    const hd = /^(#{3,6})\s+(.*)$/.exec(line);
    if (hd) subSkip = skipName(hd[2], skipExtra) ? hd[1].length : (subSkip && hd[1].length > subSkip ? subSkip : 0);
    if (!line.trim() || cur.skip || subSkip) return;
    units.push({ line: i, text: line, section: sections.length - 1, x: expandRanges(clean(line)) });
  });

  const hits = new Map(), defs = new Map();
  const add = (id, u) => { if (!hits.has(id)) hits.set(id, []); hits.get(id).push(u); };
  if (mode === 'track') {
    for (const u of units) for (const t of targets) {
      if (u.text.includes('%%#' + t.id + '%%')) defs.set(t.id, u.line);
      if (u.text.includes('%%@' + t.id + '%%') || t.res.some((re) => re.test(u.x))) add(t.id, u);
    }
    for (const t of targets) if (!defs.has(t.id) && hits.has(t.id)) defs.set(t.id, findDefinition(t, hits.get(t.id)));
  } else {
    for (const u of units) {
      WIKILINK.lastIndex = 0; let m; const seen = new Set();
      while ((m = WIKILINK.exec(u.text))) {
        const dest = resolveLink ? resolveLink(m[1].trim()) : null;
        if (dest && !seen.has(dest)) { seen.add(dest); add(dest, u); }
      }
    }
  }
  const ids = mode === 'track' ? targets.map((t) => t.id) : [...hits.keys()];
  const live = sections.map((s, i) => ({ ...s, index: i })).filter((s) => !s.skip && units.some((u) => u.section === s.index));
  const rows = ids.map((id) => {
    const list = hits.get(id) || [];
    const per = live.map((s) => list.filter((u) => u.section === s.index).length);
    let status = '';
    if (!list.length) status = 'not found';
    else if (mode === 'track' && per.filter((n) => n > 0).length === 1 && live.length > 1) status = 'not paid off';
    else if (mode === 'track' && defs.has(id) && list.some((u) => u.line < defs.get(id) && !introducedOnly(u, targets.find((t) => t.id === id)))) status = 'used early';
    return { id, list, per, status };
  });

  // ---- extra checks (track mode; claims also in link mode) ----
  const checks = [];
  const push = (kind, u, msg) => checks.push({ kind, unit: u, msg });
  if (mode === 'track') {
    // term consistency
    for (const t of targets) for (const b of t.banned) {
      const re = tokenRe(b);
      for (const u of units) if (re.test(u.text)) push('term', u, `"${t.names[1] || t.id}" instead of "${b}"`);
    }
    // number consistency: track_numbers: ["참여자", "구축비용"]
    for (const key of (Array.isArray(fm.track_numbers) ? fm.track_numbers.map(String) : [])) {
      const re = new RegExp(esc(key) + '[^\\d\\n|\\[]{0,15}?(?<!\\[)([\\d][\\d,.]*)\\s*' + UNIT + '?', 'g');
      const seen = new Map();
      for (const u of units) { re.lastIndex = 0; let m; while ((m = re.exec(u.text))) { const v = m[1] + (m[2] || ''); if (!seen.has(v)) seen.set(v, []); seen.get(v).push(u); } }
      if (seen.size > 1) for (const [v, us] of seen) for (const u of us) push('number', u, `"${key}" has ${seen.size} values (${[...seen.keys()].join(', ')}); here ${v}`);
    }
    // required links: track_require: {"N": ["차년도", "판정"]}
    const req = fm.track_require && typeof fm.track_require === 'object' ? fm.track_require : {};
    for (const [prefix, words] of Object.entries(req)) for (const r of rows) {
      if (!String(r.id).startsWith(prefix)) continue;
      for (const w of (Array.isArray(words) ? words : [words]).map(String)) {
        const alts = w.split(' / ').map((x) => x.trim());
        if (!r.list.some((u) => alts.some((x) => u.text.includes(x)))) push('required', r.list[0] || { line: 0, text: r.id, section: 0 }, `no "${w}" together with ${r.id}`);
      }
    }
    // undefined first mention: track_define: ["VLA", "세계모델"]
    for (const term of (Array.isArray(fm.track_define) ? fm.track_define.map(String) : [])) {
      const re = tokenRe(term);
      const first = units.find((u) => u.section !== 0 && !/^\s*-?\s*(핵심어|keywords)\s*[:：]/i.test(u.text) && re.test(u.text));
      if (!first) continue;
      const at = first.text.search(re);
      const after = first.text.slice(at + term.length, at + term.length + 6);
      const before = first.text.slice(Math.max(0, at - 1), at);
      if (!/^[^.。]{0,4}[(（:：]/.test(after) && !/[(（]/.test(before) && !/(이란|란 |라는 |의 뜻|을 뜻함|를 뜻함)/.test(first.text)) push('definition', first, `"${term}" first appears without an explanation`);
    }
  }
  const claimWords = Array.isArray(fm.track_claims) ? fm.track_claims.map(String) : DEFAULT_CLAIMS;
  for (const u of units) {
    if (/^\s*\|?\s*-{3}/.test(u.text)) continue;
    const w = claimWords.find((c) => u.text.includes(c));
    if (w && !EVIDENCE.test(u.text) && !u.text.includes('확인한 범위')) push('evidence', u, `strong word "${w}" without a citation`);
  }
  // review findings: %%!A23%%
  const findings = [];
  for (const u of units) { const re = /%%!([^%\s]+)%%/g; let m; while ((m = re.exec(u.text))) findings.push({ id: m[1], unit: u }); }
  // claim -> evidence: lines of claim items that also carry a citation, table/figure reference, or link
  const claimPrefix = Array.isArray(fm.track_claim_prefix) ? fm.track_claim_prefix.map(String) : ['C'];
  const claims = mode === 'track' ? rows.filter((r) => claimPrefix.some((p) => String(r.id).startsWith(p))).map((r) => {
    const ev = new Map();
    for (const u of r.list) {
      const re = /\[(\d+(?:\s*[,\u2013-]\s*\d+)*)\]|@((?:tab|fig):[^\s,.)]+)|\[\[([^\]|#]+)/g; let m;
      while ((m = re.exec(u.text))) { const k = m[1] ? `[${m[1]}]` : (m[2] || m[3]); if (!ev.has(k)) ev.set(k, u); }
    }
    return { id: r.id, evidence: [...ev.entries()].map(([k, u]) => ({ id: k, unit: u })) };
  }) : [];
  // page budget: track_budget {"1": 2.5, total: 10}, chars per page from track_chars_per_page
  let budget = null;
  if (fm.track_budget && typeof fm.track_budget === 'object') {
    const cpp = Number(fm.track_chars_per_page) || 1700;
    const per = live.map((s) => {
      const chars = units.filter((u) => u.section === s.index).reduce((n, u) => n + u.text.replace(/\s|%%[^%]*%%/g, '').length, 0);
      const key = (/^(\d+)/.exec(s.name) || [])[1];
      const lim = key != null ? Number(fm.track_budget[key]) : NaN;
      return { name: s.name, chars, pages: chars / cpp, budget: isNaN(lim) ? null : lim };
    });
    const total = per.reduce((n, x) => n + x.pages, 0);
    budget = { cpp, per, total, totalBudget: Number(fm.track_budget.total) || null };
  }
  // glossary: track_define terms with their first line
  const glossary = [];
  for (const term of (Array.isArray(fm.track_define) ? fm.track_define.map(String) : [])) {
    const re = tokenRe(term);
    const first = units.find((u) => u.section !== 0 && !/^\s*-?\s*(핵심어|keywords)\s*[:：]/i.test(u.text) && re.test(u.text));
    if (first) glossary.push({ term, unit: first, defined: !checks.some((c) => c.kind === 'definition' && c.unit === first && c.msg.includes(term)) });
  }
  const a = { mode, sections: live, rows, defs, units, checks, findings, claims, budget, glossary };
  a.rel = relations(a, lines, targets || []);
  for (const m of a.rel.missingRefs) push('citation', m.unit, `no reference entry for [${m.n}]`);
  return a;
}

// An early mention is fine when it is a heading or only a parenthetical tag after a description: "손·몸 상태(N1)".
function introducedOnly(u, t) {
  if (!t || /^\s*#/.test(u.text)) return true;
  const bare = u.x.replace(/[(（][^()（）]*[)）]/g, '');
  return !t.res.some((re) => re.test(bare));
}

// Where an item is defined, in order of evidence: a %%#ID%% marker (handled above), a heading that starts with
// the name ("### 문제 1. …"), a table row whose first cell starts with it ("| N4 실패 사전 자각 | …"),
// a gloss ("체화 형태(embodiment: …)", "\"공유한다\"는 …"), then the first ordinary line that names it.
function findDefinition(t, list) {
  const starts = (s, n) => new RegExp('^' + esc(n) + (/[A-Za-z0-9]$/.test(n) ? '(?![A-Za-z0-9])' : '')).test(s);
  const strip = (s) => s.replace(/[*_]/g, '').trim();
  for (const u of list) { const h = /^#{3,6}\s+(.*)$/.exec(u.text); if (h && t.names.some((n) => starts(strip(h[1]), n))) return u.line; }
  for (const u of list) { const c = /^\s*\|([^|]*)\|/.exec(u.text); if (c && t.names.some((n) => starts(strip(c[1]), n))) return u.line; }
  const body = list.filter((u) => !/^\s*>/.test(u.text));  // figure placeholders are not definitions
  const glosses = [
    (e) => new RegExp('["“\'‘]' + e + '[^"”\'’]{0,4}["”\'’]\\s*(?:는|은|이란|란)'),          // "공유한다"는 …
    (e) => new RegExp(e + '(?:이)?란\\s'),                                                   // X란 …
    (e) => new RegExp(e + '\\S{0,2}[(（](?![\\d\\[])(?:[^)）]*[:：][^)）]*|[^)）]{8,})[)）]'),   // X(gloss: …) or a long gloss
  ];
  for (const g of glosses) for (const u of body) if (t.names.some((n) => g(esc(n)).test(u.text))) return u.line;
  const plain = list.find((u) => !/^\s*#/.test(u.text));
  return (plain || list[0]).line;
}

// ---------- typed relations and sentence roles ----------
// Edges: {from, to, type} where from/to are line numbers (to may be null with an item id).
//   uses       line -> definition line of an item it names
//   defines    definition line -> item (kept as a role; dependents of a definition are the lines that use it)
//   addresses  a row/line about item A that names item B in a "문제"/"질문" column or a trailing parenthesis
//   falsifies  the 반증/기각 cell of a row -> the row's subject
//   supports   bullets of a ### block -> its bold "따라서 …" conclusion line
//   cites      line -> reference entry line for [n]
//   refers     "(n장)" -> the "## n." heading line
function relations(a, lines, targets) {
  const edges = [];
  const role = new Map();
  const byLine = new Map(a.units.map((u) => [u.line, u]));
  const itemsOf = (s) => targets.filter((t) => t.res.some((re) => re.test(expandRanges(clean(s))))).map((t) => t.id);
  const defLine = a.defs;
  // uses
  for (const r of a.rows) for (const u of r.list) {
    const d = defLine.get(r.id);
    if (d != null && d !== u.line) edges.push({ from: u.line, to: d, type: 'uses', item: r.id });
  }
  for (const [id, d] of defLine) if (byLine.has(d)) role.set(d, 'definition');
  // tables: header row, subject = items in the first cell
  for (let i = 0; i < lines.length; i++) {
    if (!/^\s*\|/.test(lines[i]) || !/^\s*\|[\s:|-]+\|?\s*$/.test(lines[i + 1] || '')) continue;
    const head = lines[i].split('|').slice(1, -1).map((x) => x.trim());
    for (let k = i + 2; k < lines.length && /^\s*\|/.test(lines[k]); k++) {
      if (!byLine.has(k)) continue;
      const cells = lines[k].split('|').slice(1, -1);
      const subj = itemsOf(cells[0] || '');
      cells.forEach((cell, ci) => {
        if (ci === 0) return;
        const h = head[ci] || '';
        if (/반증|기각/.test(h) && cell.trim()) { for (const s of subj) edges.push({ from: k, to: defLine.get(s) ?? null, type: 'falsifies', item: s }); return; }
        const type = /문제|질문/.test(h) ? 'addresses' : /근거|출처/.test(h) ? 'evidence' : 'relates';
        for (const s of subj) for (const o of itemsOf(cell)) if (o !== s) edges.push({ from: k, to: defLine.get(o) ?? null, type, item: o, subject: s });
      });
      if (subj.some((s) => /^Q\d/.test(s))) role.set(k, 'question');
      else if (head.some((h) => /반증|기각/.test(h)) && !role.has(k)) role.set(k, 'falsifier');
      if (/^\s*\|\s*\**\s*\d+차년도/.test(lines[k]) && !role.has(k)) role.set(k, 'plan');
    }
  }
  // lines that start with an item or "(N4)" and name others in a trailing parenthesis
  for (const u of a.units) {
    if (/^\s*\|/.test(u.text)) continue;
    const lead = /^\s*(?:[-*+]\s+)?(?:\*\*)?\(?([^()\s,]+(?:\s\d+)?)\)?/.exec(clean(u.text));
    const subj = lead ? itemsOf(lead[1]) : [];
    if (!subj.length) continue;
    const re = /[(（]([^()（）]*)[)）]/g; let m;
    while ((m = re.exec(u.x))) for (const o of itemsOf(m[1])) if (!subj.includes(o)) edges.push({ from: u.line, to: defLine.get(o) ?? null, type: 'addresses', item: o, subject: subj[0] });
  }
  // supports: within each ### block, top-level bullets before a bold conclusion support it
  let block = [];
  const flush = () => {
    const concl = block.find((u) => /^\s*[-*+]?\s*\*\*.*(따라서|필요함|필요하다)/.test(u.text));
    if (concl) {
      role.set(concl.line, 'need');
      for (const u of block) if (u !== concl && u.line < concl.line && /^[-*+]\s/.test(u.text)) { edges.push({ from: u.line, to: concl.line, type: 'supports' }); if (!role.has(u.line)) role.set(u.line, 'evidence'); }
    }
    block = [];
  };
  for (const u of a.units) { if (/^#{3,6}\s/.test(u.text)) { flush(); continue; } block.push(u); }
  flush();
  // references: "\[n\] …" lines under References / 참고문헌
  const refs = new Map();
  let inRef = false;
  lines.forEach((l, i) => {
    if (/^#{1,6}\s/.test(l)) inRef = /^#{1,6}\s+.*(references|bibliography|참고문헌)/i.test(l);
    const m = inRef && /^\s*(?:[-*+]\s+)?\\?\[(\d+)\\?\]/.exec(l);
    if (m) refs.set(Number(m[1]), i);
  });
  const missingRefs = [];
  if (refs.size) for (const u of a.units) {
    const re = /(?<!\\)\[(\d+(?:\s*[,\u2013-]\s*\d+)*)\]/g; let m;
    while ((m = re.exec(u.text))) {
      const nums = [];
      for (const part of m[1].split(',')) { const r = part.split(/[\u2013-]/).map((x) => Number(x.trim())); if (r.length === 2 && r[1] > r[0] && r[1] - r[0] < 30) for (let k = r[0]; k <= r[1]; k++) nums.push(k); else nums.push(r[0]); }
      for (const n of nums) { if (refs.has(n)) edges.push({ from: u.line, to: refs.get(n), type: 'cites', item: `[${n}]` }); else missingRefs.push({ n, unit: u }); }
    }
  }
  // "(2장)", "5장" -> "## 2." heading
  const chap = new Map();
  lines.forEach((l, i) => { const m = /^##\s+(\d+)[.)]/.exec(l); if (m) chap.set(m[1], i); });
  for (const u of a.units) { const re = /(\d+)장(?!\S*년)/g; let m; while ((m = re.exec(u.text))) if (chap.has(m[1])) edges.push({ from: u.line, to: chap.get(m[1]), type: 'refers', item: `${m[1]}장` }); }
  // roles from wording, for lines not yet typed
  for (const u of a.units) {
    if (role.has(u.line)) continue;
    const t = u.text;
    if (/^#{3,6}\s/.test(t)) role.set(u.line, 'heading');
    else if (/연구가설|가설\s*[:：]/.test(t)) role.set(u.line, 'hypothesis');
    else if (/^\s*(?:[-*+]\s+)?Q\d/.test(t)) role.set(u.line, 'question');
    else if (/지표|KPI/.test(t)) role.set(u.line, 'metric');
    else if (/새로움|차별|창의|독창|원천성/.test(t)) role.set(u.line, 'contribution');
    else if (/\d+\s*~?\s*\d*차년도/.test(t)) role.set(u.line, 'plan');
    else if (/\[\d+/.test(t)) role.set(u.line, 'evidence');
    else role.set(u.line, 'statement');
  }
  // drop self-loops, and a plain 'uses' where a typed edge already joins the same two lines
  const typed = new Set(edges.filter((e) => e.type !== 'uses').map((e) => e.from + '>' + e.to));
  const kept = edges.filter((e) => e.from !== e.to && !(e.type === 'uses' && typed.has(e.from + '>' + e.to)));
  edges.length = 0; edges.push(...kept);
  const out = new Map(), into = new Map();
  for (const e of edges) {
    if (!out.has(e.from)) out.set(e.from, []); out.get(e.from).push(e);
    if (e.to != null) { if (!into.has(e.to)) into.set(e.to, []); into.get(e.to).push(e); }
  }
  return { edges, role, out, into, refs, missingRefs };
}


// ---------- paragraphs and intent records ----------
// A paragraph is what a reader takes in as one step: a prose block, one list item, a whole table with its
// caption, or a figure with its caption. Headings and box lines (□ ○ …) are not paragraphs; they name the
// place (`head`) of the paragraphs under them.
const CAPTION_RE = /^(?:표|그림|Table|Figure|Fig\.)\s*[:：]/i;
const BOX_RE = /^[□■○●◦◇◆▢]\s*/;
const LIST_RE = /^\s*(?:[-*+]|\d+[.)])\s+/;
const norm = (t) => (t || '').replace(/%%[^%]*%%/g, '').replace(/\s+/g, ' ').trim();
// a line of the reference list: written "\[n\] …" (the escaped form the vault uses for entries; a bare [n] in the text is a citation), or any sentence under a References / 참고문헌 / 출처 heading
const isRefSent = (q) => /^\\\[\d+\\\]/.test(q.text) || /^(?:\d+\.\s*)?(참고문헌|references|bibliography|출처)/i.test(q.head || '');
const plain = (t) => norm(t).replace(/\s*\{#[^}]*\}/g, '').replace(/!\[\[[^\]]*\]\]/g, '').replace(/\[\[([^\]|]*\|)?([^\]]*)\]\]/g, '$2').replace(/^(?:[-*+]|\d+[.)])\s+|^#+\s*|^>\s*(\[![^\]]*\]\s*)?/, '');

// sentence text carries no bold or highlight marks (2026-12-01 user: ** should not show in the panel)
const unbold = (t) => t.replace(/\*\*|==/g, '').replace(/^\s*\[![^\]]*\][+-]?\s*/, '').replace(/\s{2,}/g, ' ').trim();  // also the callout marker of a box title
function paragraphs(text) {
  const lines = text.split('\n');
  let i = 0;
  if (lines[0] === '---') { for (let j = 1; j < lines.length; j++) if (lines[j] === '---') { i = j + 1; break; } }
  const out = [], skipped = [], extra = fmSkip(lines);
  let sec = '', top = '', box = '', sub = null, cur = null, fence = false, pendingCap = null, skipLevel = 0;
  const head = () => [sec, box, sub && sub.text].filter(Boolean).join(' · ');
  const indent = (l) => l.match(/^\s*/)[0].replace(/\t/g, '    ').length;
  const close = () => { if (cur) { cur.text = cur.lines.join('\n'); delete cur.lines; if (plain(cur.text) || cur.kind !== 'para') out.push(cur); } cur = null; };
  const open = (kind, at) => { close(); cur = { kind, start: at, end: at, head: head(), top: top || sec, lines: [] }; };
  for (; i < lines.length; i++) {
    const ln = lines[i], s = ln.trim();
    if (/^(```|~~~)/.test(s)) { close(); fence = !fence; continue; }
    if (fence) continue;
    const h = /^(#{1,6})\s+(.*)$/.exec(s);
    if (h) {
      close(); pendingCap = null;
      // a skipped section runs to the next heading of its level or above
      if (skipLevel && h[1].length > skipLevel) continue;
      skipLevel = skipName(plain(h[2]), extra) ? h[1].length : 0;
      sec = plain(h[2]); if (h[1].length <= 2) top = sec; box = ''; sub = null; continue;
    }
    if (skipLevel) { if (s && plain(s)) skipped.push({ line: i, text: plain(s), head: sec }); continue; }
    if (!s || /^(-{3,}|\*{3,}|_{3,})$/.test(s)) { close(); continue; }
    if (BOX_RE.test(s)) { close(); box = plain(s.replace(BOX_RE, '')); sub = null; continue; }
    if (CAPTION_RE.test(s)) {
      // a caption belongs to the table or figure right above it, or else to the next one
      close();
      const last = out[out.length - 1];
      if (last && (last.kind === 'table' || last.kind === 'figure') && !last.caption && last.end >= i - 2) { last.caption = s; last.end = i; }
      else pendingCap = { line: i, text: s };
      continue;
    }
    if (s.startsWith('|')) {
      if (!cur || (cur.kind !== 'table' && cur.kind !== 'figure')) {
        open('table', i);
        if (pendingCap && pendingCap.line >= i - 2) { cur.start = pendingCap.line; cur.caption = pendingCap.text; }
        pendingCap = null;
      }
      cur.lines.push(ln); cur.end = i;
      const cells = s.replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((c) => c.trim()).filter((c) => c && !/^:?-+:?$/.test(c));
      if (cur.lines.length === 1 && cells.length && cells.every((c) => /^!\[\[/.test(c))) cur.kind = 'figure';
      continue;
    }
    if (/^>\s*\[!figure\]/i.test(s)) { open('figure', i); cur.caption = s.replace(/^>\s*\[!figure\]\s*/i, ''); cur.lines.push(ln); continue; }
    if (cur && cur.kind === 'figure' && s.startsWith('>')) { cur.lines.push(ln); cur.end = i; continue; }
    if (LIST_RE.test(ln)) {
      // a short item whose next line is a deeper item is a sub-heading for the items under it
      const ind = indent(ln);
      if (sub && ind <= sub.ind) sub = null;
      const nx = lines[i + 1] || '';
      if (LIST_RE.test(nx) && indent(nx) > ind && plain(s).length < 60 && !/[.다함음됨임]$/.test(plain(s))) { close(); sub = { ind, text: plain(s) }; continue; }
      open('item', i); cur.lines.push(ln); continue;
    }
    if (cur && (cur.kind === 'item' || cur.kind === 'para')) { cur.lines.push(ln); cur.end = i; continue; }
    open('para', i); cur.lines.push(ln);
  }
  close();
  out.skipped = skipped;  // text of the skipped sections, so records about it are not taken for lost ones
  out.forEach((p, k) => { p.idx = k; p.show = unbold(plain(p.caption || p.text.split('\n').filter((l) => !/^\|[\s:|-]+\|?$/.test(l.trim())).join(' '))); });
  return out;
}
const paraAt = (paras, line) => paras.find((p) => line >= p.start && line <= p.end) || null;

function fnv(t) { let h = 0x811c9dc5; for (let k = 0; k < t.length; k++) { h ^= t.charCodeAt(k); h = Math.imul(h, 0x01000193) >>> 0; } return h.toString(16); }
const anchorOf = (p) => ({ h: fnv(norm(p.text)), text: norm(p.text).slice(0, 600), line: p.start });
function dice(a, b) {
  const grams = (t) => { const m = new Map(); t = t.replace(/[\s|:-]+/g, '');  // spacing and table rules do not count
    for (let k = 0; k < t.length - 1; k++) { const g = t.slice(k, k + 2); m.set(g, (m.get(g) || 0) + 1); } return m; };
  const A = grams(a), B = grams(b); let both = 0, n = 0;
  for (const [g, c] of A) { n += c; both += Math.min(c, B.get(g) || 0); } for (const c of B.values()) n += c;
  return n ? (2 * both) / n : 0;
}
// Find the paragraph an anchor was written for: same text first (nearest to the old line), else the most
// similar paragraph if it is still clearly the same one (the text was edited).
function resolveAnchor(paras, at) {
  if (!at || !paras) return null;
  const same = paras.filter((p) => fnv(norm(p.text)) === at.h);
  if (same.length) return { p: same.sort((x, y) => Math.abs(x.start - at.line) - Math.abs(y.start - at.line))[0], changed: false };
  let best = null, bs = 0;
  for (const p of paras) { const d = dice(norm(p.text).slice(0, Math.max(600, at.text.length)), at.text); if (d > bs || (d === bs && best && Math.abs(p.start - at.line) < Math.abs(best.start - at.line))) { best = p; bs = d; } }
  return bs >= 0.55 ? { p: best, changed: true, sim: bs } : null;
}

// Join a note's intent record to its paragraphs. `others` maps note path -> paragraphs, for basis in other notes.
function linkIntents(paras, rec, others) {
  const res = { byPara: new Map(), payoffs: new Map(), usedBy: new Map(), orphans: [], unpaid: [] };
  if (!rec || !Array.isArray(rec.paras)) return res;
  const target = (t) => {
    if (!t) return null;
    const ps = t.note ? (others && others.get(t.note)) : paras;
    const r = resolveAnchor(ps, t.at);
    return { note: t.note || null, p: r ? r.p : null, changed: r ? r.changed : false, at: t.at };
  };
  rec.paras.forEach((e, ei) => {
    const r = resolveAnchor(paras, e.at);
    if (!r) { res.orphans.push(e); return; }
    const basis = (e.basis || []).map((b, bi) => Object.assign({ bi, why: b.why || '' }, target(b)));
    const promises = (e.promises || []).map((q, qi) => ({ qi, what: q.what, payoff: q.payoff ? target(q.payoff) : null }));
    res.byPara.set(r.p.idx, { ei, entry: e, changed: r.changed, role: e.role || '', intent: e.intent ? e.intent.text : '', basis, promises });
    for (const b of basis) if (!b.note && b.p) { if (!res.usedBy.has(b.p.idx)) res.usedBy.set(b.p.idx, []); res.usedBy.get(b.p.idx).push({ from: r.p, why: b.why }); }
    for (const q of promises) {
      if (q.payoff && !q.payoff.note && q.payoff.p) { if (!res.payoffs.has(q.payoff.p.idx)) res.payoffs.set(q.payoff.p.idx, []); res.payoffs.get(q.payoff.p.idx).push({ from: r.p, what: q.what }); }
      else if (!q.payoff || !q.payoff.p) res.unpaid.push({ from: r.p, what: q.what });
    }
  });
  return res;
}
const ROLES = ['배경', '문제', '주장', '근거', '정의', '방법', '계획', '전환', '정리'];


// ---------- sentences and the relations between them ----------
// Sentences come from paragraphs: each line of a paragraph is split at sentence ends; a table row is one
// sentence; a caption is one sentence. Offsets are kept so the editor can mark them.
const NO_SPLIT = /(?:\bet al|\bNo|\bFig|\bTab|\be\.g|\bi\.e|\bvs|\bpp|\bp|\bcf|\bDr|\bMr|\bvol|\b[A-Z])$/;
function sentences(text, paras) {
  paras = paras || paragraphs(text);
  const lines = text.split('\n');
  const out = [];
  const push = (p, line, from, to, kind) => {
    const raw = lines[line].slice(from, to);
    const t = unbold(plain(raw));
    if (!t || /^[\s|:-]+$/.test(raw)) return;
    out.push({ i: out.length, para: p.idx, line, from, to, kind, text: t, head: p.head });
  };
  for (const p of paras) {
    for (let ln = p.start; ln <= p.end; ln++) {
      const L = lines[ln]; if (!L || !L.trim()) continue;
      const s = L.trim();
      if (p.kind === 'table' || p.kind === 'figure') {
        if (/^\|[\s:|-]+\|?$/.test(s)) continue;
        if (CAPTION_RE.test(s) || /^>\s*\[!figure\]/i.test(s)) { push(p, ln, L.indexOf(s), L.length, 'caption'); continue; }
        if (s.startsWith('|')) { if (!/!\[\[/.test(s)) push(p, ln, L.indexOf(s), L.length, 'row'); continue; }
        continue;
      }
      const lead = (/^\s*(?:[-*+]|\d+[.)])\s+(?:\[.\]\s*)?/.exec(L) || /^\s*>\s*/.exec(L) || [''])[0].length;
      let start = lead;
      const re = /([.?!。]|다\.|함\.|음\.|임\.)(?=\s+\S)/g; let m;
      while ((m = re.exec(L))) {
        const end = m.index + m[0].length;
        if (end <= start) continue;
        const before = L.slice(start, m.index);
        if (m[0] === '.' && (NO_SPLIT.test(before) || /\d$/.test(before) && /^\s*\d/.test(L.slice(end)))) continue;
        push(p, ln, start, end, 'text');
        start = end; while (start < L.length && L[start] === ' ') start++;
      }
      if (start < L.length) push(p, ln, start, L.length, 'text');
    }
  }
  out.skipped = paras.skipped || [];
  return out;
}

// Relation names. An edge {a, b, type} reads "a is the <type> of b"; seen from b, a is shown with REL_BACK.
const REL = ['풀어씀', '이유', '근거', '예시', '대조', '이어서', '회수', '정리'];
const REL_BACK = { 풀어씀: '요지', 이유: '결론', 근거: '주장', 예시: '설명', 대조: '대조', 이어서: '앞 내용', 회수: '예고', 정리: '바탕' };
const MARKERS = [
  ['대조', /^(그러나|하지만|반면|반대로|다만|그런데|오히려|그럼에도|한편)/],
  ['정리', /^(따라서|그러므로|그래서|결국|요컨대|이에 따라|이를 통해|이로써|종합하면|정리하면)/],
  ['예시', /^(예를 들어|예를 들면|예컨대|가령|예:|e\.g\.|for example)/i],
  ['풀어씀', /^(즉|다시 말해|구체적으로|특히|여기서|이는|이것은|이러한|이와 같은|이 때|이때)/],
  ['이유', /^(왜냐하면|그 이유는|이유는)/],
  ['이어서', /^(또한|그리고|아울러|나아가|더불어|이어서|다음으로|이후|둘째|셋째|마지막으로|또)/],
];
const BACKREF = /(앞서|상기|위에서|앞에서|앞의|전술한|앞서 말한)/;
const CITE = /\[\d+(?:\s*[,–-]\s*\d+)*\]|@tab:|@fig:/;

// sims(i) -> [{ j, sim }] nearest sentences by meaning (from the local index), or null when it is not running.
function sentenceRelations(sents, sims) {
  const edges = [], has = new Set();
  const add = (a, b, type, how) => { if (a == null || b == null || a === b) return; const k = a + ':' + b; if (has.has(k)) return; has.add(k); edges.push({ a, b, type, how }); };
  const prevIn = (s) => { for (let k = s.i - 1; k >= 0; k--) { const q = sents[k]; if (q.para === s.para) return k; break; } return null; };
  const prevNear = (s) => (s.i > 0 && sents[s.i - 1].head === s.head ? s.i - 1 : null);
  // figure and table numbers, in order of their captions
  const figs = [], tabs = [];
  for (const s of sents) if (s.kind === 'caption') (/^(그림|Figure|Fig)/i.test(s.text) || /\[!figure\]/i.test(s.text) ? figs : tabs).push(s.i);
  for (const s of sents) {
    const t = s.text.replace(/^\*\*|^[-–]\s*/, '');
    // a connective at the start says how the sentence stands to the one before it
    let done = false;
    for (const [type, re] of MARKERS) if (re.test(t)) {
      const b = prevIn(s) != null ? prevIn(s) : prevNear(s);
      if (b != null) { add(s.i, b, type === '이유' ? '이유' : type, 'connective'); done = true; }
      break;
    }
    // a sentence ending in "…기 때문임/때문이다" (because …) gives the reason for the previous sentence
    if (!done && /때문(이다|임|에)\.?$/.test(t) && prevIn(s) != null) add(s.i, prevIn(s), '이유', 'because');
    // figure/table references: the figure or table is the evidence for this sentence
    const refs = [...t.matchAll(/(그림|표|Fig\.?|Table|Tab\.?)\s*(\d+)/gi)];
    for (const r of refs) { const list = /^(그림|Fig)/i.test(r[1]) ? figs : tabs; const c = list[Number(r[2]) - 1]; if (c != null) add(c, s.i, '근거', 'figure or table reference'); }
    // a citation or measured numbers back the claim just before it in the same paragraph
    if (!done && CITE.test(t) && prevIn(s) != null && !CITE.test(sents[prevIn(s)].text)) add(s.i, prevIn(s), '근거', 'citation');
    // structure of the text: the second sentence of a paragraph spells out the first; an item nested under
    // another spells it out; a later item of a group (same heading or □ line) spells out the group's lead
    // item when it means the same thing (reference entries are left alone)
    if (!done && s.kind === 'text' && !/^\\?\[\d+\\?\]/.test(s.text)) {
      const first = sents.findIndex((q) => q.para === s.para);
      if (first !== s.i) { if (first === s.i - 1) add(s.i, first, '풀어씀', 'same paragraph'); }
      else {
        let parent = null;
        for (let k = s.i - 1; k >= 0 && sents[k].head === s.head; k--) {
          const q = sents[k]; if (q.kind !== 'text' || sents.findIndex((z) => z.para === q.para) !== k) continue;
          if (q.from < s.from) { parent = k; break; }
          if (q.from === s.from) break;
        }
        if (parent != null) add(s.i, parent, '풀어씀', 'sub-item');
        else {
          const group = sents.filter((q) => q.head === s.head && q.kind === 'text' && q.from === s.from && sents.findIndex((z) => z.para === q.para) === q.i);
          const lead = group[0];
          if (lead && lead !== s && s.head) {
            const nb = sims ? (sims(s.i) || []).find((x) => x.j === lead.i) : null;
            if (nb && nb.good) add(s.i, lead.i, '풀어씀', 'lead item of the group');
          }
        }
      }
    }
    // table rows spell out their caption (the header row is not a sentence of the table's content)
    if (s.kind === 'row' && sents[s.i - 1] && sents[s.i - 1].kind === 'caption') continue;
    if (s.kind === 'row') { let k = s.i - 1; while (k >= 0 && sents[k].para === s.para && sents[k].kind === 'row') k--; if (k >= 0 && sents[k].para === s.para) add(s.i, k, '풀어씀', 'table'); }
  }
  // meaning: a sentence far from an earlier one that says the same thing picks it up again (회수, answers);
  // "앞서/상기" (as said above) points back the same way even when the match is weaker
  if (sims) for (const s of sents) {
    if (s.kind === 'row' || s.kind === 'caption') continue;
    const near = (sims(s.i) || []).filter((x) => x.j < s.i && sents[x.j].para !== s.para && !has.has(s.i + ':' + x.j) && !has.has(x.j + ':' + s.i));
    const best = near[0];
    if (!best) continue;
    const far = sents[best.j].head !== s.head;
    if ((far && best.strong) || (BACKREF.test(s.text) && best.good)) add(s.i, best.j, '회수', 'meaning');
  }
  return edges;
}
// Recorded sentence links: rec.links = [{ a: anchor, b: anchor, type, why }], written by the agent that wrote
// the text ("a is the <type> of b"). Anchors hold the sentence text; an edited sentence is found by similarity
// and its link is marked changed. A note with recorded links shows those instead of the guessed ones.
const sAnchorOf = (s) => ({ h: fnv(s.text), text: s.text.slice(0, 300), line: s.line });
function resolveSent(sents, at) {
  if (!at) return null;
  let same = sents.filter((s) => fnv(s.text) === at.h);
  // records written while sentence text still kept ** and == (before 2026-12-01) match the same sentence without them
  if (!same.length && /\*\*|==|^\s*\[!/.test(at.text || '')) { const b = unbold(at.text); same = sents.filter((s) => s.text === b || (at.text.length >= 300 && b.length > 40 && s.text.startsWith(b.slice(0, -2)))); }
  if (same.length) return { s: same.sort((x, y) => Math.abs(x.line - at.line) - Math.abs(y.line - at.line))[0], changed: false };
  let best = null, bs = 0;
  for (const s of sents) { const d = dice(s.text.slice(0, 300), at.text); if (d > bs || (d === bs && best && Math.abs(s.line - at.line) < Math.abs(best.line - at.line))) { best = s; bs = d; } }
  return bs >= 0.6 ? { s: best, changed: true } : null;
}
// All of a note's sentence anchors at once (2026-12-01): when a sentence was rewritten in other words, its text alone
// may not find it (a formal rewrite keeps the order but shares only a fifth of the letter pairs). The anchors that
// resolve on their own (same text, or similar text) are fixed points; an anchor still unresolved is looked for only
// between the new places of the fixed points around its old line, in reading order, taking the most similar sentence
// of the same kind (table row or text) when it shares at least a fifth of its letter pairs. Such a match is marked
// changed (the panel shows "changed since written"), so its link is read again rather than trusted.
function resolveAnchors(sents, anchors) {
  const out = new Map(), key = (x) => x.h + '@' + x.line;
  const list = [...new Map(anchors.filter((x) => x && x.h).map((x) => [key(x), x])).values()].sort((a, b) => a.line - b.line);
  for (const x of list) { const r = resolveSent(sents, x); if (r) out.set(key(x), r); }
  const isRow = (t) => /^\s*\|/.test(t || '');
  const fixed = list.filter((x) => out.has(key(x)) && !out.get(key(x)).loose);
  let lastNew = -1;
  for (const x of list) {
    if (out.has(key(x))) { lastNew = Math.max(lastNew, out.get(key(x)).s.i); continue; }
    const before = fixed.filter((y) => y.line < x.line).pop(), after = fixed.find((y) => y.line > x.line);
    const lo = Math.max(lastNew + 1, before ? out.get(key(before)).s.i + 1 : 0);
    const hi = after ? out.get(key(after)).s.i - 1 : sents.length - 1;
    // where the sentence should be now: its old line moved by as much as the nearest fixed point before it moved
    const shift = before ? out.get(key(before)).s.line - before.line : after ? out.get(key(after)).s.line - after.line : 0;
    const want = x.line + shift;
    let best = null, bs = 0, bd = 0;
    for (let i = lo; i <= hi && i < sents.length; i++) {
      const s = sents[i]; if (isRow(x.text) !== (s.kind === 'row')) continue;
      const dev = Math.abs(s.line - want); if (dev > 20) continue;
      const d = dice(s.text.slice(0, 300), x.text), sc = d - dev * 0.004;
      if (sc > bs) { bs = sc; bd = d; best = s; }
    }
    if (best && bd >= 0.2) { out.set(key(x), { s: best, changed: true, loose: true }); lastNew = best.i; }
  }
  return (x) => (x ? out.get(key(x)) || null : null);
}
// A side of a link is a sentence of this note (anchor) or a paragraph of another note ({ note, at }).
// Links with one side in another note go to `ext` ({ s: sentence index, out: true if this sentence is `a`, ... }).
// A side may also be a sentence of another file of the same paper ({ file: <path from the repo top>, at }):
// those go to `xf` ({ s, out, file, j, q, ... }); otherSents maps such a file to its sentences.
//
// Slots: a sentence or result that does not exist yet. rec.slots = [{ id, desc, state, source, line, fill }]
// (state, stored in Korean: 있음 done · 실행 중 running · 미착수 not started · 결정 대기 awaiting decision; fill: the anchor of the sentence that later filled it). A link side
// { slot: id } (or { file, slot } for a slot of another file of the paper) points at one; once filled it reads as
// that sentence, until then the link is 'planned'. slotsOf(file) gives another file's slots.
function recordedRelations(sents, rec, others, otherSents, slotsOf) {
  const edges = [], ext = [], xf = [], lost = [], planned = [], has = new Set();
  if (!rec || !Array.isArray(rec.links)) return { edges, ext, xf, lost, planned, any: false };
  // a sentence that still stands in a skipped section (a review memo) is not lost: its links are just not tracked
  const skippedSide = (x) => x && !x.note && !x.file && x.text && (sents.skipped || []).some((t) => t.text.includes(x.text.slice(0, 60)));
  const lostOrSkipped = (l) => { if (!skippedSide(l.a) && !skippedSide(l.b)) lost.push(l); };
  const slotOf = (side) => ((side.file ? (slotsOf && slotsOf(side.file)) : rec.slots) || []).find((x) => x.id === side.slot) || null;
  const local = (x) => x && !x.note && !x.file && x.slot == null && x.h;
  const here = resolveAnchors(sents, rec.links.flatMap((l) => [l.a, l.b]).filter(local));
  const resolveHere = (x) => (local(x) ? here(x) : resolveSent(sents, x));
  for (let l of rec.links) {
    // a side that is a slot: filled -> the sentence that filled it; open -> a planned link
    const sa = l.a && l.a.slot != null, sb = l.b && l.b.slot != null;
    if (sa || sb) {
      const side = sa ? l.a : l.b, slot = slotOf(side);
      if (slot && slot.fill) { const filled = side.file ? { file: side.file, at: slot.fill } : slot.fill; l = Object.assign({}, l, sa ? { a: filled } : { b: filled }); }
      else {
        const mine = sa ? l.b : l.a, S = mine && !mine.file && !mine.note && mine.slot == null ? resolveHere(mine) : null;
        if (!S) { lostOrSkipped(l); continue; }
        planned.push({ s: S.s.i, out: !sa, file: side.file || null, slot: side.slot, info: slot, type: l.type, why: l.why || '' });
        continue;
      }
    }
    if (l.a && l.a.file || l.b && l.b.file) {
      const out = !(l.a && l.a.file), mine = out ? l.a : l.b, other = out ? l.b : l.a;
      const S = resolveHere(mine); if (!S) { lostOrSkipped(l); continue; }
      const os = otherSents && otherSents.get(other.file), r = os ? resolveSent(os, other.at) : null;
      xf.push({ s: S.s.i, out, file: other.file, j: r ? r.s.i : null, q: r ? r.s : null, at: other.at, type: l.type, why: l.why || '', changed: S.changed || !!(r && r.changed) });
      continue;
    }
    if (l.a && l.a.note || l.b && l.b.note) {
      const out = !(l.a && l.a.note), mine = out ? l.a : l.b, other = out ? l.b : l.a;
      const S = resolveHere(mine); if (!S) { lostOrSkipped(l); continue; }
      const ps = others && others.get(other.note), r = ps ? resolveAnchor(ps, other.at) : null;
      ext.push({ s: S.s.i, out, note: other.note, p: r ? r.p : null, at: other.at, type: l.type, why: l.why || '', changed: S.changed || !!(r && r.changed), srcChanged: !!(r && r.changed) });
      continue;
    }
    const A = resolveHere(l.a), B = resolveHere(l.b);
    if (!A || !B || A.s.i === B.s.i) { lostOrSkipped(l); continue; }
    const k = A.s.i + ':' + B.s.i; if (has.has(k)) continue; has.add(k);
    edges.push({ a: A.s.i, b: B.s.i, type: l.type, how: 'recorded', why: l.why || '', changed: A.changed || B.changed });
  }
  return { edges, ext, xf, lost, planned, any: rec.links.length > 0 };
}
// Citation checks (2026-12-01): a record's `cites` holds, per cited sentence and reference number, what a check of the
// source found — SUPPORTED, PARTIAL, NOT SUPPORTED, UNVERIFIED or 판단 (judgment, stored in Korean) — with a one-line note, the level read and the
// date. They follow the sentence like links do (the link anchors are fixed points); a check whose sentence was
// reworded since reads as recheck. Returns [{ s, n, verdict, note, level, checked, changed }].
const CITE_WEAK = new Set(['PARTIAL', 'NOT SUPPORTED', 'UNVERIFIED']);
const CITE_NAME = { SUPPORTED: 'supported', PARTIAL: 'partial', 'NOT SUPPORTED': 'not supported', UNVERIFIED: 'unverified', '판단': 'judgment' };
function citeChecks(sents, rec) {
  if (!rec || !Array.isArray(rec.cites) || !rec.cites.length) return [];
  const local = (x) => x && !x.note && !x.file && x.slot == null && x.h;
  const anchors = (rec.links || []).flatMap((l) => [l.a, l.b]).filter(local).concat(rec.cites.map((c) => c.at).filter(local));
  const find = resolveAnchors(sents, anchors), out = [];
  // a check belongs to a sentence that still cites its reference: if the matched sentence does not, take the most
  // similar sentence within a few places that does; if none does, the check is dropped (the citation moved or went)
  const citesN = (q, n) => { const re = /(?<!\\)\[(\d+(?:\s*[,\u2013-]\s*\d+)*)\]/g; let m; while ((m = re.exec(q.text))) for (const part of m[1].split(',')) { const r = part.split(/[\u2013-]/).map((x) => Number(x.trim())); if (r.length === 2 ? n >= r[0] && n <= r[1] : r[0] === n) return true; } return false; };
  for (const c of rec.cites) {
    let r = find(c.at);
    if (!r || !citesN(r.s, c.n)) {
      const at = r ? r.s.i : sents.findIndex((q) => q.line >= (c.at.line || 0));
      let best = null, bs = 0;
      for (let k = Math.max(0, at - 6); k <= Math.min(sents.length - 1, at + 6); k++) { const q = sents[k]; if (!citesN(q, c.n)) continue; const d = dice(q.text.slice(0, 300), c.at.text || ''); if (d > bs) { bs = d; best = q; } }
      r = best && bs >= 0.2 ? { s: best, changed: true } : null;
    }
    if (!r) continue;
    out.push({ s: r.s.i, n: c.n, verdict: c.verdict, note: c.note || '', level: c.level || '', checked: c.checked || '', source: c.source || '', changed: !!r.changed });
  }
  return out;
}
// what a check means for the reader now: recheck (sentence changed), the weak verdicts, or nothing to do
const citeState = (c) => (c.changed ? 'recheck' : CITE_WEAK.has(c.verdict) ? CITE_NAME[c.verdict] : null);
const xfFiles = (rec) => [...new Set(((rec && rec.links) || []).flatMap((l) => [l.a, l.b]).filter((x) => x && x.file).map((x) => x.file))];
const extNotes = (rec) => [...new Set(((rec && rec.links) || []).flatMap((l) => [l.a, l.b]).filter((x) => x && x.note).map((x) => x.note))];

// What an agent records for a note, by kind (vault AGENTS.md "Recording while writing"). Many notes have no
// `type`, so the kind comes from type, document_role, tags, folder and file name together.
const KIND_NAME = { sent: 'sentence-record', para: 'paragraph-record', source: 'source-record', raw: 'raw material (not recorded)', none: 'not recorded' };
function noteKind(path, fm) {
  fm = fm || {};
  const type = String(fm.type || '').toLowerCase(), role = String(fm.document_role || ''), name = path.split('/').pop();
  const tags = [].concat(fm.tags || []).join(' ');
  if (type === 'moc' || /^000_.*MOC\.md$/i.test(name) || /^000_Wiki_Index/i.test(name) || /인덱스|MOC/.test(role)) return 'none';
  if (/(^|\/)Wiki\//.test(path) || type === 'wiki' || /위키/.test(role)) return 'source';
  // original records (field notes, live memos, meeting and FGI notes, research journals) are the source themselves:
  // there is no note each line came from, so nothing is recorded for them (2026-11-27)
  // a declared document type (or a track property) wins over name keywords: a proposal about "현장" (the field) is not a field note (2026-12-01)
  if (fm.track || ['manuscript', 'proposal', 'report', 'plan', 'design', 'sdd'].includes(type)) return 'sent';
  if (/research-journal/.test(tags) || /메모|memo|현장 ?(메모|기록|노트)|답사|녹취|전사|회의록|fgi|journal/i.test(role + ' ' + name)) return 'raw';
  if (['log', 'run', 'session'].includes(type) || /일지|로그|log/i.test(role) || /research-journal/.test(tags) || /일지|로그|_Log\.md$/.test(name)) return 'source';
  if (fm.track || ['manuscript', 'proposal', 'report', 'plan', 'design', 'sdd'].includes(type) || /원고|계획서|보고|제안|설계|초안/.test(role)) return 'sent';
  return 'para';
}

// ---------- LaTeX papers ----------
// A .tex file is read where it is (no copy into the vault). Paragraphs are blocks of text lines; an \item is
// its own paragraph; a figure or table is one paragraph whose sentence is its \caption. Comments, math
// environments, the preamble and command-only lines are skipped. A sentence may run over several lines:
// it starts at (line, from) and ends at (line2, to).
const TEX_SKIP_ENV = /^(equation|align|gather|multline|eqnarray|displaymath|math|tabular|tabularx|algorithm|algorithmic|lstlisting|verbatim|minted|tikzpicture|thebibliography|comment)\*?$/;
const TEX_FLOAT_ENV = /^(figure|table|wrapfigure|wraptable)\*?$/;
const TEX_HEAD = /^\\(part|chapter|section|subsection|subsubsection|paragraph)\*?(?:\[[^\]]*\])?\{/;
const EN_ABBREV = /(?:\bet al|\be\.g|\bi\.e|\bcf|\bvs|\bFig|\bFigs|\bTab|\bSec|\bEq|\bEqs|\bApp|\bapprox|\bresp|\bNo|\bal|\b[A-Z])$/;
// the text inside the braces that open at s[i] ("{"), across lines joined with \n; returns [content, endIndex]
function texBrace(s, i) { let d = 0; for (let k = i; k < s.length; k++) { if (s[k] === '\\') { k++; continue; } if (s[k] === '{') d++; else if (s[k] === '}' && --d === 0) return [s.slice(i + 1, k), k]; } return [s.slice(i + 1), s.length]; }
const texComment = (l) => { for (let k = 0; k < l.length; k++) { if (l[k] === '\\') { k++; continue; } if (l[k] === '%') return l.slice(0, k); } return l; };
function plainTex(t) {
  let x = t.replace(/\\label\{[^}]*\}/g, '').replace(/~/g, ' ');
  x = x.replace(/\\(?:cite[tp]?|citeauthor|citeyear)\*?(?:\[[^\]]*\])*\{[^}]*\}/g, '[cite]');
  x = x.replace(/\\[cC]ref\{([^}]*)\}|\\(?:auto|eq|page)?ref\{([^}]*)\}/g, (m, a, b) => (a || b).split(',').map((r) => { const m2 = /^([a-z]+):(.*)$/.exec(r.trim()); const pre = m2 && { fig: 'Fig. ', tab: 'Tab. ', sec: 'Sec. ', eq: 'Eq. ', app: 'App. ' }[m2[1]]; return m2 ? (pre || '') + m2[2] : r; }).join(', '));
  for (let k = 0; k < 3; k++) x = x.replace(/\\[a-zA-Z]+\*?(?:\[[^\]]*\])?\{([^{}]*)\}/g, '$1');
  x = x.replace(/\\[a-zA-Z]+\*?/g, '').replace(/[{}]/g, '').replace(/\\([%&_#$])/g, '$1');
  return x.replace(/\s+/g, ' ').trim();
}
function texParse(text) {
  const lines = text.split('\n'), paras = [], sents = [];
  let i0 = lines.findIndex((l) => /^\s*\\begin\{document\}/.test(texComment(l)));
  const i1 = lines.findIndex((l) => /^\s*\\end\{document\}/.test(texComment(l)));
  const heads = []; let head = '';
  let cur = null, skip = null, float = null;
  const close = () => { if (cur && cur.segs.length) { cur.idx = paras.length; cur.end = cur.segs[cur.segs.length - 1].line; cur.show = plainTex(cur.segs.map((g) => g.t).join(' ')); paras.push(cur); split(cur); } cur = null; };
  const open = (kind, line) => { close(); cur = { kind, start: line, head, segs: [], text: '' }; };
  // sentences of a paragraph: the lines joined with spaces, split at ". " (not after abbreviations), mapped back
  function split(p) {
    let joined = '', map = [];
    for (const g of p.segs) { if (joined) { joined += ' '; } map.push({ at: joined.length, g }); joined += g.t; }
    p.text = p.segs.map((g) => g.t).join('\n');
    const pos = (k) => { let m = map[0]; for (const x of map) if (x.at <= k) m = x; return { line: m.g.line, ch: m.g.col + Math.min(k - m.at, m.g.t.length) }; };
    const cuts = [0];
    if (p.kind !== 'figure' && p.kind !== 'table') {
      const re = /[.?!](?=\s+(?:[A-Z(\\`"']|\$))/g; let m;
      while ((m = re.exec(joined))) { if (m[0] === '.' && EN_ABBREV.test(joined.slice(Math.max(0, m.index - 8), m.index))) continue; cuts.push(m.index + 1); }
    }
    cuts.push(joined.length);
    for (let c = 0; c < cuts.length - 1; c++) {
      let a = cuts[c], b = cuts[c + 1]; while (a < b && /\s/.test(joined[a])) a++;
      const t = plainTex(joined.slice(a, b)); if (!t || t.length < 2) continue;
      const A = pos(a), B = pos(b);
      sents.push({ i: sents.length, para: p.idx, line: A.line, from: A.ch, line2: B.line, to: B.ch, kind: p.kind === 'figure' || p.kind === 'table' ? 'caption' : 'text', text: t, head: p.head, label: p.label || null });
    }
  }
  const addRow = (f, line, t, col) => { const r = f.rows; if (!t.trim()) { if (r.buf) r.buf += ' '; return; } if (!r.at) r.at = { line, ch: col + (t.length - t.trimStart().length) }; r.buf += (r.buf ? ' ' : '') + t.trim(); };
  const flushRow = (f, line, ch) => {
    const r = f.rows; if (!r.buf) { r.at = null; return; }
    const t = plainTex(r.buf.replace(/\\multi(?:row|column)\{[^}]*\}\{[^}]*\}/g, '').replace(/(^|[^\\])&/g, '$1 | ')).replace(/^\|\s*|\s*\|$/g, '');
    if (/[A-Za-z0-9]/.test(t)) { sents.push({ i: sents.length, para: r.idx, line: r.at.line, from: r.at.ch, line2: line, to: ch, kind: 'row', text: t, head, label: f.label }); r.n++; }
    r.buf = ''; r.at = null;
  };
  const endRows = (f) => { const p = paras[f.rows.idx]; const rs = sents.filter((q) => q.para === p.idx); p.end = rs.length ? rs[rs.length - 1].line2 : p.start; p.show = rs.map((q) => q.text).join(' / ').slice(0, 600); p.text = p.show; f.rows = null; };
  for (let i = i0 >= 0 ? i0 + 1 : 0; i < (i1 >= 0 ? i1 : lines.length); i++) {
    const raw = texComment(lines[i]), s = raw.trim();
    if (skip) { if (new RegExp('\\\\end\\{' + skip.replace('*', '\\*') + '\\}').test(s)) skip = null; continue; }
    if (float) {
      // a table inside a float: each row (ending in \\) is a sentence of kind 'row', in a paragraph of kind 'rows'
      if (float.rows) {
        if (/\\end\{tabular/.test(s)) { flushRow(float, i, raw.indexOf('\\end')); endRows(float); continue; }
        const L = raw.replace(/\\(toprule|midrule|bottomrule|hline|cline\{[^}]*\}|cmidrule(\([^)]*\))?\{[^}]*\}|addlinespace(\[[^\]]*\])?)/g, (m) => ' '.repeat(m.length));
        let pos = 0, k;
        while ((k = L.indexOf('\\\\', pos)) >= 0) { addRow(float, i, L.slice(pos, k), pos); flushRow(float, i, k); pos = k + 2; }
        addRow(float, i, L.slice(pos), pos);
        continue;
      }
      if (/\\begin\{tabular/.test(s)) { close(); float.rows = { idx: paras.length, start: i, buf: '', at: null, n: 0 }; paras.push({ idx: paras.length, kind: 'rows', start: i, end: i, head, text: '', show: '', label: float.label }); continue; }
      // a float: its \caption (possibly over lines) is the paragraph; its \label names it
      const lab = /\\label\{([^}]*)\}/.exec(s); if (lab && cur && cur.kind === float.kind) cur.label = lab[1]; else if (lab) float.label = lab[1];
      const ci = raw.indexOf('\\caption');
      if (ci >= 0) {
        const bi = raw.indexOf('{', ci); let seg = raw.slice(bi), k = i;
        let [content] = texBrace(lines.slice(i).map(texComment).join('\n').slice(raw.length - seg.length), 0);
        open(float.kind, i); cur.label = float.label; cur.caption = plainTex(content);
        const parts = content.split('\n'); let col = bi + 1;
        parts.forEach((t, j) => { cur.segs.push({ line: i + j, col: j ? 0 : col, t }); });
        k = i + parts.length - 1; close(); i = k; if (float.bare) float = null; continue;
      }
      if (new RegExp('\\\\end\\{' + float.env.replace('*', '\\*') + '\\}').test(s)) {
        // the float's \label names its caption and its rows
        if (float.label) for (const p of paras) if (p.start >= float.line) { p.label = float.label; for (const q of sents) if (q.para === p.idx) q.label = float.label; }
        float = null;
      }
      continue;
    }
    if (!s) { close(); continue; }
    const be = /^\\begin\{([^}]*)\}/.exec(s);
    if (be && TEX_SKIP_ENV.test(be[1])) { close(); if (!new RegExp('\\\\end\\{' + be[1].replace('*', '\\*') + '\\}').test(s)) skip = be[1]; continue; }
    if (be && be[1] === 'abstract') { close(); heads.length = 0; head = 'Abstract'; continue; }
    if (be && TEX_FLOAT_ENV.test(be[1])) { close(); float = { env: be[1], kind: /table/.test(be[1]) ? 'table' : 'figure', line: i, label: null }; continue; }
    if (/^\\\[/.test(s)) { close(); if (!/\\\]/.test(s)) skip = ']'; continue; }
    // definitions (\newcommand, \renewenvironment, \def, …) are not text, even when their body spans braces
    if (/^\\(re)?new(command|environment)\*?|^\\def\\|^\\(let|setlength|addtolength|setcounter|DeclareMathOperator)\b/.test(s)) {
      close();
      // skip until its braces close (the body may run over many lines)
      let depth = 0, k = i;
      for (; k < lines.length; k++) { const t = texComment(lines[k]); for (let c = 0; c < t.length; c++) { if (t[c] === '\\') { c++; continue; } if (t[c] === '{') depth++; else if (t[c] === '}') depth--; } if (depth <= 0 && k > i - 1 && /[}\]]\s*$/.test(t.trim() || '}')) break; }
      i = k; continue;
    }
    // a \caption outside a figure environment (the environment is in another file that \inputs this one)
    if (/^\\caption\b/.test(s)) { close(); float = { env: null, kind: 'figure', line: i, label: null, bare: true }; i--; continue; }
    const hm = TEX_HEAD.exec(s);
    if (hm) {
      close();
      const lvl = ['part', 'chapter', 'section', 'subsection', 'subsubsection', 'paragraph'].indexOf(hm[1]);
      const [title, endAt] = texBrace(s, s.indexOf('{', hm[0].length - 1));
      heads.length = Math.max(0, lvl - 1); heads[lvl - 1] = plainTex(title); head = heads.filter(Boolean).slice(-2).join(' · ');
      const rest = s.slice(endAt + 1).replace(/^\s*\\label\{[^}]*\}\s*/, '');
      if (hm[1] === 'paragraph' && rest) { open('para', i); cur.segs.push({ line: i, col: raw.length - raw.trimStart().length + (s.length - rest.length), t: rest }); }
      continue;
    }
    const item = /^\\item(?:\[[^\]]*\])?(?:\\label(?:\[[^\]]*\])?\{[^}]*\})?\s*/.exec(s);
    if (item) { open('item', i); const t = s.slice(item[0].length); if (t) cur.segs.push({ line: i, col: raw.indexOf(s) + item[0].length, t }); continue; }
    // command-only lines (\label, \input, \begin{itemize}, \maketitle, …) are not text
    if (/^\\(begin|end)\{/.test(s) || /^(\\[a-zA-Z@]+\*?(\[[^\]]*\])?(\{[^}]*\})*\s*)+$/.test(s) || /^\\\]/.test(s)) {
      if (/^\\(begin|end)\{/.test(s)) close();
      // a \label right after a caption names that figure
      const lab = /^\\label\{([^}]*)\}/.exec(s), last = paras[paras.length - 1];
      if (lab && last && (last.kind === 'figure' || last.kind === 'table') && !last.label && last.end >= i - 2) { last.label = lab[1]; for (const q of sents) if (q.para === last.idx) { q.label = lab[1]; q.kind = 'caption'; } if (/^tab:/.test(lab[1])) last.kind = 'table'; }
      continue;
    }
    if (!cur) open('para', i);
    cur.segs.push({ line: i, col: raw.length - raw.trimStart().length, t: s });
  }
  close();
  for (const p of paras) delete p.segs;
  return { paras, sents };
}
// \input / \include files of a main .tex, in order (paths relative to its folder, .tex added)
function texInputs(text) {
  const out = []; let on = !/\\begin\{document\}/.test(text);
  for (const l of text.split('\n')) {
    const s = texComment(l);
    if (/\\begin\{document\}/.test(s)) on = true;
    if (!on) continue;
    for (const m of s.matchAll(/\\(?:input|include)\{([^}]*)\}/g)) out.push(/\.tex$/.test(m[1]) ? m[1] : m[1] + '.tex');
  }
  return out;
}
// Names shown for relations (2026-11-27): the stored keys (REL, REL_BACK) stay Korean; what is shown is English,
// for notes and papers alike (2026-12-11). REL_KO holds the Korean names shown before, still accepted as input.
const REL_KO = { 풀어씀: '부연', 요지: '요지', 이유: '이유', 결론: '결론', 근거: '근거', 주장: '주장', 예시: '예시', 설명: '일반 진술', 대조: '대조', 이어서: '다음', '앞 내용': '앞', 회수: '응답', 예고: '제기', 정리: '요약', 바탕: '세부' };
const REL_EN = { 풀어씀: 'elaborates', 요지: 'main point', 이유: 'reason', 결론: 'conclusion', 근거: 'evidence', 주장: 'claim', 예시: 'example', 설명: 'general claim', 대조: 'contrast', 이어서: 'next', '앞 내용': 'previous', 회수: 'answers', 예고: 'raises', 정리: 'summarizes', 바탕: 'detail' };
const relLabel = (t) => REL_EN[t] || t;
// names accepted when writing links: stored keys, shown names (English, and the earlier Korean ones), and the earlier English names
const REL_FROM_EN = Object.assign(
  Object.fromEntries(Object.entries(REL_EN).filter(([k]) => REL.includes(k)).map(([k, v]) => [v, k])),
  Object.fromEntries(Object.entries(REL_KO).filter(([k]) => REL.includes(k)).map(([k, v]) => [v, k])),
  { continues: '이어서', 'pays off': '회수', 'sums up': '정리', 풀어씀: '풀어씀', 이어서: '이어서', 회수: '회수', 정리: '정리' });

// ---------- proof: what supports a claim, followed to the end ----------
// A sentence is supported by the sentences that are its evidence, answers, elaborations, reasons or examples; a
// sentence that summarizes others is supported by what it sums up. A claim is a text sentence in a paragraph whose
// role is claim or summary;
// a claim with no support is unproven.
const SUPPORT = new Set(['근거', '회수', '풀어씀', '이유', '예시']);
const CLAIM_ROLES = new Set(['주장', '정리']);
// supporters of sentence i from one file's edges: [{ j, type }] (type = what j is to i)
function supportersIn(edges, i) {
  const out = [];
  for (const e of edges) {
    if (e.b === i && SUPPORT.has(e.type)) out.push({ j: e.a, type: e.type, why: e.why || '' });
    else if (e.a === i && e.type === '정리') out.push({ j: e.b, type: '바탕', why: e.why || '' });
  }
  return out;
}
// planned supporters of sentence i (open slots that will be its evidence, answer, elaboration …): keyed 'slot:<file>#<id>'
function plannedSupporters(planned, i, fileKey) {
  return planned.filter((x) => x.s === i && !x.out && SUPPORT.has(x.type)).map((x) => ({ key: 'slot:' + (x.file || fileKey) + '#' + x.slot, type: x.type, why: x.why || (x.info && x.info.desc) || '', planned: true, info: x.info }));
}
// the proof tree under a root: next(key) -> [{ key, type, why }]; breadth first, each sentence once
function proofTree(root, next, maxDepth = 4, maxNodes = 40) {
  const seen = new Set([root]), out = [], queue = [{ key: root, depth: 0 }];
  while (queue.length && out.length < maxNodes) {
    const cur = queue.shift(); if (cur.depth >= maxDepth || cur.planned) continue;
    for (const x of next(cur.key) || []) {
      if (seen.has(x.key)) continue; seen.add(x.key);
      const node = { key: x.key, parent: cur.key, depth: cur.depth + 1, type: x.type, why: x.why || '', planned: !!x.planned, info: x.info || null };
      out.push(node); queue.push(node); if (out.length >= maxNodes) break;
    }
  }
  return out;
}
// a claim's state from its proof tree: proven (reaches evidence or an example), spelled out only (elaborations,
// answers, reasons but no
// evidence), or unsupported; and the evidence sentences at its end
const EVIDENCE_TYPES = new Set(['근거', '예시']);
// a claim that cites a source ([n], \cite) is backed from outside the document: cited
// also an inline identifier (arXiv:…, doi:…, a URL), as notes in this vault cite (2026-12-03)
const CITES = /\[\d+(?:\s*[,–-]\s*\d+)*\]|\[cite\]|arXiv:\s*\d{4}\.\d{4,5}|doi:\s*10\.\d|https?:\/\/\S/i;
function claimStatus(tree, text) {
  const ev = tree.filter((n) => EVIDENCE_TYPES.has(n.type) && !n.planned), pl = tree.filter((n) => n.planned && EVIDENCE_TYPES.has(n.type));
  return { state: ev.length ? '증명됨' : text && CITES.test(text) ? '인용 근거' : pl.length ? '근거 예정' : tree.length ? '근거 없이 풀어씀' : '근거 없음', evidence: ev, planned: tree.filter((n) => n.planned) };
}
// all claims of a document (by paragraph role claim or summary)
function claimsOf(sents, paras, rec) {
  const L = linkIntents(paras, rec, null);
  return sents.filter((q) => q.kind === 'text' && L.byPara.has(q.para) && CLAIM_ROLES.has(L.byPara.get(q.para).role));
}
// claims (by paragraph role) that nothing supports
function unprovedClaims(sents, paras, rec, hasSupport) {
  const L = linkIntents(paras, rec, null), out = [];
  for (const q of sents) {
    if (q.kind !== 'text') continue;
    const x = L.byPara.get(q.para); if (!x || !CLAIM_ROLES.has(x.role)) continue;
    if (!hasSupport(q.i) && !CITES.test(q.text)) out.push(q);
  }
  return out;
}

// ---------- claims by kind (2026-12-01) ----------
// Not every claim needs evidence: what a claim must stand on depends on its kind (Toulmin). A fact needs evidence,
// an example or a citation; a judgment needs a reason or the paragraphs it sums up; a hypothesis needs its rejection
// condition; a question needs a sentence that answers it; a goal needs the problem it answers; a premise or
// definition needs nothing but to be named as one. The kinds are stored in Korean (CLAIM_KINDS); LABEL names them.
const CLAIM_KINDS = ['사실', '판단', '가설', '질문', '목표', '전제'];
// English names shown for values that stay Korean: paragraph roles, claim kinds and slot states are stored in the
// records (2026-12-11: only what is shown changes); claim and proof states are compared across the code.
const LABEL = {
  배경: 'background', 문제: 'problem', 주장: 'claim', 근거: 'evidence', 정의: 'definition', 방법: 'method', 계획: 'plan', 전환: 'transition', 정리: 'summary',
  사실: 'fact', 판단: 'judgment', 가설: 'hypothesis', 질문: 'question', 목표: 'goal', 전제: 'premise',
  갖춤: 'backed', 예정: 'planned', 부족: 'unsupported',
  증명됨: 'proven', '인용 근거': 'cited', '근거 예정': 'evidence planned', '근거 없이 풀어씀': 'elaborated only', '근거 없음': 'no evidence',
  있음: 'done', '실행 중': 'running', 미착수: 'not started', '결정 대기': 'awaiting decision', 채움: 'filled',
  // PDF review comment types (rec.reviews[].type, stored in Korean)
  메모: 'note', 글상자: 'text box', 강조: 'highlight', 밑줄: 'underline', 취소선: 'strike-out', 물결: 'squiggly',
};
const enLabel = (s) => (s && LABEL[s]) || s;
// input: a stored value or its English name -> the stored value (role, claim kind, slot state)
const fromLabel = (s, keys) => (s == null ? s : keys.find((k) => k === s || LABEL[k] === String(s).trim().toLowerCase()) || s);
const SLOT_STATES = ['있음', '실행 중', '미착수', '결정 대기'];
// the callout a paragraph sits in: { kind, start } of the `> [!kind]` it continues, or null
function calloutOf(paras, pi) {
  for (let k = pi; k >= 0; k--) {
    const t = paras[k].text || '';
    const m = /^\s*>\s*\[!(\w+)\]/m.exec(t);
    if (m) return { kind: m[1].toLowerCase(), start: k };
    if (!/^\s*>/.test(t)) return null;
    if (k > 0 && paras[k - 1].end < paras[k].start - 1 && !/^\s*>/.test(paras[k - 1].text || '')) return null;
  }
  return null;
}
// a paragraph's claim kind: the intent record's `claim` wins; then the box it sits in; then its role (summary → judgment)
function claimKindOf(paras, x, pi) {
  const k = x && x.entry && x.entry.claim;
  if (k && CLAIM_KINDS.includes(k)) return k;
  if (k === '정의') return '전제';
  const c = calloutOf(paras, pi);
  if (c && c.kind === 'hypothesis') return '가설';
  if (c && c.kind === 'rq') return '질문';
  if (c && c.kind === 'definition') return '전제';
  // a plain box (premise, limits, the biggest problem) states a judgment
  if (x && CLAIM_ROLES.has(x.role)) return x.role === '정리' || (c && c.kind === 'box') ? '판단' : '사실';
  return null;
}
// every claim of a document with its kind and whether it has what that kind needs.
// edges: the document's sentence links ({a, b, type}: a is <type> of b); treeOf(i): the proof tree of sentence i.
// A box (> [!box], [!hypothesis], [!rq] …) is one claim (its sentences pooled), shown at its first sentence.
// ext (optional): links to other notes' paragraphs; one that is evidence, an example … of a claim backs it like a citation
function claimReport(sents, paras, rec, edges, treeOf, ext) {
  const L = linkIntents(paras, rec, null), groups = new Map();
  for (const q of sents) {
    if (q.kind !== 'text' && q.kind !== 'caption') continue;
    const x = L.byPara.get(q.para), kind = claimKindOf(paras, x, q.para);
    if (!kind || (q.kind === 'caption' && !['가설', '질문', '전제'].includes(kind))) continue;
    const c = calloutOf(paras, q.para);  // a box is one claim: its title and its sentences pooled
    const gk = c ? 'box' + c.start : 's' + q.i;
    if (!groups.has(gk)) groups.set(gk, { q, kind, ids: [] });
    groups.get(gk).ids.push(q.i);
  }
  const out = [];
  for (const { q, kind, ids } of groups.values()) {
    const has = new Set(ids);
    const into = (types) => edges.some((e) => has.has(e.b) && !has.has(e.a) && types.includes(e.type));
    const from = (types) => edges.some((e) => has.has(e.a) && !has.has(e.b) && types.includes(e.type));
    const near = (re) => edges.some((e) => (has.has(e.a) && !has.has(e.b) && sents[e.b] && re.test(sents[e.b].text)) || (has.has(e.b) && !has.has(e.a) && sents[e.a] && re.test(sents[e.a].text)));
    const text = ids.map((i) => sents[i].text).join(' ');
    // a box with an id ({#hyp:main}) is also reached by the sentences that cite it (@hyp:main)
    const c0 = calloutOf(paras, q.para), bid = c0 && /\{#([a-z]+:[^}\s]+)\}/.exec(paras[c0.start].text || '');
    const citing = bid ? sents.filter((z) => !has.has(z.i) && z.text.includes('@' + bid[1])) : [];
    const tree = ids.flatMap((i) => treeOf(i));
    const base = claimStatus(tree, text);
    const outside = (ext || []).some((x) => has.has(x.s) && !x.out && SUPPORT.has(x.type) && x.p);
    const cited = CITES.test(text) || outside, ev = base.evidence.length > 0, plan = base.planned.some((n) => EVIDENCE_TYPES.has(n.type));
    let state = '부족', note = '';
    if (kind === '전제') { state = '전제'; note = 'set as a premise or definition'; }
    else if (kind === '사실') {
      if (ev || cited) { state = '갖춤'; note = ev ? 'evidence' : outside && !CITES.test(text) ? 'evidence in another note' : 'citation'; }
      else if (plan) { state = '예정'; note = 'evidence slot'; }
      else note = tree.length ? 'fact claim only elaborated, without evidence or a citation' : 'fact claim without evidence or a citation';
    } else if (kind === '판단') {
      if (into(['이유', '근거', '예시']) || from(['정리']) || cited || ev) { state = '갖춤'; note = from(['정리']) ? 'sums up its basis' : into(['이유']) ? 'reason' : 'evidence'; }
      else if (plan) { state = '예정'; note = 'evidence slot'; }
      else note = 'judgment without a reason or what it sums up';
    } else if (kind === '가설') {
      if (/기각|반증/.test(text) || near(/기각|반증|판정/) || citing.some((z) => /기각|반증|판정/.test(z.text))) { state = '갖춤'; note = 'rejection condition'; }
      else note = 'hypothesis not linked to a rejection condition';
    } else if (kind === '질문') {
      if (into(['회수']) || citing.some((z) => /답/.test(z.text))) { state = '갖춤'; note = 'answering sentence'; }
      else note = 'no sentence answers the question';
    } else if (kind === '목표') {
      if (from(['회수']) || into(['이유'])) { state = '갖춤'; note = from(['회수']) ? 'problem it answers' : 'reason'; }
      else note = 'goal not linked to the problem it answers';
    }
    out.push({ q, kind, ids, tree, st: { state, note, evidence: base.evidence, planned: base.planned } });
  }
  return out;
}

// ---------- record lint (2026-12-03) ----------
// Records are written by agents and nothing else checks them; the panel, the proof chain and the claim check all
// trust them. lintRecord finds records that cannot be right as written (report only):
//   loop: sentences that support each other in a loop (A evidence of B, B elaborates A)
//   direction: an answer placed before what it answers (more than 3 sentences ahead: a goal right above its
//         problem is a layout, not a reversal); a "next" placed before the sentence it follows
//   duplicate: two links on the same pair of sentences (one direction kept, the other dropped silently)
//   no reason: a link without its `why`
//   doubtful evidence: an evidence link whose sentence has no source, number, table, figure or link of its own
//         (maybe an elaboration or a reason)
const LINT_NAME = { cycle: 'loop', order: 'direction', dup: 'duplicate', nowhy: 'no reason', weakev: 'doubtful evidence' };
const OWN_SOURCE = /(?<!\\)\[\d+|\\cite|@(?:tab|fig|hyp|eq|rq|def|box):|\[\[|(?:표|그림|Table|Fig\.?|Figure)\s*\d|\d|`초록`|\([^)]*(?:카드|조사|위키|검색|보고서|분석|arXiv|doi|외|et al)[^)]*\)/;
function lintRecord(sents, R, rec) {
  const out = [], edges = R.edges || [];
  // loop: support graph i -> its supporters; a back edge in DFS closes a loop
  const sup = new Map();
  for (const q of sents) sup.set(q.i, supportersIn(edges, q.i).map((x) => x.j));
  const color = new Map(), stack = [], seen = new Set();
  const dfs = (u) => {
    color.set(u, 1); stack.push(u);
    for (const v of sup.get(u) || []) {
      if (color.get(v) === 1) { const loop = stack.slice(stack.indexOf(v)); const k = [...loop].sort((x, y) => x - y).join(','); if (!seen.has(k)) { seen.add(k); out.push({ rule: 'cycle', s: loop, msg: `${loop.length} sentences support each other in a loop: keep one direction (a reason for a judgment, evidence for a fact; drop the answer or elaboration)` }); } }
      else if (!color.get(v)) dfs(v);
    }
    stack.pop(); color.set(u, 2);
  };
  for (const q of sents) if (!color.get(q.i)) dfs(q.i);
  const pos = (i) => sents[i] ? sents[i].line * 10000 + sents[i].from : i;
  for (const e of edges) {
    if (e.type === '회수' && pos(e.a) < pos(e.b) && e.b - e.a > 3) out.push({ rule: 'order', s: [e.a, e.b], msg: 'the answer comes before what raises it: the direction may be reversed, or it is an elaboration or summary' });
    if (e.type === '이어서' && pos(e.a) < pos(e.b)) out.push({ rule: 'order', s: [e.a, e.b], msg: 'a "next" sentence comes before the sentence it follows' });
  }
  const pair = new Map();
  for (const e of edges) { const k = Math.min(e.a, e.b) + ':' + Math.max(e.a, e.b); if (!pair.has(k)) pair.set(k, []); pair.get(k).push(e); }
  for (const list of pair.values()) if (list.length > 1 && !(list.length === 2 && list.every((e) => SUPPORT.has(e.type) || e.type === '정리')))
    out.push({ rule: 'dup', s: [list[0].a, list[0].b], msg: `${list.length} links on the same two sentences (${list.map((e) => relLabel(e.type)).join(', ')})` });
  // same direction twice: recordedRelations keeps the first and drops the rest
  const raw = new Map();
  for (const l of (rec && rec.links) || []) if (l.a && l.b && l.a.h && l.b.h && !l.a.note && !l.b.note && !l.a.file && !l.b.file) { const k = l.a.h + ':' + l.b.h; raw.set(k, (raw.get(k) || []).concat(l.type)); }
  for (const [k, types] of raw) if (types.length > 1) {
    const [ha, hb] = k.split(':'), A = sents.find((q) => fnv(q.text) === ha), B = sents.find((q) => fnv(q.text) === hb);
    if (A && B) out.push({ rule: 'dup', s: [A.i, B.i], msg: `${types.length} links in the same direction, only ${relLabel(types[0])} is used (${types.map(relLabel).join(', ')})` });
  }
  const nowhy = edges.filter((e) => !e.why);
  for (const e of nowhy) out.push({ rule: 'nowhy', s: [e.a, e.b], msg: `${relLabel(e.type)} link without a reason` });
  for (const x of (R.ext || []).concat(R.xf || [])) if (!x.why) out.push({ rule: 'nowhy', s: [x.s], msg: `${relLabel(x.type)} link to another ${x.note ? 'note' : 'file'} without a reason` });
  const outside = new Set((R.ext || []).concat(R.xf || []).filter((x) => !x.out).map((x) => x.s));
  for (const e of edges) {
    if (e.type !== '근거') continue;
    const q = sents[e.a]; if (!q || q.kind !== 'text' || outside.has(q.i) || OWN_SOURCE.test(q.text)) continue;
    if (supportersIn(edges, q.i).length) continue;  // it is supported itself (evidence, example, reason, or what it sums up)
    out.push({ rule: 'weakev', s: [e.a, e.b], msg: 'sentence recorded as evidence has no source, number, table or figure: maybe an elaboration or a reason' });
  }
  return out;
}
// ---------- claim coverage by section (2026-12-03) ----------
// rows: claimReport output (paras: the document's paragraphs, for their `##` section). Per top section (## heading): claims by state, and how many reach evidence (evidence or example)
// down the proof chain. `front`: the claims of the opening sections (abstract, introduction, overview, need, else the first section
// with claims), the ones a reader meets first, each with whether its chain reaches evidence.
const FRONT = /초록|요약|abstract|서론|introduction|개요|필요성|배경/i;
function coverage(rows, paras) {
  const secOf = (q) => ((paras && paras[q.para] && paras[q.para].top) || (q.head || '').split(' · ')[0] || '(top)').replace(/^#+\s*/, '');
  const by = new Map();
  for (const r of rows) {
    const k = secOf(r.q); if (!by.has(k)) by.set(k, { sec: k, n: 0, 갖춤: 0, 예정: 0, 부족: 0, 전제: 0, reach: 0, rows: [] });
    const b = by.get(k); b.n++; b[r.st.state] = (b[r.st.state] || 0) + 1; if (r.st.evidence.length) b.reach++; b.rows.push(r);
  }
  const secs = [...by.values()];
  let frontSecs = secs.filter((b) => FRONT.test(b.sec));
  if (!frontSecs.length && secs.length) frontSecs = [secs[0]];
  const front = frontSecs.flatMap((b) => b.rows).filter((r) => r.st.state !== '전제');
  const total = { n: rows.length, ok: rows.filter((r) => r.st.state === '갖춤').length, weak: rows.filter((r) => r.st.state === '부족').length, reach: rows.filter((r) => r.st.evidence.length).length };
  return { secs, front, frontSecs: frontSecs.map((b) => b.sec), total };
}

// The local server's answer -> sims(i) for sentenceRelations
function simsFrom(r) {
  if (!r || !r.nb) return null;
  const strong = Math.max(r.p99 || 1, 0), good = r.p95 || 1;
  return (i) => (r.nb[i] || []).map(([j, sim]) => ({ j, sim, strong: sim >= strong, good: sim >= good }));
}
const sentenceAt = (sents, line, ch) => sents.find((s) => s.line === line && ch >= s.from && ch <= s.to) || sents.find((s) => s.line === line) || null;

const ROLE_NAME = { definition: 'definition', question: 'question', falsifier: 'falsifier', need: 'needed conclusion', evidence: 'evidence', hypothesis: 'hypothesis', plan: 'plan', metric: 'metric', contribution: 'novelty', heading: 'heading', statement: 'statement' };
const EDGE_NAME = { uses: 'uses', addresses: 'addresses', falsifies: 'falsifies', supports: 'supports', cites: 'cites', refers: 'refers to', evidence: 'evidence', relates: 'relates' };

// What a line leans on, and what leans on it.
function context(a, line) {
  const u = a.units.find((x) => x.line === line);
  const dedupe = (list, key) => { const seen = new Set(); return list.filter((e) => { const k = key(e); if (seen.has(k)) return false; seen.add(k); return true; }); };
  const dependsOn = dedupe(a.rel.out.get(line) || [], (e) => e.type + ':' + e.to + ':' + e.item);
  let dependents = [...(a.rel.into.get(line) || [])];
  dependents = dedupe(dependents, (e) => e.type + ':' + e.from);
  const defines = [...a.defs].filter(([, d]) => d === line).map(([id]) => id);
  return { line, text: u ? u.text : null, role: a.rel.role.get(line) || null, defines, dependsOn, dependents };
}


// ---------- before PDF export (2026-12-03) ----------
// What will look wrong or unfinished in the PDF, from the note text (and its record's open slots). Each item:
// { line (0-based), group: 'broken' | 'unfinished' | 'check', kind, msg }. Line numbers of the whole note, frontmatter included.
const EXPORT_GROUPS = ['broken', 'unfinished', 'check'];
function exportCheck(text, rec) {
  const lines = text.split('\n'), out = [];
  const add = (line, group, kind, msg) => out.push({ line, group, kind, msg });
  // skip frontmatter and fenced code
  const skip = new Set();
  let k0 = 0;
  if (lines[0] === '---') { for (let k = 1; k < lines.length; k++) { if (lines[k] === '---') { for (let j = 0; j <= k; j++) skip.add(j); k0 = k + 1; break; } } }
  let fence = false;
  lines.forEach((l, k) => { if (/^\s*(```|~~~)/.test(l)) { fence = !fence; skip.add(k); } else if (fence) skip.add(k); });
  // review-memo sections (and track_skip) are not part of the document: nothing in them is checked
  const extra = fmSkip(lines);
  let memo = 0;
  lines.forEach((l, k) => { if (skip.has(k)) return; const h = /^(#{1,6})\s+(.*)$/.exec(l); if (h) memo = skipName(h[2], extra) ? h[1].length : (memo && h[1].length > memo ? memo : 0); if (memo) skip.add(k); });
  const body = (k) => !skip.has(k);
  const strip = (l) => l.replace(/`[^`]*`/g, '').replace(/%%[^%]*%%/g, '');
  // the reference list: lines after the last References-type heading
  let refHead = -1;
  lines.forEach((l, k) => { if (body(k) && /^#{1,6}\s+.*(references|bibliography|참고문헌|출처)\s*$/i.test(l)) refHead = k; });
  const isRefLine = (k) => refHead >= 0 && k > refHead;
  // labels defined ({#tab:x}) and used (@tab:x)
  const defined = new Set();
  lines.forEach((l, k) => { if (!body(k)) return; for (const m of l.matchAll(/\{#((?:tab|fig|hyp|box|def|rq|eq):[^}\s]+)\}/g)) defined.add(m[1]); });
  // reference entries [n] under the reference heading, and citations [n] in the text
  const entries = new Map(), cited = new Map();
  lines.forEach((l, k) => {
    if (!body(k)) return;
    const t = strip(l);
    if (isRefLine(k)) { const m = /^\s*(?:[-*+]\s+|\d+\.\s+)?\\?\[(\d+)\\?\]/.exec(t); if (m) entries.set(Number(m[1]), k); return; }
    for (const m of t.matchAll(/(?<![\\!\]])\[(\d+(?:\s*[,–-]\s*\d+)*)\](?!\()/g)) {
      for (const part of m[1].split(',')) { const r = part.trim().split(/\s*[–-]\s*/).map(Number); const [a, b] = r.length === 2 ? r : [r[0], r[0]]; for (let n = a; n <= b && n - a < 200; n++) if (!cited.has(n)) cited.set(n, k); }
    }
  });
  let firstH2 = lines.findIndex((l, k) => body(k) && /^##\s/.test(l));
  let figureCallouts = 0;
  lines.forEach((l, k) => {
    if (!body(k)) return;
    const t = strip(l);
    // broken
    for (const m of t.matchAll(/(?<![\w@])@((?:tab|fig|hyp|box|def|rq|eq):[^\s.,;:)\]}]+?)(?=[\s.,;:)\]}]|[가-힣]|$)/g)) {
      const id = m[1]; let ok = defined.has(id);
      if (!ok) for (const d of defined) if (id.startsWith(d)) { ok = true; break; }   // a Korean particle glued to the id
      if (!ok) add(k, 'broken', 'reference', `@${id}: no table, figure, box or equation has this name, so the PDF prints the raw text in red`);
    }
    if (isRefLine(k) && /^\s*[-*+]\s+\[\d+\]/.test(l)) add(k, 'broken', 'references', '`- [n]` turns into a checkbox: write `\\[n\\]`');
    if (/^\s*(표|Table|Tab\.|그림|Figure|Fig\.)\s*\d+\s*[.:：]/.test(t)) add(k, 'broken', 'caption', 'hand-written number: printed twice with the PDF numbering (write `표: title`)');
    if (/^\s*(표|Table|Tab\.)\s*[:：]\s*\S/.test(t)) {
      let j = k + 1; while (j < lines.length && !lines[j].trim()) j++;
      if (!/^\s*\|/.test(lines[j] || '')) add(k, 'broken', 'caption', 'no table under the table caption (leave one blank line between caption and table)');
    }
    // unfinished
    if (/^\s*>\s*\[!figure\]/i.test(l)) { figureCallouts++; add(k, 'unfinished', 'figure placeholder', 'figure not drawn yet: ' + l.replace(/^\s*>\s*\[!figure\]\s*/i, '').slice(0, 50)); }
    if (/\\todo|\bTODO\b|작성 예정|\bTBD\b|\?\?\?/.test(t)) add(k, 'unfinished', 'to write', t.trim().slice(0, 60));
    // check
    if (/(?<!!)\[\[[^\]]+\]\]/.test(t)) add(k, 'check', 'wiki link', 'note link does not open in a PDF (plain text for a shared copy)');
    if (isRefLine(k) && /(?<!\]\()https?:\/\/\S+/.test(t.replace(/\[[^\]]*\]\([^)]*\)/g, ''))) add(k, 'check', 'references', 'bare URL: write `[author, title, venue, year](URL)`');
    if (/^\s*\|/.test(t) && !/^\s*\|/.test(lines[k - 1] || '') && k > firstH2 && firstH2 >= 0 && !/!\[\[[^\]]+\.(png|jpe?g|gif|svg|webp)/i.test(lines.slice(k, k + 4).join(' '))) {
      let j = k - 1; while (j >= 0 && !lines[j].trim()) j--;
      if (!/^\s*(표|Table|Tab\.)\s*\d*\s*[.:：]/.test(lines[j] || '')) add(k, 'check', 'table', 'body table without a caption: printed without a number');
    }
  });
  for (const [n, k] of cited) if (refHead >= 0 && !entries.has(n)) add(k, 'broken', 'citation', `[${n}]: no entry ${n} in the references`);
  if (refHead < 0 && cited.size) { const [n, k] = [...cited][0]; add(k, 'broken', 'citation', `citation numbers such as [${n}] but no references section`); }
  for (const [n, k] of entries) if (!cited.has(n)) add(k, 'check', 'references', `entry ${n} is never cited in the text`);
  if (refHead >= 0) { let j = refHead - 1; while (j >= 0 && !lines[j].trim()) j--; if ((lines[j] || '').trim() !== '---') add(refHead, 'check', 'references', 'no `---` above the references (PDF page break and rule)'); }
  for (const z of (rec && rec.slots) || []) if (!z.fill) add(Math.max(0, (z.line || 1) - 1), 'unfinished', 'slot', `slot ${z.id} [${enLabel(z.state || '미착수')}] ${z.desc || ''}`.slice(0, 80));
  out.sort((a, b) => EXPORT_GROUPS.indexOf(a.group) - EXPORT_GROUPS.indexOf(b.group) || a.line - b.line);
  return out;
}


// ---------- review comments from a PDF (2026-12-03) ----------
// rec.reviews: [{ id, page, type, author, comment, quote, at: sentence anchor, date }]. Each is found again in the
// current text by its sentence anchor; changed = the sentence was rewritten since the comment was imported (revised).
function reviewsFor(sents, rec) {
  return ((rec && rec.reviews) || []).map((r) => { const m = r.at ? resolveSent(sents, r.at) : null; return { r, q: m ? m.s : null, changed: m ? m.changed : false }; });
}

if (typeof module !== 'undefined') module.exports = { reviewsFor, exportCheck, EXPORT_GROUPS, analyze, context, expandRanges, tokenRe, parseTargets, ROLE_NAME, EDGE_NAME, paragraphs, paraAt, anchorOf, resolveAnchor, linkIntents, norm, plain, ROLES, sentences, sentenceRelations, sentenceAt, simsFrom, REL, REL_BACK, sAnchorOf, resolveSent, recordedRelations, extNotes, xfFiles, noteKind, KIND_NAME, texParse, texInputs, plainTex, REL_EN, REL_KO, relLabel, REL_FROM_EN, SUPPORT, CLAIM_ROLES, supportersIn, plannedSupporters, proofTree, unprovedClaims, claimStatus, claimsOf, claimReport, claimKindOf, calloutOf, CLAIM_KINDS, resolveAnchors, citeChecks, citeState, CITE_NAME, CITE_WEAK, lintRecord, LINT_NAME, coverage, LABEL, enLabel, fromLabel, SLOT_STATES };
