#!/usr/bin/env node
'use strict';
// Writing Tracker tests: plain Node, no framework. `node tests/run.js` (or `npm test`); `UPDATE=1 node tests/run.js`
// rewrites the golden outputs in tests/expected/. Exit 1 on any failure.
//
// The CLI runs on a temporary copy of tests/fixtures/vault (with a `.obsidian` folder, which is how wt.js finds the
// vault root) and with HOME pointed at a temporary folder, so the real vault is never read or written.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const WT = path.join(ROOT, 'wt.js');
const FIX = path.join(__dirname, 'fixtures');
const EXPECTED = path.join(__dirname, 'expected');
const UPDATE = !!process.env.UPDATE;
const core = require(path.join(ROOT, 'obsidian-plugin', 'core.js'));

// ---------- tiny harness ----------
let pass = 0, fail = 0, known = 0;
const failures = [];
function check(name, fn) {
  try { fn(); pass++; } catch (e) { fail++; failures.push(`${name}: ${e.message}`); console.log(`  FAIL ${name}\n       ${e.message.split('\n').join('\n       ')}`); }
}
// a known bug: the assertion is expected to fail today. If it starts passing, the mark must be removed (counts as a failure).
function knownBug(name, why, fn) {
  let ok = true; try { fn(); } catch (e) { ok = false; }
  if (ok) { fail++; failures.push(`${name}: marked as a known bug but now passes; remove the mark`); console.log(`  FAIL ${name} (known bug now passes: remove the knownBug mark)`); }
  else { known++; console.log(`  KNOWN BUG ${name} — ${why}`); }
}
function eq(a, b, msg) { if (a !== b) throw new Error(`${msg || 'not equal'}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); }
function ok(c, msg) { if (!c) throw new Error(msg || 'assertion failed'); }
function has(text, needle, msg) { if (!String(text).includes(needle)) throw new Error(`${msg || 'missing text'}: ${JSON.stringify(needle)} not in output:\n${String(text).slice(0, 1200)}`); }
function section(t) { console.log(`\n${t}`); }

// ---------- temp vault ----------
// realpath: git reports real paths, and wt.js compares them with the given path (see the symlink known bug below)
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wt-test-')));
const VAULT = path.join(TMP, 'vault');
const HOME = path.join(TMP, 'home');
function freshVault(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.cpSync(path.join(FIX, 'vault'), dir, { recursive: true });
  fs.mkdirSync(path.join(dir, '.obsidian'), { recursive: true });
  return dir;
}
freshVault(VAULT); fs.mkdirSync(HOME, { recursive: true });
const REPORT = path.join(VAULT, 'notes', '가상 보정 보고서.md');
const PROPOSAL = path.join(VAULT, 'notes', '가상 연구 제안서.md');
const WIKI = path.join(VAULT, 'Wiki', '가상 위키 로그.md');
const ENV = Object.assign({}, process.env, { HOME, WT_VAULT: VAULT, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', TZ: 'UTC', LANG: 'C.UTF-8' });
delete ENV.WT_DEBUG;
const norm = (s) => String(s).split(TMP).join('<TMP>').replace(/\r\n/g, '\n');
function wt(args, opts = {}) {
  const r = spawnSync(process.execPath, [WT, ...args], { cwd: opts.cwd || TMP, env: ENV, encoding: 'utf8' });
  return { code: r.status, out: norm(r.stdout), err: norm(r.stderr) };
}
function wtOk(args) { const r = wt(args); if (r.code !== 0) throw new Error(`wt.js ${args.join(' ')} exited ${r.code}: ${r.err}`); return r.out; }
const wtJson = (args) => JSON.parse(wtOk([...args, '--json']));
const read = (f) => fs.readFileSync(f, 'utf8');

// =====================================================================
section('core: sentences and paragraphs');
const reportText = read(REPORT), proposalText = read(PROPOSAL);
const rParas = core.paragraphs(reportText), rSents = core.sentences(reportText, rParas);
check('sentence split at Korean endings (임. / 음.)', () => {
  eq(rSents[0].text, '센서 보정은 측정 오차를 줄이는 기본 절차임.');
  eq(rSents[1].text, '그러나 현장 장비는 보정 주기가 일정하지 않음.');
});
check('no split inside numbers (0.5도) or after et al.', () => {
  ok(rSents.some((q) => q.text === '예를 들어 온도 센서는 한 달에 0.5도씩 어긋남.'), 'decimal split');
  const s = core.sentences('Kim et al. 2020 found it. Next one here.');
  eq(s.length, 2); eq(s[0].text, 'Kim et al. 2020 found it.');
});
check('table with 표: caption is one paragraph; caption and rows are sentences', () => {
  const t = rParas.find((p) => p.kind === 'table');
  ok(t, 'no table paragraph'); eq(t.caption, '표: 보정 전후 평균 오차');
  eq(rSents.filter((q) => q.para === t.idx && q.kind === 'caption').length, 1);
  eq(rSents.filter((q) => q.para === t.idx && q.kind === 'row').length, 3);
});
check('검토 메모 section is skipped (no sentences, kept in .skipped)', () => {
  ok(!rSents.some((q) => q.text.includes('제출본에서 빠지는')), 'memo sentence present');
  ok(rParas.skipped.some((x) => x.text.includes('제출본에서 빠지는')), 'memo not kept as skipped');
});
check('track_skip in frontmatter skips a named section', () => {
  const t = '---\ntrack_skip: ["부록 초안"]\n---\n\n## 본문\n\n본문 문장임.\n\n## 부록 초안\n\n빠질 문장임.\n';
  const s = core.sentences(t);
  eq(s.length, 1); eq(s[0].text, '본문 문장임.');
});
check('list items are paragraphs; a short item with deeper items is a heading', () => {
  const t = '## 절\n\n- 구성 요소\n  - 첫째 항목임.\n  - 둘째 항목임.\n';
  const p = core.paragraphs(t);
  eq(p.length, 2); eq(p[0].head, '절 · 구성 요소');
});

// =====================================================================
section('core: guessed sentence relations (connectives and structure)');
const rel = (text) => { const s = core.sentences(text); return { s, e: core.sentenceRelations(s, null) }; };
const edge = (R, a, b) => R.e.find((e) => e.a === a && e.b === b);
for (const [word, type] of [['그러나', '대조'], ['하지만', '대조'], ['따라서', '정리'], ['예를 들어', '예시'], ['즉', '풀어씀'], ['특히', '풀어씀'], ['또한', '이어서'], ['아울러', '이어서'], ['왜냐하면', '이유']]) {
  check(`connective ${word} → ${type} (${core.REL_EN[type]})`, () => {
    const R = rel(`## 절\n\n첫 문장은 기준을 말함. ${word} 둘째 문장이 이어짐.\n`);
    const e = edge(R, 1, 0); ok(e, 'no edge S1→S0'); eq(e.type, type); eq(e.how, 'connective');
  });
}
check('…때문임 at the end → reason of the sentence before', () => {
  const R = rel('## 절\n\n오차가 줄었음. 주기를 지켰기 때문임.\n');
  eq(edge(R, 1, 0).type, '이유');
});
check('citation [n] → evidence of the sentence before', () => {
  const R = rel('## 절\n\n센서는 한 달에 어긋남. 공개 자료에서 확인됨 [1].\n');
  const e = edge(R, 1, 0); eq(e.type, '근거'); eq(e.how, 'citation');
});
check('second sentence of a paragraph elaborates the first', () => {
  const R = rel('## 절\n\n센서는 작음. 무게는 가벼움.\n');
  eq(edge(R, 1, 0).type, '풀어씀');
});
check('"표 1" makes the table caption the evidence of the sentence', () => {
  const R = { s: rSents, e: core.sentenceRelations(rSents, null) };
  const cap = rSents.find((q) => q.kind === 'caption'), q = rSents.find((x) => x.text.startsWith('표 1에서'));
  const e = edge(R, cap.i, q.i); ok(e, 'no caption → sentence edge'); eq(e.type, '근거');
});
check('table rows elaborate the caption-led table', () => {
  const R = { s: rSents, e: core.sentenceRelations(rSents, null) };
  const rows = rSents.filter((q) => q.kind === 'row');
  ok(rows.slice(1).every((r) => R.e.some((e) => e.a === r.i && e.how === 'table')), 'rows not linked');
});

