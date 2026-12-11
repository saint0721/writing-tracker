#!/usr/bin/env node
'use strict';
// Writing Tracker CLI: the panel's analysis for agents and scripts. Line numbers are 1-based here.
//
//   node wt.js context <note.md> --line N    what line N leans on and what leans on it (read before editing it)
//   node wt.js impact  <note.md> [--since REF] lines changed since a git ref (default HEAD) and what depends on them
//   node wt.js check   <note.md>              coverage status, checks, and intent-record status
//   node wt.js paras   <note.md>              paragraphs (P numbers) with their intent records
//   node wt.js intent  <note.md> --set f.json write intent records (see README "Paragraphs and intent records")
//   node wt.js sents   <note.md>              sentences (S numbers) with their recorded links
//   node wt.js links   <note.md> [--set f.json [--replace]]  show or write sentence links (see README "Recorded sentence links")
//   node wt.js kind    <note.md>              what to record for this note (sentences / paragraphs / sources / nothing)
//   node wt.js proof   <note.md> --s S | --line N  what supports a sentence, followed to the end (across a paper's files)
//   node wt.js slot    <file> [--set f.json]   slots: planned sentences/results ([{id, desc, state, source, line}]); link to { slot } / { file, slot }
//   node wt.js fill    <file> --slot ID --s S   the written sentence S fills slot ID
//   node wt.js holes   <file | main.tex>        slot map: open slots and who waits for them, problems not answered, \\todo places
//   node wt.js claims  <note.md | main.tex>  claim table: each claim, proven / spelled out only / unsupported, and its evidence
//   node wt.js brief   <note.md> [--line N]   before writing: promises to pay off, definitions, paragraphs around N, what leans on it
//   node wt.js gaps    <note.md> [--since REF | --since rec | --all]  after writing: what the records leave open (report only);
//                                             --since rec: only lines changed since the record was last written
//   node wt.js lint    <note.md | folder>    record check: loops, reversed answers, duplicate links, links without a reason,
//                                             evidence links whose sentence has no source (report only); a folder: every record under it;
//                                             --rule loop,direction to show only some rules (rule keys or names)
//   node wt.js cover   <note.md | main.tex>  claim coverage: claims per section by state, how many reach evidence, the opening claims
//   node wt.js argdiff <note.md> [--since REF]  argument diff: claims and links added, removed or changed since REF (default HEAD)
//   node wt.js export  <note.md>              before PDF export: what breaks in the PDF (refs, citations, captions), what is unfinished
//                                             (figure placeholders, TODO, open slots), and what to check (wiki links, bare URLs, claims without support)
//   node wt.js reviews <note.md>              PDF review comments imported in Obsidian: each with its sentence, unchanged / revised (rewritten since)
//   add --json for machine output
//
// Intent records live outside the note, in <vault>/.wt/<note path>.json, anchored by paragraph text.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const yaml = require('js-yaml');
const { analyze, context, ROLE_NAME, EDGE_NAME, paragraphs, paraAt, anchorOf, linkIntents, ROLES, sentences, REL, REL_BACK, sAnchorOf, resolveSent, recordedRelations, extNotes, xfFiles, noteKind, KIND_NAME, resolveAnchor, texParse, REL_EN, REL_KO, REL_FROM_EN, supportersIn, plannedSupporters, proofTree, unprovedClaims, claimStatus, claimsOf, claimReport, citeChecks, citeState, CITE_NAME, texInputs, lintRecord, LINT_NAME, coverage, exportCheck, EXPORT_GROUPS, reviewsFor, enLabel, fromLabel, CLAIM_KINDS, SLOT_STATES } = require('./obsidian-plugin/core.js');
// LaTeX papers are read where they are; their records live in the paper repo's .wt/ (set in main)
let TEX = false;
const VAULT_DEFAULT = path.join(require('os').homedir(), 'Workspace', 'Obsidian');
const relName = (t) => REL_EN[t] || t;
// lint rule names written before 2026-12-11 (Korean), still accepted by --rule
const LINT_KO = { 순환: 'cycle', 방향: 'order', 중복: 'dup', '이유 없음': 'nowhy', '근거 의심': 'weakev' };