// =====================================================================
section('core: track analysis (definitions, statuses, checks, relations)');
const yaml = require('js-yaml');
const fmOf = (t) => yaml.load(/^---\n([\s\S]*?)\n---/.exec(t)[1]);
const A = core.analyze(proposalText, fmOf(proposalText), null);
const L = (n) => n - 1;  // 1-based line → 0-based
const row = (id) => A.rows.find((r) => r.id === id);
check('mode track with 4 items', () => { eq(A.mode, 'track'); eq(A.rows.map((r) => r.id).join(','), 'Q1,N1,N2,N3'); });
check('definition: heading "### Q1." is Q1\'s definition line', () => eq(A.defs.get('Q1'), L(16)));
check('definition: gloss N1(…: …) beats the first mention', () => eq(A.defs.get('N1'), L(22)));
check('status: N1 used early, N2 not paid off, N3 not found, Q1 fine', () => {
  eq(row('N1').status, 'used early'); eq(row('N2').status, 'not paid off'); eq(row('N3').status, 'not found'); eq(row('Q1').status, '');
});
check('coverage per ## section (Q1 in all three; the title section first)', () => eq(row('Q1').per.join(','), '0,2,1,1'));
check('term check: banned name 자동 결정', () => { const c = A.checks.filter((x) => x.kind === 'term'); eq(c.length, 1); eq(c[0].unit.line, L(34)); });
check('number check: 참여 기관 3 vs 4', () => {
  const c = A.checks.filter((x) => x.kind === 'number'); eq(c.length, 2);
  has(c[0].msg, '2 values (3, 4)');
});
check('definition check: 드리프트 first appears without an explanation', () => {
  const c = A.checks.filter((x) => x.kind === 'definition'); eq(c.length, 1); eq(c[0].unit.line, L(28));
});
check('relation: "2장" refers to the "## 2." heading', () => ok(A.rel.edges.some((e) => e.type === 'refers' && e.from === L(40) && e.to === L(26))));
check('relation: trailing (Q1) addresses Q1', () => ok(A.rel.edges.some((e) => e.type === 'addresses' && e.from === L(30) && e.item === 'Q1')));
check('relation: uses → definition line', () => ok(A.rel.edges.some((e) => e.type === 'uses' && e.from === L(42) && e.to === L(22))));
check('context(): leans on N1 and Q1', () => { const c = core.context(A, L(30)); eq(c.dependsOn.length, 2); eq(c.role, 'statement'); });
check('expandRanges and whole-token match', () => {
  eq(core.expandRanges('Q1~Q3'), 'Q1 Q2 Q3'); eq(core.expandRanges('A01~A03'), 'A01 A02 A03'); eq(core.expandRanges('문제 2·3'), '문제 2 문제 3');
  ok(!core.tokenRe('Q1').test('Q12')); ok(core.tokenRe('Q1').test('(Q1)')); ok(!core.tokenRe('문제 1').test('문제 10'));
});
const RA = core.analyze(reportText, fmOf(reportText), null);
check('citation [1] → reference entry line under 참고문헌', () => ok(RA.rel.edges.some((e) => e.type === 'cites' && e.item === '[1]' && e.to === L(42))));
check('citation [3] in the skipped 검토 메모 is not a missing reference', () => eq(RA.checks.filter((c) => c.kind === 'citation').length, 0));
check('strong word 최초 without a citation is a check', () => {
  const c = RA.checks.filter((x) => x.kind === 'evidence'); eq(c.length, 1); eq(c[0].unit.line, L(30));
});
check('a missing entry is a citation check', () => {
  const t = '## 본문\n\n자료가 있음 [1]. 다른 자료도 있음 [2].\n\n## 참고문헌\n\n\\[1\\] 가상 문헌.\n';
  const c = core.analyze(t, {}, null).checks.filter((x) => x.kind === 'citation'); eq(c.length, 1); has(c[0].msg, '[2]');
});

// =====================================================================
section('core: names, kinds, anchors, records');
check('display labels are English for stored Korean keys', () => {
  eq(core.REL_EN['회수'], 'answers'); eq(core.REL_EN['정리'], 'summarizes'); eq(core.REL_EN['풀어씀'], 'elaborates'); eq(core.REL_EN[core.REL_BACK['예시']], 'general claim');
  eq(core.relLabel('대조'), 'contrast');
  eq(core.enLabel('갖춤'), 'backed'); eq(core.enLabel('미착수'), 'not started'); eq(core.enLabel('주장'), 'claim'); eq(core.enLabel('전제'), 'premise');
  ok(core.REL.every((k) => core.REL_EN[k] && core.REL_EN[core.REL_BACK[k]]), 'a relation without an English name');
  ok(Object.keys(core.LABEL).every((k) => /^[a-z -]+$/.test(core.LABEL[k])), 'a non-English label');
});
check('input names map back to stored keys', () => {
  eq(core.REL_FROM_EN.answers, '회수'); eq(core.REL_FROM_EN['pays off'], '회수'); eq(core.REL_FROM_EN['응답'], '회수'); eq(core.REL_FROM_EN.contrast, '대조');
  eq(core.fromLabel('claim', core.ROLES), '주장'); eq(core.fromLabel('Not Started', core.SLOT_STATES), '미착수'); eq(core.fromLabel('주장', core.ROLES), '주장');
});
check('noteKind by path, type, tags and track', () => {
  eq(core.noteKind('a/Wiki/x.md', {}), 'source'); eq(core.noteKind('a/000_X MOC.md', {}), 'none');
  eq(core.noteKind('a/x.md', { type: 'proposal' }), 'sent'); eq(core.noteKind('a/x.md', { track: ['Q1'] }), 'sent');
  eq(core.noteKind('a/x.md', { tags: ['log/research-journal'] }), 'raw'); eq(core.noteKind('a/x.md', {}), 'para');
  eq(core.noteKind('a/2026 연구 일지.md', {}), 'source');
});
check('sentence anchors: same text, edited text (changed), deleted (null)', () => {
  const at = core.sAnchorOf(rSents[2]);
  eq(core.resolveSent(rSents, at).s.i, 2); eq(core.resolveSent(rSents, at).changed, false);
  const edited = core.sentences(reportText.replace('기준이 필요함.', '기준이 꼭 필요함.'));
  const r = core.resolveSent(edited, at); ok(r && r.changed, 'edited sentence not found as changed');
  const gone = core.sentences(reportText.replace('따라서 보정 주기를 자동으로 판정하는 기준이 필요함.', '전혀 다른 내용을 새로 적었음.'));
  eq(core.resolveSent(gone, at), null);
});
const REC = JSON.parse(read(path.join(VAULT, '.wt', 'notes', '가상 보정 보고서.md.json')));
const RR = core.recordedRelations(rSents, REC, new Map([['notes/가상 연구 제안서.md', core.paragraphs(proposalText)]]), null, null);
check('recorded links resolve: 8 in the note, 1 with another note, none lost', () => { eq(RR.edges.length, 8); eq(RR.ext.length, 1); eq(RR.lost.length, 0); ok(RR.ext[0].p && RR.ext[0].p.start === L(22)); });
check('linkIntents: 7 records, one unpaid promise, one payoff', () => {
  const I = core.linkIntents(rParas, REC, null); eq(I.byPara.size, 7); eq(I.unpaid.length, 1); eq(I.unpaid[0].what, '적용 범위 검증'); ok(I.payoffs.has(5));
});
check('claims by kind: judgment backed (sums up), fact backed (evidence), fact unsupported', () => {
  const rows = core.claimReport(rSents, rParas, REC, RR.edges, (i) => core.proofTree(i, (k) => core.supportersIn(RR.edges, k).map((x) => ({ key: x.j, type: x.type }))), RR.ext);
  eq(rows.map((r) => `${r.q.i}:${r.kind}:${r.st.state}`).join(' '), '2:판단:갖춤 10:사실:갖춤 11:사실:부족');
});
check('a sentence in a skipped section does not count as a lost link', () => {
  const memo = '그러나 이 문단은 제출본에서 빠지는 메모임 [3].';
  const rec = { links: [{ a: { h: 'x', text: memo, line: 35 }, b: core.sAnchorOf(rSents[0]), type: '근거' }] };
  eq(core.recordedRelations(rSents, rec, null, null, null).lost.length, 0);
});
check('lintRecord: loop and no reason', () => {
  const s = core.sentences('## 절\n\n첫 주장임. 둘째 주장임.\n');
  const rules = core.lintRecord(s, { edges: [{ a: 0, b: 1, type: '근거', why: 'x' }, { a: 1, b: 0, type: '풀어씀' }] }, {}).map((x) => x.rule);
  eq(rules.sort().join(','), 'cycle,nowhy');
});
check('lintRecord: doubtful evidence, and none when the sentence has a number', () => {
  const s = core.sentences('## 절\n\n첫 주장임. 둘째 주장임. 오차는 3 줄었음.\n');
  eq(core.lintRecord(s, { edges: [{ a: 0, b: 1, type: '근거', why: 'x' }] }, {}).map((x) => x.rule).join(','), 'weakev');
  eq(core.lintRecord(s, { edges: [{ a: 2, b: 1, type: '근거', why: 'x' }] }, {}).length, 0);
});
check('exportCheck: checkbox reference, hand-numbered caption, unknown @tab:, uncited entry', () => {
  const t = '## 본문\n\n@tab:none 참조함 [1].\n\n표 1. 손 번호\n\n| a |\n| - |\n\n---\n\n## 참고문헌\n\n- [1] 가상 문헌.\n\\[2\\] 다른 가상 문헌.\n';
  const k = core.exportCheck(t, null).map((x) => x.group + ':' + x.kind);
  for (const want of ['broken:reference', 'broken:references', 'broken:caption', 'check:references']) ok(k.includes(want), `${want} missing in ${k.join(', ')}`);
});
check('exportCheck: @eq: labels from SRP Citations (% {#eq:x} in a display equation) are known', () => {
  const t = '## 본문\n\n$$\nE = mc^2 % {#eq:energy}\n$$\n\n@eq:energy와 @eq:none 참조함.\n';
  const r = core.exportCheck(t, null).filter((x) => x.kind === 'reference').map((x) => x.msg);
  eq(r.length, 1); has(r[0], '@eq:none');
});
check('exportCheck: nothing in a review-memo section is checked (as in the rest of the tracker)', () => {
  const t = '## 본문\n\n주장임 [1].\n\n## 검토 메모\n\n이 문장은 [3]을 인용함. @tab:none\n\n---\n\n## 참고문헌\n\n\\[1\\] 가상 문헌.\n';
  const k = core.exportCheck(t, null);
  eq(k.filter((x) => x.group === 'broken').length, 0, k.map((x) => x.msg).join(' | '));
});
check('texParse: sentences, caption, comments and math skipped', () => {
  const t = '\\documentclass{article}\n\\begin{document}\n\\section{Intro}\nWe study drift. It grows slowly.\n% a comment line.\n\\begin{equation}\nx = 1.\n\\end{equation}\n\\begin{figure}\n\\caption{Error before and after.}\\label{fig:a}\n\\end{figure}\n\\end{document}\n';
  const P = core.texParse(t);
  const texts = P.sents.map((q) => q.text);
  ok(texts.includes('We study drift.') && texts.includes('It grows slowly.'), texts.join(' | '));
  ok(texts.some((x) => x.includes('Error before and after')), 'caption missing');
  ok(!texts.some((x) => /comment|x = 1/.test(x)), 'comment or math read as a sentence');
});