function frontmatter(text) {
  const m = /^---\n([\s\S]*?)\n---/.exec(text);
  if (!m) return {};
  try { return yaml.load(m[1]) || {}; } catch (e) { return {}; }
}
function vaultRoot(file) {
  let d = path.dirname(path.resolve(file));
  while (d !== path.dirname(d)) { if (fs.existsSync(path.join(d, '.obsidian'))) return d; d = path.dirname(d); }
  return null;
}
function linkResolver(root) {
  if (!root) return () => null;
  const byName = new Map();
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    if (e.name.startsWith('.')) continue;
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p); else if (e.name.endsWith('.md')) { const k = e.name.slice(0, -3); if (!byName.has(k)) byName.set(k, path.relative(root, p)); }
  } };
  walk(root);
  return (link) => { const base = link.split('/').pop().replace(/\.md$/, ''); return link.includes('/') && fs.existsSync(path.join(root, link + (link.endsWith('.md') ? '' : '.md'))) ? link + (link.endsWith('.md') ? '' : '.md') : byName.get(base) || null; };
}
function load(file, text) {
  text = text != null ? text : fs.readFileSync(file, 'utf8');
  if (TEX) return { text, a: { rows: [], defs: new Map(), units: [], checks: [] } };
  return { text, a: analyze(text, frontmatter(text), linkResolver(vaultRoot(file))) };
}
// ---------- intent records ----------
function gitRoot(file) { try { return execFileSync('git', ['-C', path.dirname(path.resolve(file)), 'rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch (e) { return null; } }
const docRoot = (file) => vaultRoot(file) || gitRoot(file) || path.dirname(path.resolve(file));
const relRoot = (file) => vaultRoot(file) || VAULT_DEFAULT;  // where {note} sides (vault notes) are read
function parseDoc(text) { if (TEX) return texParse(text); const paras = paragraphs(text); return { paras, sents: sentences(text, paras) }; }
const kindOf = (file, text) => (TEX ? 'sent' : noteKind(path.relative(docRoot(file), path.resolve(file)), frontmatter(text)));
function recPath(file) { const root = docRoot(file); return path.join(root, '.wt', path.relative(root, path.resolve(file)) + '.json'); }
function readRec(file) { try { return JSON.parse(fs.readFileSync(recPath(file), 'utf8')); } catch (e) { return { version: 1, paras: [] }; } }
function writeRec(file, rec) { const p = recPath(file); fs.mkdirSync(path.dirname(p), { recursive: true }); try { rec.commit = execFileSync('git', ['-C', path.dirname(path.resolve(file)), 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch (e) {} rec.updated = new Date().toISOString().slice(0, 16); rec.note = path.relative(docRoot(file), path.resolve(file)); fs.writeFileSync(p, JSON.stringify(rec, null, 1) + '\n'); return p; }
function otherParas(file, rec) {
  const root = relRoot(file), m = new Map();
  for (const e of rec.paras || []) for (const t of [...(e.basis || []), ...(e.promises || []).map((q) => q.payoff).filter(Boolean)]) {
    if (t.note && !m.has(t.note)) { try { m.set(t.note, paragraphs(fs.readFileSync(path.join(root, t.note), 'utf8'))); } catch (e2) { m.set(t.note, null); } }
  }
  return m;
}
function intents(file, text) {
  const paras = parseDoc(text).paras, rec = readRec(file);
  return { paras, rec, L: linkIntents(paras, rec, otherParas(file, rec)) };
}
// ---------- sentence links (written by the agent that wrote the text) ----------
function notesParas(file, names) {
  const root = relRoot(file), m = new Map();
  for (const n of names) { try { m.set(n, paragraphs(fs.readFileSync(path.join(root, n), 'utf8'))); } catch (e) { m.set(n, null); } }
  return m;
}
// sentences of other files of the same paper, by path from the repo top
function texSents(file, names) {
  const top = docRoot(file), m = new Map();
  for (const n of names) { try { m.set(n, texParse(fs.readFileSync(path.join(top, n), 'utf8')).sents); } catch (e) { m.set(n, null); } }
  return m;
}
function sentLinks(file, text, rec0) {
  const { paras, sents } = parseDoc(text), rec = rec0 || readRec(file);
  const top = docRoot(file), slotsOf = (rel) => readRec(path.join(top, rel)).slots || [];
  const R = recordedRelations(sents, rec, notesParas(file, extNotes(rec)), TEX ? texSents(file, xfFiles(rec)) : null, slotsOf);
  return { paras, sents, rec, R, inc: TEX ? texIncoming(file, sents) : [] };
}
// links that other files of the same paper make to sentences of this one
function texIncoming(file, sents) {
  const top = docRoot(file), me = path.relative(top, path.resolve(file)), dir = path.join(top, '.wt'), out = [];
  const walk = (d) => { let es = []; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; } for (const e of es) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (e.name.endsWith('.tex.json')) {
    let rec; try { rec = JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e2) { continue; }
    if (rec.note === me) continue;
    let theirs = null;
    for (const l of rec.links || []) for (const [here, there, hereIsA] of [[l.a, l.b, true], [l.b, l.a, false]]) {
      if (!here || here.file !== me || !there || there.file || there.note) continue;
      const r = resolveSent(sents, here.at); if (!r) continue;
      if (!theirs) { try { theirs = texParse(fs.readFileSync(path.join(top, rec.note), 'utf8')).sents; } catch (e3) { theirs = []; } }
      const t = resolveSent(theirs, there);
      out.push({ s: r.s.i, file: rec.note, j: t ? t.s.i : null, q: t ? t.s : null, type: l.type, why: l.why || '', thereIsA: !hereIsA });
    } } } };
  walk(dir);
  return out;
}
// links that other notes' records make to paragraphs of this note
function incoming(file, paras) {
  if (TEX || !vaultRoot(file)) return [];
  const root = vaultRoot(file), me = path.relative(root, path.resolve(file)), dir = path.join(root, '.wt'), out = [];
  const walk = (d) => { let es = []; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; } for (const e of es) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (e.name.endsWith('.json')) {
    let rec; try { rec = JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e2) { continue; }
    for (const l of rec.links || []) for (const [mine, other, out2] of [[l.b, l.a, true], [l.a, l.b, false]]) {
      if (!mine || mine.note !== me || !other || other.note) continue;
      const r = resolveAnchor(paras, mine.at); out.push({ from: rec.note, text: other.text, p: r ? r.p : null, type: l.type, why: l.why || '', fromIsA: out2 });
    } } } };
  walk(dir);
  return out;
}
const noteName = (n) => n.split('/').pop().replace(/\.md$/, '');
const KIND_WHAT = { sent: 'sentence links (wt.js sents → links --set) + paragraph intents (wt.js paras → intent --set)', para: 'one intent line per paragraph and the other notes it is based on (wt.js paras → intent --set); sentence links only where there is an argument', source: 'for each line or row, which note it came from and where it was used (wt.js sents → links --set; another note is {"note", "line"})', raw: 'nothing (this note is raw material)', none: 'nothing' };
const sLabel = (q) => `S${q.i} L${q.line + 1}`;
// each line names what the other sentence is to sentence i (as the panel does); outOnly: links written from i
function describeSentLinks(S, i, outOnly) {
  const out = [];
  for (const e of S.R.edges) {
    if (e.a !== i && (outOnly || e.b !== i)) continue;
    const j = e.a === i ? e.b : e.a, name = relName(e.a === i ? REL_BACK[e.type] : e.type);
    const q = S.sents[j];
    out.push(`  ${name}: ${sLabel(q)} ${short(q.text, 60)}${e.why ? ' — ' + e.why : ''}${e.changed ? ' (sentence changed since recorded)' : ''}`);
  }
  for (const x of S.R.xf) if (x.s === i) out.push(`  ${relName(x.out ? REL_BACK[x.type] : x.type)}: [${path.basename(x.file)}] ${x.q ? 'S' + x.j + ' ' + short(x.q.text, 50) : '(not found: ' + short(x.at && x.at.text, 40) + ')'}${x.why ? ' — ' + x.why : ''}`);
  for (const x of S.inc) if (x.s === i) out.push(`  ${relName(x.thereIsA ? x.type : REL_BACK[x.type])}: [${path.basename(x.file)}] ${x.q ? 'S' + x.j + ' ' + short(x.q.text, 50) : '(not found)'}${x.why ? ' — ' + x.why : ''}`);
  for (const x of S.R.ext) {
    if (x.s !== i) continue;
    out.push(`  ${relName(x.out ? REL_BACK[x.type] : x.type)}: [${noteName(x.note)}] ${x.p ? 'L' + (x.p.start + 1) + ' ' + short(x.p.show, 50) : '(paragraph not found: ' + short(x.at && x.at.text, 40) + ')'}${x.why ? ' — ' + x.why : ''}`);
  }
  return out;
}
// links: [{ from: S, to: S, type, why }] = "sentence from is the <type> of sentence to"
function writeLinks(file, text, list, replace) {
  const S = sentLinks(file, text), rec = S.rec;
  const root = relRoot(file);
  const at = (n) => { const q = S.sents[Number(n)]; if (!q) throw new Error(`no sentence S${n}`); return q; };
  // a side is a sentence number of this note, or { note: <vault path>, line: 1-based } for a paragraph of another note
  const side = (x) => {
    if (x && typeof x === 'object' && x.slot != null) {
      // a slot of this file, or { file, slot } of another file of the paper (it must exist: wt.js slot --set)
      const top = docRoot(file), rel = x.file ? path.relative(top, [path.resolve(path.dirname(path.resolve(file)), x.file), path.resolve(top, x.file)].find((f) => fs.existsSync(f)) || path.resolve(top, x.file)) : null;
      const slots = rel ? readRec(path.join(top, rel)).slots || [] : rec.slots || [];
      if (!slots.some((z) => z.id === x.slot)) throw new Error(`no slot ${x.slot}${rel ? ' in ' + rel : ''} (add it with wt.js slot --set)`);
      return rel ? { file: rel, slot: x.slot } : { slot: x.slot };
    }
    if (x && typeof x === 'object' && x.file) {
      // a sentence of another file of the same paper: path from this file's folder or from the repo top
      const top = docRoot(file), cand = [path.resolve(path.dirname(path.resolve(file)), x.file), path.resolve(top, x.file)].find((f) => fs.existsSync(f));
      if (!cand) throw new Error(`no file ${x.file}`);
      const q = texParse(fs.readFileSync(cand, 'utf8')).sents[Number(x.s)]; if (!q) throw new Error(`no sentence S${x.s} in ${x.file}`);
      return { file: path.relative(top, cand), at: sAnchorOf(q) };
    }
    if (x && typeof x === 'object') {
      const ps = paragraphs(fs.readFileSync(path.join(root, x.note), 'utf8')), p = paraAt(ps, Number(x.line) - 1);
      if (!p) throw new Error(`no paragraph at ${x.note}:${x.line}`);
      return { note: x.note, at: anchorOf(p) };
    }
    return sAnchorOf(at(x));
  };
  const fresh = list.map((l) => {
    l.type = REL_FROM_EN[l.type] || l.type;
    if (!REL.includes(l.type)) throw new Error(`type must be one of ${REL.map((k) => REL_EN[k]).join(', ')}: ${l.type}`);
    const a = side(l.from), b = side(l.to);
    const away = (z) => !!(z.note || z.file || z.slot != null);
    if (away(a) && away(b)) throw new Error('one side must be a sentence of this note');
    if (!away(a) && !away(b) && a.h === b.h) throw new Error(`S${l.from} links to itself`);
    return { a, b, type: l.type, why: l.why || '' };
  });
  // the sentence of this note each link is written for
  const mine = (l) => (l.a && !l.a.note && !l.a.file && l.a.slot == null ? l.a : l.b);
  const froms = new Set(fresh.map((l) => mine(l).h));
  // keep earlier links unless replaced: all of them with --replace, else those leaving the same sentences
  // earlier links are kept unless replaced; links whose own sentence is gone are dropped when the record is written again
  const kept = replace ? [] : (rec.links || []).filter((l) => { const r = resolveSent(S.sents, mine(l)); return r && !froms.has(fnvOf(r.s)); });
  rec.links = kept.concat(fresh);
  return { n: fresh.length, kept: kept.length, file: writeRec(file, rec) };
}
const fnvOf = (q) => sAnchorOf(q).h;
const pLabel = (p) => p ? `P${p.idx} L${p.start + 1}` : '(no paragraph)';
function describeIntent(I, p) {
  const out = [], x = I.L.byPara.get(p.idx);
  out.push(`${pLabel(p)} [${p.kind}] ${p.head}`);
  if (!x) out.push('  no intent record');
  else {
    out.push(`  intent${x.changed ? ' (paragraph changed: check again)' : ''}: [${enLabel(x.role) || '-'}] ${x.intent}`);
    for (const b of x.basis) out.push(`  basis: ${b.note ? b.note.split('/').pop() + ' ' : ''}${b.p ? pLabel(b.p) + ' ' + short(b.p.show, 70) : '(not found: ' + short(b.at && b.at.text, 50) + ')'}${b.why ? ' — ' + b.why : ''}`);
    for (const q of x.promises) out.push(`  raises: ${q.what} → ${q.payoff && q.payoff.p ? (q.payoff.note ? q.payoff.note.split('/').pop() + ' ' : '') + pLabel(q.payoff.p) : 'not answered'}`);
  }
  for (const r of I.L.payoffs.get(p.idx) || []) out.push(`  answers: what ${pLabel(r.from)} raises, "${r.what}"`);
  for (const r of I.L.usedBy.get(p.idx) || []) out.push(`  based on this paragraph: ${pLabel(r.from)} ${short(r.from.show, 60)}${r.why ? ' — ' + r.why : ''}`);
  return out.join('\n');
}
// proposals: [{ para: N | line: L, role, intent, basis: [{ para | note+line, why }], promises: [{ what, payoff: { para | note+line } }] }]
function mergeProposals(file, text, props) {
  const paras = parseDoc(text).paras, rec = readRec(file), root = relRoot(file);
  const L = linkIntents(paras, rec, otherParas(file, rec));
  const pick = (ps, t) => (t.para != null ? ps[t.para] : paraAt(ps, Number(t.line) - 1));
  const tgt = (t) => {
    if (!t) return null;
    if (t.note) { const ps = paragraphs(fs.readFileSync(path.join(root, t.note), 'utf8')); const p = pick(ps, t); if (!p) throw new Error(`no paragraph at ${t.note}:${t.line}`); return { note: t.note, at: anchorOf(p) }; }
    const p = pick(paras, t); if (!p) throw new Error(`no paragraph ${JSON.stringify(t)}`); return { note: null, at: anchorOf(p) };
  };
  let n = 0;
  for (const pr of props) {
    const p = pick(paras, pr); if (!p) throw new Error(`no paragraph ${JSON.stringify(pr)}`);
    // roles and claim kinds are stored in Korean; the English names are accepted too
    if (pr.role) pr.role = fromLabel(pr.role, ROLES);
    if (pr.claim) pr.claim = fromLabel(pr.claim, CLAIM_KINDS.concat(['정의']));
    if (pr.role && !ROLES.includes(pr.role)) throw new Error(`role must be one of ${ROLES.map(enLabel).join(' ')}: ${pr.role}`);
    if (pr.claim && !CLAIM_KINDS.concat(['정의']).includes(pr.claim)) throw new Error(`claim must be one of ${CLAIM_KINDS.map(enLabel).join(' ')}: ${pr.claim}`);
    const old = L.byPara.get(p.idx);
    const e = old ? old.entry : { basis: [], promises: [] };
    if (!old) rec.paras.push(e);
    e.at = anchorOf(p);
    if (pr.intent) { e.intent = { text: pr.intent }; e.role = pr.role || e.role; }
    if (pr.claim) e.claim = pr.claim;  // claim kind, when the role and box do not say it (2026-12-01)
    if (pr.basis) e.basis = pr.basis.map((b) => Object.assign(tgt(b), { why: b.why || '' }));
    if (pr.promises) e.promises = pr.promises.map((q) => ({ what: q.what, payoff: tgt(q.payoff) }));
    n++;
  }
  rec.paras = rec.paras.filter((e) => e.at);
  return { n, file: writeRec(file, rec) };
}

const short = (t, n = 110) => (t || '').replace(/%%[^%]*%%/g, '').replace(/\s+/g, ' ').trim().slice(0, n);

function describe(a, c, lines) {
  const out = [];
  out.push(`L${c.line + 1} [${ROLE_NAME[c.role] || c.role || '-'}] ${short(c.text, 160)}`);
  if (c.defines.length) out.push(`  defines: ${c.defines.join(', ')}`);
  out.push(`  leans on ${c.dependsOn.length}`);
  for (const e of c.dependsOn) out.push(`    ${EDGE_NAME[e.type] || e.type} ${e.item || ''} → ${e.to != null ? 'L' + (e.to + 1) + ' ' + short(lines[e.to], 70) : '(no definition line)'}`);
  out.push(`  leaning on this line ${c.dependents.length}`);
  for (const e of c.dependents.slice(0, 40)) out.push(`    L${e.from + 1} ${EDGE_NAME[e.type] || e.type}${e.item ? ' ' + e.item : ''}: ${short(lines[e.from], 80)}`);
  if (c.dependents.length > 40) out.push(`    … ${c.dependents.length - 40} more`);
  return out.join('\n');
}

// line diff (LCS) between two texts -> { added: new line indexes, removed: old line indexes }
function diffLines(oldT, newT) {
  const A = oldT.split('\n'), B = newT.split('\n');
  const n = A.length, m = B.length;
  const L = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = A[i] === B[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const added = [], removed = [];
  let i = 0, j = 0;
  while (i < n && j < m) { if (A[i] === B[j]) { i++; j++; } else if (L[i + 1][j] >= L[i][j + 1]) removed.push(i++); else added.push(j++); }
  while (i < n) removed.push(i++);
  while (j < m) added.push(j++);
  return { added, removed, A, B };
}

// lines of `text` changed since a git ref (null when git cannot read it, e.g. a new note: then every line)
function changedSince(file, text, ref) {
  try {
    const dir = path.dirname(path.resolve(file));
    const root = execFileSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    let rel = path.relative(root, path.resolve(file));
    // a note moved since the ref (git mv or a rename git detects) is compared with its old path
    try { execFileSync('git', ['-C', root, 'cat-file', '-e', `${ref}:${rel}`], { stdio: 'ignore' }); }
    catch (e) {
      const st = execFileSync('git', ['-c', 'core.quotepath=false', '-C', root, 'diff', '-M', '--name-status', ref, '--', '.'], { encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'ignore'] });
      const hit = st.split('\n').map((l) => l.split('\t')).find((x) => /^R/.test(x[0]) && x[2] === rel);
      if (hit) rel = hit[1];
    }
    const old = execFileSync('git', ['-C', root, 'show', `${ref}:${rel}`], { encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'ignore'] });
    return new Set(diffLines(old, text).added);
  } catch (e) { return null; }
}
const isRefEntry = (q) => /^\\?\[\d+\\?\]/.test(q.text) || /^(참고문헌|references|bibliography|출처)/i.test(q.head || '');

// ---------- proof ----------
// supporters of a sentence keyed "<absolute file>#<i>", across files of a paper (records of each file read once)
function supportGraph() {
  const cache = new Map();
  const load = (f) => { if (!cache.has(f)) { try { cache.set(f, sentLinks(f, fs.readFileSync(f, 'utf8'))); } catch (e) { cache.set(f, null); } } return cache.get(f); };
  const next = (key) => {
    const k = key.lastIndexOf('#'), f = key.slice(0, k), i = Number(key.slice(k + 1)), S = load(f); if (!S) return [];
    const out = supportersIn(S.R.edges, i).map((x) => ({ key: f + '#' + x.j, type: x.type, why: x.why }));
    const top = docRoot(f);
    for (const x of S.R.xf) if (x.s === i && x.j != null) {
      if (!x.out && ['근거', '회수', '풀어씀', '이유', '예시'].includes(x.type)) out.push({ key: path.join(top, x.file) + '#' + x.j, type: x.type, why: x.why });
      else if (x.out && x.type === '정리') out.push({ key: path.join(top, x.file) + '#' + x.j, type: '바탕', why: x.why });
    }
    for (const x of S.inc) if (x.s === i && x.j != null) {
      if (x.thereIsA && ['근거', '회수', '풀어씀', '이유', '예시'].includes(x.type)) out.push({ key: path.join(top, x.file) + '#' + x.j, type: x.type, why: x.why });
      else if (!x.thereIsA && x.type === '정리') out.push({ key: path.join(top, x.file) + '#' + x.j, type: '바탕', why: x.why });
    }
    for (const x of plannedSupporters(S.R.planned, i, path.relative(top, f))) out.push(x);
    return out;
  };
  return { next, load };
}
const slotText = (key, tree) => { const n = tree.find((z) => z.key === key), info = n && n.info; return `[slot ${info ? enLabel(info.state || '미착수') : '?'}] ${info ? info.desc : key.slice(5)}${info && info.source ? ' (' + info.source + ')' : ''}`; };
function describeProof(file, i) {
  const G = supportGraph(), root = path.resolve(file) + '#' + i, tree = proofTree(root, G.next), out = [];
  const textOf = (key) => { if (key.startsWith('slot:')) return slotText(key, tree); const k = key.lastIndexOf('#'), S = G.load(key.slice(0, k)), q = S && S.sents[Number(key.slice(k + 1))]; return q ? `${path.basename(key.slice(0, k))} S${q.i} L${q.line + 1} ${short(q.text, 80)}` : key; };
  out.push('proof chain: ' + textOf(root));
  if (!tree.length) out.push('  no evidence');
  const kids = (k) => tree.filter((n) => n.parent === k);
  const walk = (k, d) => { for (const n of kids(k)) { out.push(`${'  '.repeat(d)}↳ ${relName(n.type)}: ${textOf(n.key)}${n.why ? ' — ' + n.why : ''}`); walk(n.key, d + 1); } };
  walk(root, 1);
  return out.join('\n');
}

// Before writing: what the place being written has to keep — promises to pay off, what is already
// defined, the paragraphs around it, and what leans on it here and in other notes. Read-only, quick.
function brief(file, text, a, line) {
  const out = [], kind = kindOf(file, text);
  const I = intents(file, text), S = sentLinks(file, text);
  out.push(`${KIND_NAME[kind]} note · record after writing: ${KIND_WHAT[kind]}`);
  const p = line != null ? paraAt(I.paras, line) : null;
  const head = p ? p.head : (line != null ? (S.sents.find((q) => q.line >= line) || {}).head : null);
  if (line != null) out.push(`\nwriting at: L${line + 1}${head ? ' · ' + head : ''}`);
  // around the place: the intents of the paragraphs before and after, in the same section
  if (line != null) {
    const near = I.paras.filter((q) => q.head === head);
    const before = near.filter((q) => q.end < line).slice(-2), after = near.filter((q) => q.start > line).slice(0, 2);
    const say = (q) => { const x = I.L.byPara.get(q.idx); return `  ${pLabel(q)} ${x && x.intent ? '[' + (enLabel(x.role) || '-') + '] ' + x.intent : short(q.show, 90)}`; };
    if (before.length) out.push('paragraphs before', ...before.map(say));
    if (p) out.push('this paragraph', say(p));
    if (after.length) out.push('paragraphs after', ...after.map(say));
  }
  // slots to be written here: open slots placed near this line, with the claims waiting for them
  if (line != null) {
    const near = (S.rec.slots || []).filter((z) => !z.fill && z.line && Math.abs(z.line - (line + 1)) <= 5);
    if (near.length) { out.push(`\nslots to write here ${near.length}`); for (const z of near) { out.push(`  ${z.id} [${enLabel(z.state || '미착수')}] ${z.desc}${z.source ? ' (' + z.source + ')' : ''}`); } }
  }
  // promises not paid off yet (paragraph records) and tracked items not picked up again
  if (I.L.unpaid.length) out.push(`\nunanswered promises ${I.L.unpaid.length}`, ...I.L.unpaid.map((u) => `  ${pLabel(u.from)} "${u.what}"`));
  const open = (a.rows || []).filter((r) => r.status);
  if (open.length) out.push(`\ntracked items not paid off ${open.length}`, ...open.map((r) => `  ${r.id}: ${r.status}`));
  // what is already defined: definition paragraphs and tracked definition lines
  const defs = [...I.L.byPara].filter(([, x]) => x.role === '정의').map(([idx, x]) => `  ${pLabel(I.paras[idx])} ${x.intent}`);
  for (const [id, dl] of a.defs || []) defs.push(`  ${id}: L${dl + 1} ${short(text.split('\n')[dl], 70)}`);
  if (defs.length) out.push(`\nalready defined ${defs.length} (do not define again; use the same words)`, ...defs);
  // what leans on this place: sentence links into it and links from other notes
  if (p) {
    const mine = new Set(S.sents.filter((q) => q.para === p.idx).map((q) => q.i)), lean = [];
    for (const e of S.R.edges) if (mine.has(e.b) && !mine.has(e.a)) lean.push(`  ${sLabel(S.sents[e.a])} ${relName(e.type)}: ${short(S.sents[e.a].text, 60)}`);
    for (const x of S.inc) if (mine.has(x.s)) lean.push(`  [${path.basename(x.file)}] S${x.j} ${relName(x.thereIsA ? x.type : REL_BACK[x.type])}: ${short(x.q && x.q.text, 60)}`);
    for (const x of incoming(file, I.paras)) if (x.p && x.p.idx === p.idx) lean.push(`  [${noteName(x.from)}] ${relName(x.fromIsA ? x.type : REL_BACK[x.type])}: ${short(x.text, 60)}`);
    if (lean.length) out.push(`\nleaning on this paragraph ${lean.length} (adjust them with any change)`, ...lean);
  } else {
    const inc = incoming(file, I.paras);
    if (inc.length) out.push(`\nother notes using this note ${inc.length}`, ...[...new Set(inc.map((x) => noteName(x.from)))].map((n) => '  ' + n));
  }
  return out.join('\n');
}

// After writing: what the record leaves open, for one line in the report. Only reports; the text stays as written.
function gaps(file, text, a, ref, all) {
  const kind = kindOf(file, text);
  const I = intents(file, text), S = sentLinks(file, text);
  const ch = all ? null : changedSince(file, text, ref);
  const inScope = (ln) => !ch || ch.has(ln);
  const out = [], sum = [];
  if (kind === 'none' || kind === 'raw') return { kind, missing: 0, stale: 0, text: `${KIND_NAME[kind]} note`, sum: [] };
  const deg = new Map(); for (const e of S.R.edges) { deg.set(e.a, (deg.get(e.a) || 0) + 1); deg.set(e.b, (deg.get(e.b) || 0) + 1); }
  for (const x of S.R.ext.concat(S.R.xf, S.inc)) deg.set(x.s, (deg.get(x.s) || 0) + 1);
  const body = S.sents.filter((q) => inScope(q.line) && !isRefEntry(q) && !(q.kind === 'row' && /^\|?\s*\**[^|]*\**\s*\|/.test(q.text) && S.sents[q.i - 1] && S.sents[q.i - 1].kind === 'caption'));
  const bare = body.filter((q) => !deg.get(q.i));
  // in a log or wiki page a line that links a note ([[…]]) already names its source
  const lines = text.split('\n'), linked = (q) => /\[\[/.test(lines[q.line].slice(q.from, q.to));
  if (kind === 'source') { const nb = bare.filter((q) => !linked(q)); bare.length = 0; bare.push(...nb); if (bare.length) { out.push(`lines without a source or destination ${bare.length}`, ...bare.map((q) => `  ${sLabel(q)} ${short(q.text, 70)}`)); sum.push(`lines without a source ${bare.length}`); } }
  else if (kind === 'sent' || S.R.any) { const t = bare.filter((q) => q.kind === 'text'); if (t.length) { out.push(`sentences without links ${t.length} (not needed, or the record is missing)`, ...t.map((q) => `  ${sLabel(q)} ${short(q.text, 70)}`)); sum.push(`sentences without links ${t.length}`); } }
  if (kind === 'sent' || kind === 'para') {
    const noIntent = I.paras.filter((p) => p.kind !== 'figure' && !isRefEntry({ text: p.show, head: p.head }) && !I.L.byPara.has(p.idx) && (!ch || [...Array(p.end - p.start + 1).keys()].some((k) => ch.has(p.start + k))));
    if (noIntent.length) { out.push(`paragraphs without an intent record ${noIntent.length}`, ...noIntent.map((p) => `  ${pLabel(p)} ${short(p.show, 70)}`)); sum.push(`paragraphs without intent ${noIntent.length}`); }
  }
  if (I.L.unpaid.length) { out.push(`unanswered promises ${I.L.unpaid.length}`, ...I.L.unpaid.map((u) => `  ${pLabel(u.from)} "${u.what}"`)); sum.push(`unanswered promises ${I.L.unpaid.length}`); }
  // lines whose source paragraph in another note changed (or is gone) since they were written: re-read the source
  const stale = S.R.ext.filter((x) => x.srcChanged || !x.p);
  if (stale.length) { out.push(`lines whose source paragraph changed ${stale.length} (read the source again and check)`, ...stale.map((x) => `  ${sLabel(S.sents[x.s])} ← [${noteName(x.note)}] ${x.p ? 'L' + (x.p.start + 1) + ' changed' : 'paragraph gone'}: ${short(S.sents[x.s].text, 50)}`)); sum.push(`lines whose source changed ${stale.length}`); }
  // claims (paragraph role claim or summary) that nothing in the document supports
  const G = supportGraph(), me = path.resolve(file);
  // by kind (2026-12-01): a fact needs evidence or a citation, a judgment a reason or what it sums up, a hypothesis its rejection condition, a question an answer, a goal the problem it answers
  const bare2 = claimReport(S.sents, S.paras, S.rec, S.R.edges, (i) => proofTree(me + '#' + i, G.next), S.R.ext).filter((r) => r.st.state === '부족' && r.ids.some((i) => inScope(S.sents[i].line)));
  if (bare2.length) { out.push(`unsupported claims ${bare2.length} (each kind needs: fact evidence or citation, judgment a reason or what it sums up, hypothesis a rejection condition, question an answer, goal the problem it answers)`, ...bare2.map((r) => `  ${sLabel(r.q)} [${enLabel(r.kind)}] ${short(r.q.text, 60)} — ${r.st.note}`)); sum.push(`unsupported claims ${bare2.length}`); }
  const cw = citeChecks(S.sents, S.rec).filter((c) => citeState(c) && inScope(S.sents[c.s].line));
  if (cw.length) { out.push(`citations to recheck ${cw.length} (partial, unverified, not supported, or the sentence changed since the check)`, ...cw.map((c) => `  ${sLabel(S.sents[c.s])} [${c.n}] ${citeState(c)}: ${short(c.note, 60)}`)); sum.push(`citations to recheck ${cw.length}`); }
  // record check (2026-12-03): records touching the lines in scope that cannot be right as written (wt.js lint)
  const lint = lintRecord(S.sents, S.R, S.rec).filter((it) => it.s.some((i) => inScope(S.sents[i].line)));
  if (lint.length) { out.push(`record check ${lint.length} (details: wt.js lint)`, ...lint.slice(0, 20).map((it) => `  [${LINT_NAME[it.rule]}] ${it.s.map((i) => sLabel(S.sents[i])).join(' · ')}: ${it.msg}`)); sum.push(`record check ${lint.length}`); }
  const changed = S.R.edges.filter((e) => e.changed).length + S.R.ext.filter((x) => x.changed && !x.srcChanged).length;
  if (changed) { out.push(`links on sentences changed since recorded ${changed} (does the relation still hold?)`); sum.push(`links on changed sentences ${changed}`); }
  if (S.R.lost.length) { out.push(`links whose sentence is gone ${S.R.lost.length}`); sum.push(`lost links ${S.R.lost.length}`); }
  const scope = all ? 'whole note' : ch ? `lines changed since ${ref}: ${ch.size}` : 'whole new note';
  // what the writing agent can still record (the session hook asks only for these)
  const missing = (kind === 'source' ? bare.length : 0) + (kind !== 'source' && (kind === 'sent' || S.R.any) ? bare.filter((q) => q.kind === 'text').length : 0) + (out.find((l) => l.startsWith('paragraphs without an intent record')) ? Number(/\d+/.exec(out.find((l) => l.startsWith('paragraphs without an intent record')))[0]) : 0);
  return { kind, missing, stale: stale.length, text: `${KIND_NAME[kind]} note · scope: ${scope}\n` + (out.length ? out.join('\n') : 'nothing missing'), sum };
}

// record check (2026-12-03): what in a file's record cannot be right as written (core.js lintRecord)
function lintFile(f) {
  const S = sentLinks(f, fs.readFileSync(f, 'utf8'));
  return { S, items: lintRecord(S.sents, S.R, S.rec) };
}
function lintMain(target, json, rules) {
  const abs = path.resolve(target);
  let files = [abs];
  if (fs.statSync(abs).isDirectory()) {
    const root = vaultRoot(path.join(abs, 'x')) || gitRoot(path.join(abs, 'x')) || abs, dir = path.join(root, '.wt', path.relative(root, abs));
    files = [];
    const walk = (d) => { let es = []; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; } for (const e of es) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (/\.(md|tex)\.json$/.test(e.name)) { const f = path.join(root, path.relative(path.join(root, '.wt'), p).slice(0, -5)); if (fs.existsSync(f)) files.push(f); } } };
    walk(dir);
  }
  const all = [];
  for (const f of files) {
    TEX = /\.tex$/i.test(f);
    let r; try { r = lintFile(f); } catch (e) { continue; }
    const items = rules ? r.items.filter((x) => rules.includes(x.rule)) : r.items;
    all.push({ file: f, S: r.S, items });
  }
  if (json) return console.log(JSON.stringify(all.map((x) => ({ file: x.file, items: x.items.map((it) => ({ rule: it.rule, msg: it.msg, lines: it.s.map((i) => x.S.sents[i].line + 1) })) }))));
  const count = {}; for (const x of all) for (const it of x.items) count[it.rule] = (count[it.rule] || 0) + 1;
  const edges = all.reduce((n, x) => n + x.S.R.edges.length, 0);
  if (files.length > 1) {
    console.log(`records ${all.length} · links inside documents ${edges} · ` + Object.keys(LINT_NAME).map((k) => `${LINT_NAME[k]} ${count[k] || 0}`).join(', ') + '\n');
    console.log('| note | links | ' + Object.values(LINT_NAME).join(' | ') + ' |\n| --- | --- |' + ' --- |'.repeat(5));
    for (const x of all.filter((y) => y.items.length).sort((a, b) => b.items.length - a.items.length)) {
      const c = {}; for (const it of x.items) c[it.rule] = (c[it.rule] || 0) + 1;
      console.log(`| ${path.basename(x.file).replace(/\.(md|tex)$/, '')} | ${x.S.R.edges.length} | ` + Object.keys(LINT_NAME).map((k) => c[k] || '').join(' | ') + ' |');
    }
    return;
  }
  const x = all[0]; if (!x) return console.log('no record');
  const L = (i) => { const q = x.S.sents[i]; return `S${q.i} L${q.line + 1} ${short(q.text, 50)}`; };
  console.log(`links ${x.S.R.edges.length} · ` + Object.keys(LINT_NAME).map((k) => `${LINT_NAME[k]} ${count[k] || 0}`).join(', '));
  for (const k of Object.keys(LINT_NAME)) {
    const list = x.items.filter((it) => it.rule === k); if (!list.length) continue;
    console.log(`\n${LINT_NAME[k]} ${list.length}`);
    for (const it of list.slice(0, 40)) console.log(`  ${it.msg}\n` + it.s.map((i) => `    ${L(i)}`).join('\n'));
    if (list.length > 40) console.log(`  … ${list.length - 40} more`);
  }
}
function main() {
  const [cmd, given, ...rest] = process.argv.slice(2);
  // the real path: git reports real paths, so a note reached through a symlinked folder would not match its repository
  let file = given; try { file = fs.realpathSync(given); } catch (e) { /* a missing file is reported by load() */ }
  const opt = (k, d) => { const i = rest.indexOf(k); return i >= 0 ? rest[i + 1] : d; };
  const json = rest.includes('--json');
  if (!cmd || !file) { console.error('usage: wt.js context|impact|check <note.md> [--line N] [--since REF] [--json]'); process.exit(2); }
  TEX = /\.tex$/i.test(file);
  if (cmd === 'lint') { const r = opt('--rule'); return lintMain(file, json, r ? r.split(',').map((k) => LINT_KO[k.trim()] || Object.keys(LINT_NAME).find((x) => x === k || LINT_NAME[x].replace(/\s/g, '') === k.replace(/\s/g, '')) || k) : null); }
  if (TEX && ['context', 'impact', 'check'].includes(cmd)) { console.error('papers (.tex) take only sents, links, paras, intent, brief, gaps, kind'); process.exit(2); }
  const { text, a } = load(file);
  const lines = text.split('\n');
  if (cmd === 'context') {
    const line = Number(opt('--line')) - 1;
    const c = context(a, line);
    const I = intents(file, text), p = paraAt(I.paras, line);
    if (json) return console.log(JSON.stringify(Object.assign(c, { paragraph: p ? { idx: p.idx, start: p.start + 1, end: p.end + 1, head: p.head } : null, intent: p && I.L.byPara.get(p.idx) ? I.L.byPara.get(p.idx).entry : null })));
    console.log(describe(a, c, lines));
    if (p) console.log('\n' + describeIntent(I, p));
    const S = sentLinks(file, text);
    for (const q of S.sents.filter((z) => z.line === line)) { const ls = describeSentLinks(S, q.i); if (ls.length) console.log(`\n${sLabel(q)} recorded links\n` + ls.join('\n')); }
    return;
  }
  if (cmd === 'paras') {
    const I = intents(file, text);
    if (json) return console.log(JSON.stringify(I.paras.map((p) => ({ para: p.idx, start: p.start + 1, end: p.end + 1, kind: p.kind, head: p.head, text: p.show, intent: I.L.byPara.has(p.idx) ? I.L.byPara.get(p.idx).entry : null }))));
    for (const p of I.paras) { console.log(describeIntent(I, p)); console.log('  ' + short(p.show, 400) + '\n'); }
    if (I.L.orphans.length) console.log(`records whose paragraph was not found ${I.L.orphans.length}: ` + I.L.orphans.map((e) => short(e.at.text, 40)).join(' / '));
    return;
  }
  if (cmd === 'intent') {
    const src = opt('--set');
    if (!src) { const I = intents(file, text); for (const p of I.paras) if (I.L.byPara.has(p.idx)) console.log(describeIntent(I, p) + '\n'); return; }
    const r = mergeProposals(file, text, JSON.parse(fs.readFileSync(src, 'utf8')));
    return console.log(`recorded ${r.n} paragraphs → ${r.file}`);
  }
  if (cmd === 'sents') {
    const S = sentLinks(file, text);
    if (!json) console.log(`${KIND_NAME[kindOf(file, text)]} · ${TEX ? 'paper (.tex)' : 'note'}`);
    if (json) return console.log(JSON.stringify(S.sents.map((q) => ({ s: q.i, line: q.line + 1, para: q.para, kind: q.kind, head: q.head, text: q.text }))));
    let head = null;
    for (const q of S.sents) {
      if (q.head !== head) { console.log(`\n## ${q.head || '(top)'}`); head = q.head; }
      console.log(`${sLabel(q)} P${q.para}${q.kind !== 'text' ? ' [' + (q.kind === 'row' ? 'table row' : 'caption') + ']' : ''} ${short(q.text, 200)}`);
      for (const e of S.R.edges.filter((x) => x.a === q.i)) console.log(`  → ${relName(e.type)} ${sLabel(S.sents[e.b])}${e.why ? ' — ' + e.why : ''}${e.changed ? ' (changed)' : ''}`);
      for (const x of S.R.xf.filter((z) => z.s === q.i && z.out)) console.log(`  → ${relName(x.type)} [${path.basename(x.file)}] S${x.j}${x.why ? ' — ' + x.why : ''}`);
      for (const x of S.R.ext.filter((z) => z.s === q.i)) console.log(`  ${x.out ? '→ ' + relName(x.type) : '← ' + relName(x.type) + ' (from there)'} [${noteName(x.note)}]${x.p ? ' L' + (x.p.start + 1) : ' (not found)'}${x.why ? ' — ' + x.why : ''}`);
    }
    if (S.R.lost.length) console.log(`\nlinks whose sentence is gone ${S.R.lost.length}: ` + S.R.lost.map((l) => short(l.a.text, 30) + ' → ' + short(l.b.text, 30)).join(' / '));
    return;
  }
  if (cmd === 'links') {
    const src = opt('--set');
    if (src) { const r = writeLinks(file, text, JSON.parse(fs.readFileSync(src, 'utf8')), rest.includes('--replace')); return console.log(`recorded ${r.n} links (kept ${r.kept} earlier) → ${r.file}`); }
    const S = sentLinks(file, text);
    if (json) return console.log(JSON.stringify({ links: S.R.edges.map((e) => ({ from: e.a, to: e.b, type: e.type, why: e.why, changed: e.changed })), lost: S.R.lost }));
    const count = {}; for (const e of S.R.edges) count[e.type] = (count[e.type] || 0) + 1;
    console.log(`sentences ${S.sents.length}, recorded links ${S.R.edges.length + S.R.ext.length + S.R.xf.length} (in this document ${S.R.edges.length}, other notes ${S.R.ext.length}, other files of the paper ${S.R.xf.length}) (${Object.entries(count).map(([k, v]) => relName(k) + ' ' + v).join(', ') || 'none'}), links on changed sentences ${S.R.edges.filter((e) => e.changed).length}, lost links ${S.R.lost.length}`);
    for (const e of S.R.edges) console.log(`  ${sLabel(S.sents[e.a])} ${relName(e.type)} → ${sLabel(S.sents[e.b])}${e.why ? ' — ' + e.why : ''}${e.changed ? ' (changed)' : ''}`);
    if (S.R.xf.length) console.log(`links to other files of the paper ${S.R.xf.length}`);
    for (const x of S.R.xf) console.log(`  ${x.out ? sLabel(S.sents[x.s]) + ' ' + relName(x.type) + ' → [' + path.basename(x.file) + '] S' + x.j : '[' + path.basename(x.file) + '] S' + x.j + ' ' + relName(x.type) + ' → ' + sLabel(S.sents[x.s])}${x.q ? '' : ' (not found)'}${x.why ? ' — ' + x.why : ''}`);
    if (S.inc.length) console.log(`links from other files of the paper ${S.inc.length}`);
    for (const x of S.inc) console.log(`  [${path.basename(x.file)}] S${x.j} ${relName(x.type)} ${x.thereIsA ? '→' : '←'} ${sLabel(S.sents[x.s])}${x.why ? ' — ' + x.why : ''}`);
    if (S.R.ext.length) console.log(`links with other notes ${S.R.ext.length}`);
    for (const x of S.R.ext) console.log(`  ${x.out ? sLabel(S.sents[x.s]) + ' ' + relName(x.type) + ' → [' + noteName(x.note) + ']' : '[' + noteName(x.note) + '] ' + relName(x.type) + ' → ' + sLabel(S.sents[x.s])}${x.p ? ' L' + (x.p.start + 1) : ' (not found)'}${x.why ? ' — ' + x.why : ''}`);
    const inc = incoming(file, S.paras);
    if (inc.length) console.log(`links from other notes to this note ${inc.length}`);
    for (const x of inc) console.log(`  [${noteName(x.from)}] "${short(x.text, 40)}" ${x.fromIsA ? relName(x.type) + ' →' : '← ' + relName(x.type)} ${x.p ? 'P' + x.p.idx + ' L' + (x.p.start + 1) : '(paragraph not found)'}`);
    return;
  }
  if (cmd === 'kind') {
    const k = kindOf(file, text);
    return console.log(`${KIND_NAME[k]}: ${KIND_WHAT[k]}`);
  }
  if (cmd === 'cite') {
    // citation checks (2026-12-01): per cited sentence and reference, what a check of the source found
    const S = sentLinks(file, text), src = opt('--set');
    if (src) {
      const items = JSON.parse(fs.readFileSync(src, 'utf8')), rec = readRec(file);
      if (!Array.isArray(rec.cites) || rest.includes('--replace')) rec.cites = [];
      let n = 0, miss = [];
      for (const it of items) {
        const num = Number(it.cite != null ? it.cite : it.n);
        if (!['SUPPORTED', 'PARTIAL', 'NOT SUPPORTED', 'UNVERIFIED', '판단'].includes(it.verdict)) throw new Error(`verdict must be SUPPORTED PARTIAL "NOT SUPPORTED" UNVERIFIED 판단 (judgment): ${it.verdict}`);
        let at = null;
        if (it.s != null && S.sents[it.s]) at = sAnchorOf(S.sents[it.s]);
        else if (it.text) at = sAnchorOf({ text: it.text, line: Math.max(0, (Number(it.line) || 1) - 1) });
        else if (it.line != null) { const q = S.sents.filter((x) => x.line === Number(it.line) - 1); const hit = q.find((x) => new RegExp('\\[[^\\]]*\\b' + num + '\\b[^\\]]*\\]').test(x.text)) || q[0]; if (hit) at = sAnchorOf(hit); }
        if (!at) { miss.push(it); continue; }
        rec.cites = rec.cites.filter((c) => !(c.at && c.at.h === at.h && c.n === num));
        rec.cites.push({ at, n: num, verdict: it.verdict, note: it.note || it.reason || '', level: it.level || '', checked: it.checked || new Date().toISOString().slice(0, 10), source: it.source || '' });
        n++;
      }
      const f = writeRec(file, rec);
      return console.log(`recorded ${n} citation checks${miss.length ? `, sentence not found ${miss.length}` : ''} → ${f}`);
    }
    const C = citeChecks(S.sents, S.rec);
    if (json) return console.log(JSON.stringify(C.map((c) => Object.assign({ line: S.sents[c.s].line + 1, state: citeState(c) }, c))));
    if (!C.length) return console.log('no citation checks recorded');
    const todo = C.filter((c) => citeState(c));
    console.log(`citation checks ${C.length} · to recheck ${todo.length}`);
    for (const c of C.sort((a, b) => a.s - b.s)) console.log(`  ${sLabel(S.sents[c.s])} [${c.n}] ${citeState(c) || CITE_NAME[c.verdict]}${c.note ? ' — ' + short(c.note, 70) : ''}`);
    return;
  }
  if (cmd === 'slot') {
    // slots: add or update planned sentences/results of this file: [{ id, desc, state, source, line }]
    const src = opt('--set'), rec = readRec(file); rec.slots = rec.slots || [];
    if (!src) { for (const z of rec.slots) console.log(`${z.id} [${enLabel(z.fill ? '채움' : z.state || '미착수')}]${z.line ? ' L' + z.line : ''} ${z.desc}${z.source ? ' (' + z.source + ')' : ''}`); return; }
    const list = JSON.parse(fs.readFileSync(src, 'utf8'));
    for (const x of list) { if (!x.id || !x.desc) throw new Error('slot needs id and desc'); if (x.state) x.state = fromLabel(x.state, SLOT_STATES); const old = rec.slots.find((z) => z.id === x.id); if (old) Object.assign(old, x); else rec.slots.push(Object.assign({ state: '미착수' }, x)); }
    return console.log(`recorded ${list.length} slots → ${writeRec(file, rec)}`);
  }
  if (cmd === 'fill') {
    // a sentence now written fills a slot: its planned links become links of that sentence
    const id = opt('--slot'), S = sentLinks(file, text), q = S.sents[Number(opt('--s'))], rec = S.rec;
    const z = (rec.slots || []).find((x) => x.id === id); if (!z || !q) { console.error('--slot ID --s S (slot of this file)'); process.exit(2); }
    z.fill = sAnchorOf(q); z.state = '있음';
    return console.log(`slot ${id} ← S${q.i} ${short(q.text, 60)} → ${writeRec(file, rec)}`);
  }
  if (cmd === 'holes') {
    // slot map: open slots (what goes there, state, which claims wait for them), problems raised but not answered,
    // and \todo / TODO lines with the slots placed there
    const files = TEX ? [path.resolve(file)].concat(texInputs(text).map((f) => path.join(path.dirname(path.resolve(file)), f)).filter((f) => fs.existsSync(f))) : [path.resolve(file)];
    const G = supportGraph(), top = docRoot(file), waiting = new Map(), out = [];
    for (const f of files) { const S = G.load(f); if (!S) continue; for (const x of S.R.planned) { const k = (x.file || path.relative(top, f)) + '#' + x.slot; if (!waiting.has(k)) waiting.set(k, []); waiting.get(k).push(`${path.basename(f)} S${x.s} ${relName(x.out ? REL_BACK[x.type] : x.type)}: ${short(S.sents[x.s].text, 50)}`); } }
    let open = 0, raised = 0;
    for (const f of files) {
      const S = G.load(f); if (!S) continue; const rel = path.relative(top, f), lines = fs.readFileSync(f, 'utf8').split('\n'), part = [];
      for (const z of S.rec.slots || []) { if (z.fill) continue; open++; part.push(`  slot ${z.id} [${enLabel(z.state || '미착수')}]${z.line ? ' L' + z.line : ''} ${z.desc}${z.source ? ' (' + z.source + ')' : ''}`); for (const w of waiting.get(rel + '#' + z.id) || []) part.push(`      waiting: ${w}`); }
      // problems (paragraph role problem) that nothing answers yet, real or planned
      const L = linkIntents(S.paras, S.rec, null);
      // one entry per problem paragraph: answered when any of its sentences has an answer (real or planned)
      for (const [pi, x] of L.byPara) {
        if (x.role !== '문제') continue;
        const qs = S.sents.filter((q) => q.para === pi && q.kind === 'text'); if (!qs.length) continue;
        if (qs.some((q) => G.next(f + '#' + q.i).some((n) => n.type === '회수'))) continue;
        raised++; part.push(`  raised, not answered: P${pi} L${qs[0].line + 1} ${x.intent ? x.intent + ' — ' : ''}${short(qs[0].text, 60)}`);
      }
      lines.forEach((l, k) => { if (/\\todo|TODO|작성 예정/.test(l) && !/^\s*%/.test(l) && !/^\s*\\(re)?newcommand/.test(l)) { const near = (S.rec.slots || []).filter((z) => !z.fill && z.line && Math.abs(z.line - (k + 1)) <= 3); part.push(`  to write L${k + 1}: ${short(l.replace(/\\todo\{?/, ''), 60)}${near.length ? ' → slot ' + near.map((z) => z.id).join(', ') : ' (no slot)'}`); } });
      if (part.length) out.push(`## ${path.basename(f)}`, ...part);
    }
    console.log(`slots ${open}, raised but not answered ${raised}`);
    return console.log(out.join('\n'));
  }
  if (cmd === 'cover') {
    const files = TEX ? [path.resolve(file)].concat(texInputs(text).map((f) => path.join(path.dirname(path.resolve(file)), f)).filter((f) => fs.existsSync(f))) : [path.resolve(file)];
    const G = supportGraph(), rows = [];
    for (const f of files) { const S = G.load(f); if (S) rows.push(...claimReport(S.sents, S.paras, S.rec, S.R.edges, (i) => proofTree(f + '#' + i, G.next), S.R.ext).map((r) => Object.assign(r, { file: path.basename(f), top: (S.paras[r.q.para] || {}).top }))); }
    // sections across a paper's files: the file's own top heading, else the file name
    const C = coverage(rows.map((r) => Object.assign(r, { q: Object.assign({}, r.q, { head: r.top || r.q.head || (TEX ? r.file : '') }) })));
    if (json) return console.log(JSON.stringify({ total: C.total, secs: C.secs.map(({ rows: _, ...b }) => b), front: C.front.map((r) => ({ file: r.file, line: r.q.line + 1, text: r.q.text, kind: r.kind, state: r.st.state, reach: r.st.evidence.length > 0 })) }));
    console.log(`claims ${C.total.n}: backed ${C.total.ok}, unsupported ${C.total.weak}, reach evidence ${C.total.reach}\n`);
    console.log('| section | claims | backed | planned | unsupported | premise | reach evidence |\n| --- | --- | --- | --- | --- | --- | --- |');
    for (const b of C.secs) console.log(`| ${short(b.sec, 40).replace(/\|/g, '/')} | ${b.n} | ${b['갖춤']} | ${b['예정']} | ${b['부족']} | ${b['전제']} | ${b.reach} |`);
    if (C.front.length) {
      console.log(`\nopening claims (${C.frontSecs.join(', ')}): ${C.front.filter((r) => r.st.evidence.length).length}/${C.front.length} reach evidence`);
      for (const r of C.front) console.log(`  ${r.st.evidence.length ? '●' : r.st.state === '부족' ? '✗' : '○'} ${files.length > 1 ? r.file + ' ' : ''}L${r.q.line + 1} [${enLabel(r.kind)}·${enLabel(r.st.state)}] ${short(r.q.text, 70)}${r.st.evidence.length ? '' : ' — ' + r.st.note}`);
      console.log('  ● reaches evidence or an example  ○ backed otherwise (citation, reason …) but not by evidence in the document  ✗ unsupported');
    }
    return;
  }
  if (cmd === 'argdiff') {
    const ref = opt('--since', 'HEAD'), root = gitRoot(file);
    if (!root) { console.error('file is outside a git repository'); process.exit(1); }
    const show = (p) => { try { return execFileSync('git', ['-C', root, 'show', `${ref}:${path.relative(root, p)}`], { encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'ignore'] }); } catch (e) { return null; } };
    const oldText = show(path.resolve(file));
    if (oldText == null) { console.error(`this file does not exist at ${ref}`); process.exit(1); }
    let oldRec = null; try { oldRec = JSON.parse(show(recPath(file)) || 'null'); } catch (e) {}
    const N = sentLinks(file, text), O = sentLinks(file, oldText, oldRec || { version: 1, paras: [], links: [] });
    const local = (S) => (i) => proofTree('#' + i, (k) => supportersIn(S.R.edges, Number(k.slice(1))).map((x) => ({ key: '#' + x.j, type: x.type, why: x.why })));
    const cN = claimReport(N.sents, N.paras, N.rec, N.R.edges, local(N), N.R.ext), cO = claimReport(O.sents, O.paras, O.rec, O.R.edges, local(O), O.R.ext);
    // old sentence -> new sentence (by text anchor; reworded ones by similarity)
    const map = new Map(), back = new Map();
    for (const q of O.sents) { const r = resolveSent(N.sents, sAnchorOf(q)); if (r && !back.has(r.s.i)) { map.set(q.i, { j: r.s.i, changed: r.changed }); back.set(r.s.i, q.i); } }
    const res = { since: ref, claims: { added: [], removed: [], changed: [] }, links: { added: [], removed: [], retyped: [] }, unpaid: [] };
    const oc = new Map(cO.map((r) => [r.q.i, r]));
    for (const r of cN) {
      const o = back.has(r.q.i) ? oc.get(back.get(r.q.i)) : null;
      if (!o) res.claims.added.push(r);
      else if (o.st.state !== r.st.state || o.kind !== r.kind) res.claims.changed.push({ r, o });
    }
    const ncs = new Set(cN.map((r) => r.q.i));
    for (const o of cO) { const m = map.get(o.q.i); if (!m || !ncs.has(m.j)) res.claims.removed.push(o); }
    const key = (a, b) => a + ':' + b, nE = new Map(N.R.edges.map((e) => [key(e.a, e.b), e]));
    const seenN = new Set();
    for (const e of O.R.edges) {
      const A = map.get(e.a), B = map.get(e.b);
      const n = A && B ? nE.get(key(A.j, B.j)) : null;
      if (!n) { res.links.removed.push({ e, gone: !A || !B }); continue; }
      seenN.add(key(n.a, n.b)); if (n.type !== e.type) res.links.retyped.push({ e, n });
    }
    for (const e of N.R.edges) if (!seenN.has(key(e.a, e.b))) res.links.added.push(e);
    // promises (raises) that had an answer before and have none now
    const answered = (S, i) => S.R.edges.some((e) => e.b === i && e.type === '회수');
    for (const q of O.sents) { const m = map.get(q.i); if (answered(O, q.i) && m && !answered(N, m.j)) res.unpaid.push(N.sents[m.j]); }
    if (json) return console.log(JSON.stringify({ since: ref, claimsAdded: res.claims.added.map((r) => ({ line: r.q.line + 1, kind: r.kind, state: r.st.state, text: r.q.text })), claimsRemoved: res.claims.removed.map((r) => ({ oldLine: r.q.line + 1, kind: r.kind, text: r.q.text })), claimsChanged: res.claims.changed.map(({ r, o }) => ({ line: r.q.line + 1, from: o.kind + '·' + o.st.state, to: r.kind + '·' + r.st.state, text: r.q.text })), linksAdded: res.links.added.length, linksRemoved: res.links.removed.length, linksRetyped: res.links.retyped.length, unpaid: res.unpaid.map((q) => ({ line: q.line + 1, text: q.text })) }));
    const nq = (i) => N.sents[i], oq = (i) => O.sents[i];
    const worse = res.claims.changed.filter(({ r, o }) => r.st.state === '부족' && o.st.state !== '부족'), better = res.claims.changed.filter(({ r, o }) => o.st.state === '부족' && r.st.state !== '부족');
    const sum = [`claims +${res.claims.added.length} −${res.claims.removed.length}`, worse.length ? `claims that lost support ${worse.length}` : '', better.length ? `claims that gained support ${better.length}` : '', `links +${res.links.added.length} −${res.links.removed.length}${res.links.retyped.length ? ' relation changed ' + res.links.retyped.length : ''}`, res.unpaid.length ? `raises that lost their answer ${res.unpaid.length}` : ''].filter(Boolean);
    console.log(`argument changes since ${ref}: ${sum.join(', ')}${oldRec ? '' : ` (no record at ${ref}, so every link counts as new)`}`);
    const sec = (title, list, f) => { if (list.length) console.log(`\n${title} ${list.length}\n` + list.slice(0, 30).map(f).join('\n') + (list.length > 30 ? `\n  … ${list.length - 30} more` : '')); };
    sec('claims that lost support', worse, ({ r, o }) => `  L${r.q.line + 1} [${enLabel(o.kind)}·${enLabel(o.st.state)} → ${enLabel(r.kind)}·${enLabel(r.st.state)}] ${short(r.q.text, 70)} — ${r.st.note}`);
    sec('claims that gained support', better, ({ r, o }) => `  L${r.q.line + 1} [${enLabel(o.st.state)} → ${enLabel(r.st.state)}] ${short(r.q.text, 70)}`);
    sec('other claims whose kind or state changed', res.claims.changed.filter((x) => !worse.includes(x) && !better.includes(x)), ({ r, o }) => `  L${r.q.line + 1} [${enLabel(o.kind)}·${enLabel(o.st.state)} → ${enLabel(r.kind)}·${enLabel(r.st.state)}] ${short(r.q.text, 70)}`);
    sec('new claims', res.claims.added, (r) => `  L${r.q.line + 1} [${enLabel(r.kind)}·${enLabel(r.st.state)}] ${short(r.q.text, 70)}`);
    sec('removed claims', res.claims.removed, (r) => `  old L${r.q.line + 1} [${enLabel(r.kind)}] ${short(r.q.text, 70)}`);
    sec('raises that lost their answer (had one before)', res.unpaid, (q) => `  L${q.line + 1} ${short(q.text, 80)}`);
    sec('links whose relation changed', res.links.retyped, ({ e, n }) => `  ${relName(e.type)} → ${relName(n.type)}: L${nq(n.a).line + 1} → L${nq(n.b).line + 1} ${short(nq(n.a).text, 50)}`);
    sec('links cut (both sentences remain)', res.links.removed.filter((x) => !x.gone), ({ e }) => `  ${relName(e.type)}: L${nq(map.get(e.a).j).line + 1} ${short(oq(e.a).text, 40)} → L${nq(map.get(e.b).j).line + 1} ${short(oq(e.b).text, 40)}`);
    const goneN = res.links.removed.filter((x) => x.gone).length;
    if (goneN) console.log(`\nlinks gone with deleted sentences ${goneN}`);
    sec('new links', res.links.added, (e) => `  ${relName(e.type)}: L${nq(e.a).line + 1} ${short(nq(e.a).text, 40)} → L${nq(e.b).line + 1} ${short(nq(e.b).text, 40)}`);
    return;
  }
  if (cmd === 'reviews') {
    const S = sentLinks(file, text), rows = reviewsFor(S.sents, S.rec);
    if (json) return console.log(JSON.stringify(rows.map((x) => ({ id: x.r.id, page: x.r.page, type: x.r.type, author: x.r.author, comment: x.r.comment, quote: x.r.quote, line: x.q ? x.q.line + 1 : null, sentence: x.q ? x.q.text : null, state: x.changed ? 'revised' : x.q ? 'unchanged' : 'sentence not found' }))));
    const n = (f) => rows.filter(f).length;
    console.log(`review comments ${rows.length}: unchanged ${n((x) => x.q && !x.changed)}, revised ${n((x) => x.changed)}, sentence not found ${n((x) => !x.q)}`);
    for (const x of rows) console.log(`  ${x.r.id} [${x.changed ? 'revised' : x.q ? 'unchanged' : 'not found'}] ${x.q ? 'L' + (x.q.line + 1) : '—'} p. ${x.r.page} ${enLabel(x.r.type)}${x.r.author ? ' · ' + x.r.author : ''}: ${x.r.comment || '(no comment)'}${x.r.quote ? `\n      “${short(x.r.quote, 70)}”` : ''}`);
    return;
  }
  if (cmd === 'export') {
    // check before export: the note's own checks plus its claims without what their kind needs (when it has records)
    const items = exportCheck(text, readRec(file));
    try {
      const G = supportGraph(), S = G.load(path.resolve(file));
      if (S && S.rec && Array.isArray(S.rec.links) && S.rec.links.length) {
        for (const r of claimReport(S.sents, S.paras, S.rec, S.R.edges, (i) => proofTree(path.resolve(file) + '#' + i, G.next), S.R.ext))
          if (r.st.state === '부족') items.push({ line: r.q.line, group: 'check', kind: 'claim', msg: `unsupported (${enLabel(r.kind)}): ${short(r.q.text, 50)} — ${r.st.note}` });
      }
    } catch (e) { if (process.env.WT_DEBUG) console.error(e); /* a note without records: text checks only */ }
    // page budget (track_budget): the CLI cannot lay the note out, so it uses the character estimate; the Obsidian command measures
    if (a && a.budget) {
      for (const x of a.budget.per) if (x.budget != null && x.pages > x.budget) items.push({ line: 0, group: 'check', kind: 'length', msg: `${x.name}: about ${x.pages.toFixed(1)} pages by character count, target ${x.budget} (exact value: the Obsidian command)` });
      if (a.budget.totalBudget && a.budget.total > a.budget.totalBudget) items.push({ line: 0, group: 'check', kind: 'length', msg: `whole note about ${a.budget.total.toFixed(1)} pages by character count, target ${a.budget.totalBudget}` });
    }
    items.sort((x, y) => EXPORT_GROUPS.indexOf(x.group) - EXPORT_GROUPS.indexOf(y.group) || x.line - y.line);
    if (json) return console.log(JSON.stringify(items.map((x) => Object.assign({}, x, { line: x.line + 1 }))));
    const n = (g) => items.filter((x) => x.group === g).length;
    console.log(`check before export: broken ${n('broken')}, unfinished ${n('unfinished')}, check ${n('check')}`);
    for (const g of EXPORT_GROUPS) { const xs = items.filter((x) => x.group === g); if (!xs.length) continue; console.log(`\n## ${g}`); for (const x of xs) console.log(`  L${x.line + 1} [${x.kind}] ${x.msg}`); }
    return;
  }
  if (cmd === 'claims') {
    // claim table: every claim of a note, or of a paper (main.tex and its \input files), with its state and evidence
    const files = TEX ? [path.resolve(file)].concat(texInputs(text).map((f) => path.join(path.dirname(path.resolve(file)), f)).filter((f) => fs.existsSync(f))) : [path.resolve(file)];
    const G = supportGraph(), rows = [];
    for (const f of files) {
      const S = G.load(f); if (!S) continue;
      for (const r of claimReport(S.sents, S.paras, S.rec, S.R.edges, (i) => proofTree(f + '#' + i, G.next), S.R.ext)) {
        const q = r.q, tree = r.tree, st = r.st;
        const ev = st.evidence.slice(0, 3).map((n) => { const k = n.key.lastIndexOf('#'), S2 = G.load(n.key.slice(0, k)), q2 = S2 && S2.sents[Number(n.key.slice(k + 1))]; return q2 ? `${path.basename(n.key.slice(0, k))} L${q2.line + 1} ${short(q2.text, 40)}` : ''; });
        const pl = st.planned.slice(0, 3).map((n) => `[slot ${n.info ? enLabel(n.info.state || '미착수') : '?'}] ${n.info ? short(n.info.desc, 40) : n.key.slice(5)}`);
        rows.push({ file: path.basename(f), line: q.line + 1, head: q.head, text: q.text, kind: r.kind, state: st.state, note: st.note, chain: tree.length, evidence: ev.concat(pl) });
      }
    }
    if (json) return console.log(JSON.stringify(rows));
    const n = (s0) => rows.filter((r) => r.state === s0).length;
    console.log(`claims ${rows.length}: backed ${n('갖춤')}, planned ${n('예정')}, unsupported ${n('부족')}, premise ${n('전제')}\n`);
    console.log('| place | claim | kind | state | support or what is missing | evidence (end) |\n| --- | --- | --- | --- | --- | --- |');
    for (const r of rows) console.log(`| ${r.file} L${r.line} | ${short(r.text, 70).replace(/\|/g, '/')} | ${enLabel(r.kind)} | ${enLabel(r.state)} | ${r.note} | ${r.evidence.join('<br>').replace(/\|/g, '/')} |`);
    return;
  }
  if (cmd === 'proof') {
    // what supports sentence S (or the first sentence on line N), followed to the end
    const S = sentLinks(file, text); let i = opt('--s') != null ? Number(opt('--s')) : null;
    if (i == null && opt('--line')) { const q = S.sents.find((z) => z.line === Number(opt('--line')) - 1); i = q ? q.i : null; }
    if (i == null) { console.error('--s S or --line N'); process.exit(2); }
    return console.log(describeProof(file, i));
  }
  if (cmd === 'brief') {
    const ln = opt('--line'); return console.log(brief(file, text, a, ln != null ? Number(ln) - 1 : null));
  }
  if (cmd === 'gaps') {
    // --since rec: lines changed since the commit the record was last written at (edits made outside an agent too)
    let since = opt('--since', 'HEAD'); if (since === 'rec') since = readRec(file).commit || 'HEAD';
    const r = gaps(file, text, a, since, rest.includes('--all'));
    if (json) return console.log(JSON.stringify({ kind: r.kind, missing: r.missing, stale: r.stale, sum: r.sum, text: r.text }));
    console.log(r.text); if (r.sum.length) console.log(`\nfor the report: ${r.sum.join(', ')}`);
    return;
  }
  if (cmd === 'check') {
    const res = { mode: a.mode, rows: a.rows.map((r) => ({ id: r.id, n: r.list.length, status: r.status, def: a.defs.has(r.id) ? a.defs.get(r.id) + 1 : null })), checks: a.checks.map((c) => ({ kind: c.kind, line: c.unit.line + 1, msg: c.msg })) };
    if (json) return console.log(JSON.stringify(res));
    console.log(`items ${res.rows.length}, checks ${res.checks.length}`);
    for (const r of res.rows) console.log(`  ${r.id}: ${r.n} lines, ${r.def ? 'definition L' + r.def : 'no definition found'}${r.status ? ', ' + r.status : ''}`);
    for (const c of res.checks) console.log(`  [${c.kind}] L${c.line} ${c.msg}`);
    const I = intents(file, text), recd = [...I.L.byPara.values()];
    console.log(`\nintent records ${recd.length}/${I.paras.length} paragraphs`);
    for (const u of I.L.unpaid) console.log(`  unanswered promise: ${pLabel(u.from)} "${u.what}"`);
    for (const [idx, x] of I.L.byPara) if (x.changed) console.log(`  paragraph changed (check the intent again): ${pLabel(I.paras[idx])}`);
    for (const [idx, x] of I.L.byPara) for (const b of x.basis) if (!b.p) console.log(`  basis not found: ${pLabel(I.paras[idx])} → ${b.note || ''} ${short(b.at && b.at.text, 50)}`);
    for (const e of I.L.orphans) console.log(`  record whose paragraph is gone: ${short(e.at.text, 60)}`);
    return;
  }
  if (cmd === 'impact') {
    const ref = opt('--since', 'HEAD');
    const dir = path.dirname(path.resolve(file));
    let oldText;
    try {
      const root = execFileSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
      oldText = execFileSync('git', ['-C', root, 'show', `${ref}:${path.relative(root, path.resolve(file))}`], { encoding: 'utf8', maxBuffer: 64 << 20 });
    } catch (e) { console.error(`could not read git ${ref}: ${e.message.split('\n')[0]}`); process.exit(1); }
    const d = diffLines(oldText, text);
    const old = load(file, oldText).a;
    const changed = d.added.filter((i) => a.units.some((u) => u.line === i));
    const report = { since: ref, changed: [], removedDefinitions: [], removedConclusions: [] };
    for (const i of changed) {
      const c = context(a, i);
      report.changed.push({ line: i + 1, role: c.role, text: short(c.text, 160), defines: c.defines, dependents: c.dependents.map((e) => ({ line: e.from + 1, type: e.type, item: e.item || null, text: short(lines[e.from], 100) })) });
    }
    for (const i of d.removed) {
      for (const [id, dl] of old.defs) if (dl === i && !(a.defs.has(id))) report.removedDefinitions.push({ item: id, oldLine: i + 1, text: short(d.A[i]) });
      if (old.rel.role.get(i) === 'need') report.removedConclusions.push({ oldLine: i + 1, text: short(d.A[i]) });
    }
    // an edited conclusion shows up as removed + added; only report conclusions whose count went down
    const needs = (x) => [...x.rel.role.values()].filter((r) => r === 'need').length;
    if (needs(a) >= needs(old)) report.removedConclusions = [];
    // paragraphs with intent records that the edit touched, and records whose paragraph is gone
    const I = intents(file, text);
    const touched = [...new Set(changed.map((i) => paraAt(I.paras, i)).filter(Boolean))];
    report.intent = touched.filter((p) => I.L.byPara.has(p.idx) || I.L.payoffs.has(p.idx) || I.L.usedBy.has(p.idx)).map((p) => describeIntent(I, p));
    report.lostRecords = I.L.orphans.map((e) => short(e.at.text, 80));
    report.unpaid = I.L.unpaid.map((u) => ({ para: u.from.idx, line: u.from.start + 1, what: u.what }));
    const S = sentLinks(file, text), ch = new Set(changed);
    report.sentLinks = S.sents.filter((q) => ch.has(q.line)).map((q) => ({ s: q.i, line: q.line + 1, text: short(q.text, 100), links: describeSentLinks(S, q.i) })).filter((x) => x.links.length);
    report.lostLinks = S.R.lost.map((l) => short((l.a.text || (l.a.at && l.a.at.text)), 40) + ' → ' + short((l.b.text || (l.b.at && l.b.at.text)), 40));
    const tp = new Set(changed.map((i) => (paraAt(S.paras, i) || {}).idx));
    report.incoming = incoming(file, S.paras).filter((x) => !x.p || tp.has(x.p.idx)).map((x) => ({ from: x.from, text: short(x.text, 80), para: x.p ? x.p.idx : null, type: x.type }));
    if (json) return console.log(JSON.stringify(report));
    console.log(`lines changed since ${ref}: ${report.changed.length}`);
    for (const c of report.changed) {
      console.log(`\nL${c.line} [${ROLE_NAME[c.role] || c.role || '-'}] ${c.text}`);
      if (c.defines.length) console.log(`  definition line of: ${c.defines.join(', ')} → read again every line that uses it`);
      for (const e of c.dependents.slice(0, 25)) console.log(`  leaning line L${e.line} ${EDGE_NAME[e.type] || e.type}${e.item ? ' ' + e.item : ''}: ${e.text}`);
      if (c.dependents.length > 25) console.log(`  … ${c.dependents.length - 25} more`);
    }
    for (const r of report.removedDefinitions) console.log(`\nremoved definition: ${r.item} (old L${r.oldLine}) ${r.text}`);
    for (const r of report.removedConclusions) console.log(`\nremoved conclusion: old L${r.oldLine} ${r.text}`);
    if (report.intent.length) console.log('\nchanged paragraphs with intent records (check that intent, basis and promises still hold)\n' + report.intent.join('\n\n'));
    for (const t of report.lostRecords) console.log(`\nintent record whose paragraph is gone: ${t}`);
    for (const u of report.unpaid) console.log(`\nunanswered promise: P${u.para} L${u.line} "${u.what}"`);
    if (report.sentLinks.length) console.log('\nchanged sentences with recorded links (check that the relation still holds; if not, rewrite with wt.js links --set)\n' + report.sentLinks.map((x) => `S${x.s} L${x.line} ${x.text}\n` + x.links.join('\n')).join('\n'));
    for (const t of report.lostLinks) console.log(`\nlink whose sentence is gone: ${t}`);
    if (report.incoming.length) console.log('\nchanged paragraphs other notes lean on (check that their sentences still hold)\n' + report.incoming.map((x) => `  [${noteName(x.from)}] ${x.text} → ${x.para != null ? 'P' + x.para : 'paragraph not found'} (${relName(x.type)})`).join('\n'));
    return;
  }
  console.error('unknown command ' + cmd); process.exit(2);
}
main();