// =====================================================================
section('CLI: exit codes');
check('no arguments → exit 2', () => eq(wt([]).code, 2));
check('unknown command → exit 2', () => eq(wt(['nope', REPORT]).code, 2));
check('context/check on a .tex file → exit 2', () => { const f = path.join(TMP, 'x.tex'); fs.writeFileSync(f, 'a'); eq(wt(['check', f]).code, 2); });
check('intent --set with an unknown role fails', () => {
  const f = path.join(TMP, 'bad.json'); fs.writeFileSync(f, JSON.stringify([{ para: 0, role: 'nonsense', intent: 'x' }]));
  ok(wt(['intent', REPORT, '--set', f]).code !== 0);
});
check('links --set with an unknown type fails and writes nothing', () => {
  const before = read(path.join(VAULT, '.wt', 'notes', '가상 보정 보고서.md.json'));
  const f = path.join(TMP, 'badl.json'); fs.writeFileSync(f, JSON.stringify([{ from: 1, to: 0, type: 'nonsense' }]));
  ok(wt(['links', REPORT, '--set', f]).code !== 0); eq(read(path.join(VAULT, '.wt', 'notes', '가상 보정 보고서.md.json')), before);
});

section('CLI: --json facts');
check('check --json (track note)', () => {
  const j = wtJson(['check', PROPOSAL]);
  eq(j.mode, 'track'); eq(j.rows.length, 4); eq(j.checks.map((c) => c.kind).sort().join(','), 'definition,number,number,term');
  eq(j.rows.find((r) => r.id === 'N1').def, 22);
});
check('check --json (wiki note tracks the notes it links)', () => {
  const j = wtJson(['check', WIKI]); eq(j.mode, 'links'); eq(j.rows.map((r) => r.id).sort().join(','), 'notes/가상 보정 보고서.md,notes/가상 연구 제안서.md');
});
check('sents --json: 16 sentences, memo excluded', () => {
  const j = wtJson(['sents', REPORT]); eq(j.length, 16); ok(!j.some((q) => q.text.includes('메모임')));
});
check('links --json: 8 links with stored Korean keys', () => {
  const j = wtJson(['links', REPORT]); eq(j.links.length, 8); eq(j.lost.length, 0);
  eq(j.links.map((l) => l.type).sort().join(','), ['근거', '근거', '근거', '근거', '대조', '예시', '이유', '정리'].sort().join(','));
});
check('paras --json: 10 paragraphs, 7 with intents', () => { const j = wtJson(['paras', REPORT]); eq(j.length, 10); eq(j.filter((p) => p.intent).length, 7); });
check('context --json --line 30 (proposal)', () => { const j = wtJson(['context', PROPOSAL, '--line', '30']); eq(j.dependsOn.length, 2); eq(j.paragraph.start, 30); });
check('claims --json: 3 claims, 1 unsupported', () => { const j = wtJson(['claims', REPORT]); eq(j.length, 3); eq(j.filter((r) => r.state === '부족').length, 1); });
check('cover --json: totals', () => { const j = wtJson(['cover', REPORT]); eq(j.total.n, 3); eq(j.total.ok, 2); eq(j.total.weak, 1); eq(j.total.reach, 2); });
check('export --json: uncited entry 2 and the unsupported claim; [3] in the memo is not checked (since 0.11.1)', () => {
  const j = wtJson(['export', REPORT]);
  eq(j.map((x) => `${x.group}:${x.kind}:${x.line}`).join(' '), 'check:claim:28 check:references:43');
});
check('lint --json: one "no reason", one "doubtful evidence"', () => {
  const j = wtJson(['lint', REPORT]); eq(j[0].items.map((x) => x.rule).sort().join(','), 'nowhy,weakev');
});
check('lint on a folder finds the record under it', () => has(wtOk(['lint', path.join(VAULT, 'notes')]), 'links 8 · loop 0, direction 0, duplicate 0, no reason 1, doubtful evidence 1'));
check('gaps --json --all (report)', () => {
  const j = wtJson(['gaps', REPORT, '--all']); eq(j.kind, 'sent'); eq(j.missing, 4);
  has(j.sum.join(', '), 'unsupported claims 1');
});
check('gaps --all (wiki): one line without a source', () => has(wtOk(['gaps', WIKI, '--all']), 'lines without a source 1'));
check('kind of each fixture note', () => {
  has(wtOk(['kind', REPORT]), 'sentence-record:'); has(wtOk(['kind', PROPOSAL]), 'sentence-record:'); has(wtOk(['kind', WIKI]), 'source-record:');
});
check('proof --s 10 reaches the table row', () => { const o = wtOk(['proof', REPORT, '--s', '10']); has(o, '↳ evidence:'); has(o, '| 보정 후 | 0.3 |'); has(o, '↳ reason:'); });
check('English labels in text output (no stored Korean keys shown)', () => {
  const o = wtOk(['links', REPORT]) + wtOk(['claims', REPORT]) + wtOk(['paras', REPORT]);
  for (const w of ['contrast', 'summarizes', 'evidence', 'example', 'reason', 'judgment', 'backed', 'unsupported', '[claim]', '[background]']) has(o, w);
  for (const k of ['대조 →', '정리 →', '[주장]', '[배경]', '갖춤', '부족']) ok(!o.includes(k), `stored key shown: ${k}`);
});
// A link recorded in the report as "proposal P2 is the evidence of report S2" prints in the proposal with the arrow
// toward P2 (the CLI's incoming() had the direction the wrong way round until 0.11.1; the plugin's was right).
check('links on the proposal: incoming link direction (was inverted before 0.11.1)', () => {
  const o = wtOk(['links', PROPOSAL]);
  has(o, 'links from other notes to this note 1');
  has(o, '← evidence P2 L22');
});
// brief names links from other notes in English (it printed the stored Korean key until 0.11.1).
check('brief: links from other notes use English names (Korean key before 0.11.1)', () => {
  const o = wtOk(['brief', PROPOSAL, '--line', '22']);
  has(o, 'leaning on this paragraph 1');
  ok(!/\] (근거|주장):/.test(o), 'Korean key shown');
});

section('CLI: writing records (on a fresh copy)');
check('intent --set + links --set reproduce the committed record', () => {
  const V2 = freshVault(path.join(TMP, 'vault2'));
  const recF = path.join(V2, '.wt', 'notes', '가상 보정 보고서.md.json');
  fs.rmSync(recF);
  const f = path.join(V2, 'notes', '가상 보정 보고서.md');
  has(wtOk(['intent', f, '--set', path.join(FIX, 'intent.json')]), 'recorded 7 paragraphs');
  has(wtOk(['links', f, '--set', path.join(FIX, 'links.json')]), 'recorded 9 links (kept 0 earlier)');
  const strip = (r) => { const x = JSON.parse(r); delete x.updated; delete x.commit; return JSON.stringify(x); };
  eq(strip(read(recF)), strip(read(path.join(FIX, 'vault', '.wt', 'notes', '가상 보정 보고서.md.json'))), 'record differs');
});
check('links --set replaces only links leaving the listed sentences; accepts old and Korean names', () => {
  const V3 = freshVault(path.join(TMP, 'vault3')), f = path.join(V3, 'notes', '가상 보정 보고서.md');
  const j = path.join(TMP, 'l3.json');
  fs.writeFileSync(j, JSON.stringify([{ from: 13, to: 10, type: '이유', why: '원인' }, { from: 11, to: 10, type: 'pays off', why: 'x' }, { from: 12, to: 10, type: '응답', why: 'y' }]));
  has(wtOk(['links', f, '--set', j]), 'recorded 3 links (kept 8 earlier)');
  const L3 = JSON.parse(wtOk(['links', f, '--json'])).links;
  eq(L3.length, 10); eq(L3.filter((l) => l.type === '회수').length, 2);
  ok(L3.find((l) => l.from === 13).why === '원인', 'S13 link not replaced');
});
check('slot --set, holes, fill', () => {
  const V4 = freshVault(path.join(TMP, 'vault4')), f = path.join(V4, 'notes', '가상 보정 보고서.md');
  const j = path.join(TMP, 's4.json'); fs.writeFileSync(j, JSON.stringify([{ id: 'm1', desc: '야외 장비 결과', state: 'running', line: 30 }]));
  has(wtOk(['slot', f, '--set', j]), 'recorded 1 slots');
  has(wtOk(['slot', f]), 'm1 [running] L30 야외 장비 결과');
  has(wtOk(['holes', f]), 'slots 1');
  has(wtOk(['fill', f, '--slot', 'm1', '--s', '12']), 'slot m1 ← S12');
  has(wtOk(['slot', f]), 'm1 [filled]');
});

section('CLI: git-based commands (impact, gaps --since, argdiff)');
check('impact / gaps / argdiff after an edit', () => {
  const V5 = freshVault(path.join(TMP, 'vault5')), f = path.join(V5, 'notes', '가상 보정 보고서.md');
  const git = (...a) => execFileSync('git', ['-C', V5, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...a], { env: ENV, stdio: 'pipe' });
  git('init', '-q'); git('add', '-A'); git('commit', '-q', '-m', 'fixture');
  // reword the claim S10 slightly, delete the "because" sentence S13
  fs.writeFileSync(f, read(f).replace('이는 제안한 기준이 효과적임을 보여 줌.', '이는 제안한 기준이 매우 효과적임을 보여 줌.').replace('오차가 줄어든 것은 보정 주기를 지켰기 때문임.\n\n', ''));
  const im = wtJson(['impact', f]);
  eq(im.changed.length, 1); eq(im.changed[0].line, 26);
  eq(im.lostLinks.length, 1); ok(im.sentLinks.length === 1 && im.sentLinks[0].links.some((x) => x.includes('(sentence changed since recorded)')), 'changed sentence links');
  const g = wtJson(['gaps', f]); has(g.text, 'lines changed since HEAD: 1'); has(g.sum.join(', '), 'lost links 1');
  const d = wtJson(['argdiff', f]); eq(d.linksRemoved, 1); eq(d.claimsAdded.length, 0); eq(d.claimsRemoved.length, 0);
  // the same note reached through a symlinked folder (as macOS /var → /private/var): git's top is the real path,
  // and wt.js takes path.relative(gitTop, givenPath), which then climbs out of the repository
  const link = path.join(TMP, 'vault5-link'); fs.symlinkSync(V5, link);
  check('impact through a symlinked path (failed before 0.11.1)', () => {
    eq(wtJson(['impact', path.join(link, 'notes', '가상 보정 보고서.md')]).changed.length, 1);
  });
});

// =====================================================================
section('golden outputs (tests/expected; UPDATE=1 rewrites)');
const GOLDEN = [
  ['check-proposal', ['check', PROPOSAL]],
  ['check-wiki', ['check', WIKI]],
  ['sents-report', ['sents', REPORT]],
  ['links-report', ['links', REPORT]],
  ['paras-report', ['paras', REPORT]],
  ['claims-report', ['claims', REPORT]],
  ['cover-report', ['cover', REPORT]],
  ['lint-report', ['lint', REPORT]],
  ['export-report', ['export', REPORT]],
  ['gaps-report', ['gaps', REPORT, '--all']],
  ['proof-report-s10', ['proof', REPORT, '--s', '10']],
  ['brief-report-l27', ['brief', REPORT, '--line', '27']],
  ['context-proposal-l30', ['context', PROPOSAL, '--line', '30']],
];
fs.mkdirSync(EXPECTED, { recursive: true });
for (const [name, args] of GOLDEN) {
  check(`golden ${name}`, () => {
    const out = wtOk(args), again = wtOk(args);
    eq(again, out, 'output differs between two runs');
    ok(!out.includes('<TMP>') && !out.includes(os.homedir()), 'output holds an absolute path');
    const file = path.join(EXPECTED, name + '.txt');
    if (UPDATE) { fs.writeFileSync(file, out); return; }
    if (!fs.existsSync(file)) throw new Error(`no ${path.relative(ROOT, file)} (run UPDATE=1 node tests/run.js)`);
    const want = read(file);
    if (want !== out) {
      const a = want.split('\n'), b = out.split('\n'); let k = 0; while (k < a.length && a[k] === b[k]) k++;
      throw new Error(`differs from ${path.relative(ROOT, file)} at line ${k + 1}:\n  expected: ${a[k]}\n  got:      ${b[k]}`);
    }
  });
}

// =====================================================================
section('build');
check('node --check obsidian-plugin/main.js', () => execFileSync(process.execPath, ['--check', path.join(ROOT, 'obsidian-plugin', 'main.js')], { stdio: 'pipe' }));
check('./build.sh output equals the committed main.js and manifest.json', () => {
  const B = path.join(TMP, 'build');
  fs.mkdirSync(B);
  fs.copyFileSync(path.join(ROOT, 'build.sh'), path.join(B, 'build.sh'));
  fs.copyFileSync(path.join(ROOT, 'manifest.json'), path.join(B, 'manifest.json'));
  fs.cpSync(path.join(ROOT, 'obsidian-plugin'), path.join(B, 'obsidian-plugin'), { recursive: true });
  execFileSync('sh', [path.join(B, 'build.sh')], { stdio: 'pipe' });
  eq(read(path.join(B, 'obsidian-plugin', 'main.js')) === read(path.join(ROOT, 'obsidian-plugin', 'main.js')), true, 'main.js is stale: run ./build.sh');
  eq(read(path.join(B, 'obsidian-plugin', 'manifest.json')) === read(path.join(ROOT, 'obsidian-plugin', 'manifest.json')), true, 'obsidian-plugin/manifest.json is stale: run ./build.sh');
});
check('manifest version is listed in versions.json', () => {
  const m = JSON.parse(read(path.join(ROOT, 'manifest.json'))), v = JSON.parse(read(path.join(ROOT, 'versions.json')));
  ok(Object.prototype.hasOwnProperty.call(v, m.version), `versions.json has no ${m.version}`);
});

// =====================================================================
fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed, ${known} known bugs${UPDATE ? ' (golden outputs rewritten)' : ''}`);
if (fail) { console.log('\nfailures:\n  ' + failures.join('\n  ')); process.exit(1); }
