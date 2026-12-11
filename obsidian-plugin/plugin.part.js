'use strict';
// Writing Tracker. Side panel that keeps a long document consistent while you write:
// setup/payoff coverage, lines to re-check after a definition or source changes, term and number
// consistency, required links, unsupported strong claims, undefined first mentions, and lines
// changed since a saved checkpoint.
const { Plugin, ItemView, MarkdownView, TFile, setTooltip, PluginSettingTab, Setting, Notice, SuggestModal, Modal, MarkdownRenderer, Component, loadPdfJs, normalizePath } = require('obsidian');
const PAPER_VIEW = 'writing-tracker-paper', PDF_VIEW = 'writing-tracker-pdf';

const VIEW = 'writing-tracker-view';
/*__CORE__*/
// The panel's own entry: frontmatter from Obsidian's cache, links resolved by Obsidian.
function analyzeNote(app, file, text) {
  const fm = (app.metadataCache.getFileCache(file) || {}).frontmatter || {};
  return analyze(text, fm, (link) => { const d = app.metadataCache.getFirstLinkpathDest(link, file.path); return d ? d.path : null; });
}

// ---------- editor: mark the sentences connected to the one under the cursor ----------
const { ViewPlugin, Decoration, WidgetType } = require('@codemirror/view');
const { StateEffect } = require('@codemirror/state');
const { editorInfoField } = require('obsidian');
const refreshEffect = StateEffect.define();
class RelLabel extends WidgetType {
  constructor(t, cls) { super(); this.t = t; this.cls = cls || 'wt-s-label'; }
  eq(o) { return o.t === this.t && o.cls === this.cls; }
  toDOM() { const el = document.createElement('span'); el.className = this.cls; el.textContent = this.t; return el; }
  ignoreEvent() { return true; }
}
// Summary at the end of the current sentence: its links by direction and name.
function linkSummary(labels, cur) {
  const up = new Map(), down = new Map();
  for (const [j, ts] of labels) for (const t of ts) { const m = j < cur ? up : down; m.set(t, (m.get(t) || 0) + 1); }
  const fmt = (m) => [...m].map(([t, n]) => (n > 1 ? `${t} ${n}` : t)).join(' · ');
  const parts = [];
  if (up.size) parts.push('↑ ' + fmt(up));
  if (down.size) parts.push('↓ ' + fmt(down));
  return parts.join('   ');
}
function sentenceExtension(plugin) {
  return ViewPlugin.fromClass(class {
    constructor(view) { this.decorations = Decoration.none; this.build(view); }
    update(u) { if (u.docChanged || u.selectionSet || u.focusChanged || u.transactions.some((t) => t.effects.some((e) => e.is(refreshEffect)))) this.build(u.view); }
    build(view) {
      this.decorations = Decoration.none;
      const info = view.state.field(editorInfoField, false), file = info && info.file;
      if (!file || view.state.doc.length > 400000) return;
      const g = plugin.graph(file.path, view.state.doc.toString());
      const head = view.state.selection.main.head, ln = view.state.doc.lineAt(head);
      const s = sentenceAt(g.sents, ln.number - 1, head - ln.from);
      if (view.hasFocus) plugin.onSentence(file.path, s ? s.i : null);
      if (!s || !plugin.data.sentOn) return;
      const pos = (q) => { const l = view.state.doc.line(q.line + 1); return [l.from + Math.min(q.from, l.length), l.from + Math.min(q.to, l.length)]; };
      const labels = new Map();
      for (const e of g.edges) {
        let j, t; if (e.a === s.i) { j = e.b; t = relLabel(REL_BACK[e.type]); } else if (e.b === s.i) { j = e.a; t = relLabel(e.type); } else continue;
        if (!labels.has(j)) labels.set(j, new Set()); labels.get(j).add(t);
      }
      const ranges = [];
      const [cf, ct] = pos(s); if (ct > cf) ranges.push(Decoration.mark({ class: 'wt-s-cur' }).range(cf, ct));
      if (labels.size) {
        const far = (g.ext || []).filter((x) => x.s === s.i).length;
        ranges.push(Decoration.widget({ widget: new RelLabel(linkSummary(labels, s.i) + (far ? `   other notes ${far}` : ''), 'wt-s-sum'), side: 1 }).range(ct));
      } else if ((g.ext || []).some((x) => x.s === s.i)) {
        ranges.push(Decoration.widget({ widget: new RelLabel(`other notes ${(g.ext || []).filter((x) => x.s === s.i).length}`, 'wt-s-sum'), side: 1 }).range(ct));
      }
      for (const [j, ts] of labels) {
        const [f, t] = pos(g.sents[j]); if (t <= f) continue;
        ranges.push(Decoration.widget({ widget: new RelLabel([...ts].join('·')), side: -1 }).range(f));
        ranges.push(Decoration.mark({ class: 'wt-s-rel' }).range(f, t));
      }
      this.decorations = Decoration.set(ranges, true);
    }
  }, { decorations: (v) => v.decorations });
}

// ---------- reading view: the same marks as the editor (2026-12-01 user: reading and editing views must not differ) ----------
// Rendered blocks carry their source lines (data-wt-ls / data-wt-le). A sentence is found in its block by its text
// (letters and digits only, so Markdown marks, citations and spacing do not matter); the current one and the ones
// linked to it get the editor's tint and underline (CSS highlights, no DOM change) and the editor's labels.
const RV_KEEP = /[\p{L}\p{N}]/u;
function rvNorm(t) {
  return (t || '').replace(/@(?:tab|fig|box|def|hyp|rq):[\w\-.ㄱ-힝]+/g, ' ').replace(/\$[^$]*\$/g, ' ').replace(/\[\[([^\]|]*\|)?([^\]]*)\]\]/g, '$2').replace(/\^\[[^\]]*\]|\[\^[^\]]*\]/g, ' ').split('').filter((c) => RV_KEEP.test(c)).join('').toLowerCase();
}
// a block's text as one letters-and-digits string, with each character's text node and offset
function rvIndex(block) {
  const w = document.createTreeWalker(block, NodeFilter.SHOW_TEXT, { acceptNode: (n) => (n.parentElement && n.parentElement.closest('.wt-rv-mark, .callout-icon, .copy-code-button') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT) });
  let str = ''; const at = [];
  for (let n = w.nextNode(); n; n = w.nextNode()) { const v = n.nodeValue; for (let k = 0; k < v.length; k++) if (RV_KEEP.test(v[k])) { str += v[k].toLowerCase(); at.push([n, k]); } }
  return { str, at };
}
// where a sentence sits in an indexed block: [from, to) in the index, searching from `start`
function rvFind(ix, text, start) {
  const n = rvNorm(text); if (!n) return null;
  const head = n.slice(0, Math.min(14, n.length));
  const a = ix.str.indexOf(head, start); if (a < 0) return null;
  const tail = n.slice(-Math.min(10, n.length));
  let z = ix.str.indexOf(tail, a + Math.max(0, n.length - tail.length - 30));
  if (z < 0 || z - a > n.length * 1.6 + 40) z = Math.min(ix.str.length, a + n.length) - tail.length;
  return [a, Math.min(ix.str.length, z + tail.length)];
}
function rvRange(ix, f, t) {
  if (f >= t || !ix.at[f] || !ix.at[t - 1]) return null;
  const r = document.createRange(); r.setStart(ix.at[f][0], ix.at[f][1]); r.setEnd(ix.at[t - 1][0], ix.at[t - 1][1] + 1); return r;
}
// the rendered blocks of a reading view that hold source line `line`
const rvBlocks = (root, line) => [...root.querySelectorAll('[data-wt-ls]')].filter((b) => line >= Number(b.dataset.wtLs) && line <= Number(b.dataset.wtLe));
// sentences of a block, each with its place in the block's index
function rvLocate(root, g, line) {
  const out = [];
  for (const b of rvBlocks(root, line)) {
    const ls = Number(b.dataset.wtLs), le = Number(b.dataset.wtLe), ix = rvIndex(b);
    let pos = 0;
    for (const q of g.sents) { if (q.line < ls || q.line > le) continue; const r = rvFind(ix, q.text, pos); if (r) { out.push({ q, b, ix, f: r[0], t: r[1] }); pos = r[0] + 1; } }
  }
  return out;
}
function rvClear(root) {
  for (const e of root.querySelectorAll('.wt-rv-mark')) e.remove();
  if (window.CSS && CSS.highlights) { CSS.highlights.delete('wt-rv-cur'); CSS.highlights.delete('wt-rv-rel'); }
}
function rvPaint(plugin, view) {
  const root = view.previewMode && view.previewMode.containerEl; if (!root || !view.file) return;
  rvClear(root);
  if (!plugin.data.sentOn || !window.CSS || !CSS.highlights || typeof Highlight === 'undefined') return;
  const cur = plugin.cur && plugin.cur.path === view.file.path ? plugin.cur.i : null; if (cur == null) return;
  const g = plugin.graph(view.file.path, view.data); const s = g.sents[cur]; if (!s) return;
  const labels = new Map();
  for (const e of g.edges) { let j, t; if (e.a === s.i) { j = e.b; t = relLabel(REL_BACK[e.type]); } else if (e.b === s.i) { j = e.a; t = relLabel(e.type); } else continue; if (!labels.has(j)) labels.set(j, new Set()); labels.get(j).add(t); }
  const placeOf = (q) => rvLocate(root, g, q.line).find((x) => x.q.i === q.i) || null;
  const curR = [], relR = [], marks = [];
  const c = placeOf(s);
  if (c) {
    const r = rvRange(c.ix, c.f, c.t); if (r) curR.push(r);
    const far = (g.ext || []).filter((x) => x.s === s.i).length;
    const sum = labels.size ? linkSummary(labels, s.i) + (far ? `   other notes ${far}` : '') : far ? `other notes ${far}` : '';
    if (sum && r) marks.push({ end: true, r: r.cloneRange(), text: sum, cls: 'wt-s-sum' });
  }
  for (const [j, ts] of labels) {
    const x = placeOf(g.sents[j]); if (!x) continue;  // not rendered yet (reading view draws only the part near the screen)
    const r = rvRange(x.ix, x.f, x.t); if (!r) continue;
    relR.push(r); marks.push({ end: false, r: r.cloneRange(), text: [...ts].join('·'), cls: 'wt-s-label' });
  }
  CSS.highlights.set('wt-rv-cur', new Highlight(...curR));
  CSS.highlights.set('wt-rv-rel', new Highlight(...relR));
  for (const m of marks) {
    const el = document.createElement('span'); el.className = m.cls + ' wt-rv-mark'; el.textContent = m.text;
    if (!m.end) { m.r.collapse(true); m.r.insertNode(el); continue; }
    // the summary goes after the sentence's closing marks (] ) . ,) and outside a citation or link it ends in
    let node = m.r.endContainer, off = m.r.endOffset;
    if (node.nodeType === 3) { while (off < node.nodeValue.length && /[\])\.,;:!?」’"'\s]/.test(node.nodeValue[off]) && !(/\s/.test(node.nodeValue[off]) && off + 1 < node.nodeValue.length && !/[\])\.,;:!?]/.test(node.nodeValue[off + 1]))) off++; }
    const host = node.parentElement && node.parentElement.closest('.srp-cite, .srp-xref, a, sup');
    if (host) {
      const nx = host.nextSibling, mm = nx && nx.nodeType === 3 ? /^[\])\.,;:!?」’"']+/.exec(nx.nodeValue) : null;
      if (mm) { nx.splitText(mm[0].length); nx.after(el); } else host.after(el);
    }
    else { const r = document.createRange(); r.setStart(node, off); r.collapse(true); r.insertNode(el); }
  }
}
// the sentence under a click in a reading view
function rvSentenceAt(plugin, view, evt) {
  const root = view.previewMode && view.previewMode.containerEl; if (!root || !view.file) return null;
  const block = evt.target.closest && evt.target.closest('[data-wt-ls]'); if (!block || !root.contains(block)) return null;
  const pt = document.caretRangeFromPoint ? document.caretRangeFromPoint(evt.clientX, evt.clientY) : null; if (!pt) return null;
  const pre = document.createRange(); pre.setStart(block, 0); pre.setEnd(pt.startContainer, pt.startOffset);
  const off = pre.toString().split('').filter((ch) => RV_KEEP.test(ch)).length;
  const g = plugin.graph(view.file.path, view.data);
  const hits = rvLocate(root, g, Number(block.dataset.wtLs)).filter((x) => x.b === block);
  let best = null; for (const h of hits) if (h.f <= off) best = h; return best ? best.q : null;
}

function projectOf(path) {
  const p = path.split('/');
  if (p[0] === '01_Projects' && p.length > 2) return p[1].replace(/^\d+_/, '');
  if (p[0] === '04_Archive') return 'Archive · ' + (p.length > 3 ? p[p.length - 2 - (p[p.length - 2] === 'Cards' ? 1 : 0)] : p[1]).replace(/^\d+_/, '');
  return p.length > 1 ? p[0].replace(/^\d+_/, '') : 'Vault';
}

// Markdown emphasis shown as plain text in the panel; sentence records keep the raw text, so anchors do not change.
const unmarkStr = (t) => t.replace(/\*\*|__|==/g, '').replace(/(^|[^\w*])\*(?=\S)([^*]+?)\*(?!\w)/g, '$1$2').replace(/`([^`]+)`/g, '$1');
function unmarkText(root) {
  const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = w.nextNode(); n; n = w.nextNode()) { if (!/[*_=`]/.test(n.nodeValue)) continue; const v = unmarkStr(n.nodeValue); if (v !== n.nodeValue) n.nodeValue = v; }
  for (const e of root.querySelectorAll('[aria-label]')) { const a = e.getAttribute('aria-label'); if (/[*_=`]/.test(a)) { const v = unmarkStr(a); if (v !== a) e.setAttribute('aria-label', v); } }
}
class TrackerView extends ItemView {
  constructor(leaf, plugin) { super(leaf); this.plugin = plugin; this.selected = null; this.cursorLine = -1; }
  getViewType() { return VIEW; }
  getDisplayText() { return 'Tracker'; }
  getIcon() { return 'list-checks'; }
  async onOpen() {
    // the panel shows sentences as plain text: drop Markdown marks (**bold**, __bold__, ==mark==, `code`) wherever they appear,
    // including text drawn later by async blocks (2026-12-01 user: "no ** marks on the right side either")
    this.unmarkObs = new MutationObserver(() => unmarkText(this.contentEl));
    this.unmarkObs.observe(this.contentEl, { childList: true, subtree: true, characterData: true });
    this.render();
  }
  label(id, mode) { return mode === 'track' ? id : id.split('/').pop().replace(/\.md$/, ''); }
  get wide() { return false; }  // side panel only (2026-12-01: the wide view was removed)
  secLabel(s) {
    if (this.wide) return s.name === '(top)' ? '(top)' : (s.name || '').replace(/^(\d+\.)\s*연구과제의\s*/, '$1 ').slice(0, 16);
    const m = /^(\d+)/.exec(s.name || ''); return m ? m[1] : (s.name === '(top)' ? '·' : (s.name || '').slice(0, 2));
  }

  block(title, parent) { const b = (parent || this.contentEl).createDiv({ cls: 'wt-block' }); b.createEl('div', { cls: 'wt-head', text: title }); return b; }
  lineRow(parent, file, u, tag, tip) {
    const row = parent.createDiv({ cls: 'wt-row' });
    if (tag) { const t = row.createSpan({ cls: 'wt-tag', text: tag }); if (tip) setTooltip(t, tip); }
    row.createSpan({ cls: 'wt-line', text: unmarkStr(clean(u.text)).slice(0, this.wide ? 260 : 110) });
    row.onClickEvent(() => this.plugin.jump(file, u.line));
    return row;
  }

  pinned() {
    const s = this.plugin.source || '';
    if (!s.startsWith('note:')) return null;
    const f = this.app.vault.getAbstractFileByPath(s.slice(5));
    return f instanceof TFile ? f : null;
  }

  sourceBar(el) {
    const bar = el.createDiv({ cls: 'wt-top' });
    // project groups: tracked notes (`track` property); archived projects last
    const groups = new Map(), add = (g, value, text) => { if (!groups.has(g)) groups.set(g, []); groups.get(g).push({ value, text }); };
    for (const f of this.app.vault.getMarkdownFiles()) {
      const fm = (this.app.metadataCache.getFileCache(f) || {}).frontmatter;
      if (fm && fm.track) add(projectOf(f.path), 'note:' + f.path, f.basename.replace(/^\d{4}-\d{2}-\d{2} /, ''));
    }
    for (const x of this.plugin.papers()) add('Papers (open as PDF)', 'paper:' + x.main, x.name);
    const keys = [...groups.keys()].sort((a, b) => (a.startsWith('Papers') - b.startsWith('Papers')) || (a.startsWith('Archive') - b.startsWith('Archive')) || a.localeCompare(b));
    const cur = this.plugin.source || '';
    let label = 'Current note';
    if (!cur && this.plugin.paperActive) label = 'Current paper';
    for (const k of keys) for (const o of groups.get(k)) if (o.value === cur) label = `${k} · ${o.text}`;
    if (cur.startsWith('note:') && label === 'Current note') { const pf = this.pinned(); if (pf) label = pf.basename.replace(/^\d{4}-\d{2}-\d{2} /, ''); }
    // a list drawn inside the panel instead of the native popup, so it follows the theme
    const btn = bar.createDiv({ cls: 'wt-src' + (this.menuOpen ? ' is-open' : '') });
    btn.createSpan({ cls: 'wt-src-label', text: label });
    btn.createSpan({ cls: 'wt-src-caret', text: this.menuOpen ? '▴' : '▾' });
    btn.onClickEvent(() => { this.menuOpen = !this.menuOpen; this.render(); });
    if (this.menuOpen) {
      // 2026-12-01: a search box over every note in the vault; with no query, the notes with records (most recent
      // first), then the tracked notes by project and the papers
      const box = el.createDiv({ cls: 'wt-src-list' });
      const q = box.createEl('input', { cls: 'wt-src-search', attr: { type: 'text', placeholder: 'Find by file name (all notes)' } });
      const list = box.createDiv();
      const pick = (value) => {
        this.menuOpen = false;
        if (value.startsWith('paper:')) { this.plugin.openPaper(value.slice(6)); this.render(); return; }
        this.plugin.source = value; this.render();
      };
      const item = (parent, value, text, sub) => {
        const it = parent.createDiv({ cls: 'wt-src-item' + (value === cur ? ' is-active' : '') });
        it.createSpan({ text });
        if (sub) it.createSpan({ cls: 'wt-src-sub', text: sub });
        it.onClickEvent(() => pick(value));
        return it;
      };
      const short = (f) => f.basename.replace(/^\d{4}-\d{2}-\d{2} /, '');
      const draw = () => {
        list.empty();
        const words = q.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
        if (words.length) {
          const hits = this.app.vault.getMarkdownFiles().filter((f) => { const t = f.path.toLowerCase(); return words.every((w) => t.includes(w)); })
            .sort((x, y) => (words.every((w) => y.basename.toLowerCase().includes(w)) - words.every((w) => x.basename.toLowerCase().includes(w))) || y.stat.mtime - x.stat.mtime).slice(0, 40);
          if (!hits.length) list.createDiv({ cls: 'wt-src-group', text: 'No notes found' });
          for (const f of hits) item(list, 'note:' + f.path, short(f), projectOf(f.path));
          return;
        }
        item(list, '', 'Follow the open note or paper');
        const rec = this.plugin.recordedNotes().slice(0, 15);
        if (rec.length) { list.createDiv({ cls: 'wt-src-group', text: 'Notes with records (recent)' }); for (const f of rec) item(list, 'note:' + f.path, short(f), projectOf(f.path)); }
        for (const k of keys) { list.createDiv({ cls: 'wt-src-group', text: k }); for (const o of groups.get(k)) item(list, o.value, o.text); }
      };
      q.addEventListener('input', draw);
      q.addEventListener('keydown', (e) => { if (e.key === 'Enter') { const first = list.querySelector('.wt-src-item'); if (first) first.click(); } if (e.key === 'Escape') { this.menuOpen = false; this.render(); } });
      draw();
      setTimeout(() => q.focus(), 0);
    }
    // a pinned note is named in a strip under the bar, with one click back to following the open note
    const pin = this.pinned();
    if (pin && !this.menuOpen) {
      const st = el.createDiv({ cls: 'wt-pin' });
      st.createSpan({ cls: 'wt-pin-k', text: 'Pinned' });
      st.createSpan({ cls: 'wt-pin-v', text: pin.basename });
      const back = st.createEl('button', { cls: 'wt-ok', text: 'Follow current note' });
      back.onClickEvent(() => { this.plugin.source = ''; this.render(); });
    }
  }

  async render() {
    const el = this.contentEl; el.empty(); el.addClass('wt');
    el.toggleClass('is-wide', this.wide);
    this.sourceBar(el);
    if (!this.pinned() && this.plugin.paperActive) return this.renderPaper(el, this.plugin.paperActive);
    const file = this.pinned() || this.plugin.file;
    if (!file) { el.createEl('p', { text: 'Open a Markdown note to see its tracking.' }); return; }
    const text = await this.app.vault.cachedRead(file);
    const a = analyzeNote(this.app, file, text);
    const paras = paragraphs(text), rec = await this.plugin.readRec(file);
    const L = linkIntents(paras, rec, await this.plugin.otherParas(rec));
    this.last = { file, a, paras, rec, L, text };
    this.recStamp = this.plugin.recStamp(file);
    const t = el.createDiv({ cls: 'wt-title-row' });
    t.createDiv({ cls: 'wt-title', text: file.basename });
    const mb = t.createEl('button', { cls: 'wt-ok' + (this.mapMode ? ' is-on' : ''), text: this.mapMode ? 'Current sentence' : 'Document map' });
    mb.onClickEvent(() => { this.mapMode = !this.mapMode; this.render(); });
    this.brokenStrip(el, file, text, rec, L);
    if (this.mapMode) { this.currentBox = null; return this.renderMap(el); }
    // Paragraph view: its intent, what it stands on, the promises it makes and pays off, what stands on it,
    // and paragraphs that say related things in this note and in other notes.
    this.currentBox = el.createDiv({ cls: 'wt-current' });
    this.relKey = null;
    this.renderCurrent();
  }


  // A paper (PDF or source view active): the sentence clicked last, its paragraph's intent, and its links.
  renderPaper(el, main) {
    const x = this.plugin.papers().find((y) => y.main === main);
    const t = el.createDiv({ cls: 'wt-title-row' });
    const tt = t.createDiv({ cls: 'wt-title-box' });
    tt.createDiv({ cls: 'wt-title', text: x ? x.short : px().basename(main) });
    tt.createDiv({ cls: 'wt-subtitle', text: [x && x.sub, x && x.project, px().basename(this.plugin.pdfOf(main))].filter(Boolean).join(' · ') });
    const cur = this.plugin.paperCur && this.plugin.paperCur.main === main ? this.plugin.paperCur : null;
    if (!cur) { el.createDiv({ cls: 'wt-empty', text: 'Click a sentence in the PDF to see its links' }); return; }
    // records written before the source changed: sentences edited since (their links kept, marked) and links lost
    try {
      const g0 = this.plugin.paperGraph(cur.file), ch = g0.edges.filter((e) => e.changed).length + g0.xf.filter((x) => x.changed).length;
      if (ch || g0.lost) el.createDiv({ cls: 'wt-sub', text: `${px().basename(cur.file)}: links on sentences changed since recorded ${ch}${g0.lost ? ', lost links ' + g0.lost : ''} — the writing agent re-records only the changes with wt.js gaps --since rec` });
    } catch (e) {}
    let g; try { g = this.plugin.paperGraph(cur.file); } catch (e) { el.createDiv({ cls: 'wt-empty', text: 'Could not read: ' + e.message }); return; }
    const q = g.sents[cur.i]; if (!q) return;
    const links = this.plugin.paperLinks(g, cur.i, cur.file);
    const hb = this.block('Current sentence', el);
    hb.createDiv({ cls: 'wt-place', text: px().basename(cur.file) + (q.head ? ' · ' + q.head : '') });
    hb.createDiv({ cls: 'wt-quote', text: q.text.slice(0, this.wide ? 500 : 300) });
    const L = linkIntents(g.paras, g.rec, null).byPara.get(q.para);
    if (L && L.intent) { const it = hb.createDiv({ cls: 'wt-intent' }); it.createSpan({ cls: 'wt-intent-k', text: 'Paragraph intent' }); it.createSpan({ cls: 'wt-intent-v', text: L.intent }); }
    const textOf = (key) => { const k = key.lastIndexOf('#'), f = key.slice(0, k); let q2 = null; try { q2 = this.plugin.paperGraph(f).sents[Number(key.slice(k + 1))]; } catch (e) {} return { place: [f !== cur.file ? px().basename(f) : '', q2 && q2.head !== q.head ? q2.head : ''].filter(Boolean).join(' · '), text: q2 ? q2.text : key, line: q2 ? q2.line : null }; };
    const pick = (key) => { const k = key.lastIndexOf('#'); this.plugin.paperSelect(main, key.slice(0, k), Number(key.slice(k + 1)), true); };
    this.plugin.proofBlock(el, proofTree(cur.file + '#' + cur.i, (k) => this.plugin.paperSupport(k)), cur.file + '#' + cur.i, textOf, pick, true);
    const n = links.list.length + links.notes.length;
    const lb = this.block(n ? `Linked sentences ${n}` : 'Linked sentences', el);
    if (!n) lb.createDiv({ cls: 'wt-empty', text: g.edges.length || g.xf.length || g.inc.length ? 'None' : 'No records in this file (the writing agent adds them with wt.js links)' });
    this.plugin.linkRows(lb, main, cur.file, cur.i, links, this.wide);
    // unproven claims across the paper
    const un = [];
    for (const f of this.plugin.paperFiles(main)) { let g2; try { g2 = this.plugin.paperGraph(f); } catch (e) { continue; } for (const r of claimReport(g2.sents, g2.paras, g2.rec, g2.edges || [], (i) => proofTree(f + '#' + i, (k) => this.plugin.paperSupport(k)))) if (r.st.state === '부족') un.push({ key: f + '#' + r.q.i, place: px().basename(f) + (r.q.head ? ' · ' + r.q.head : ''), text: r.q.text, note: r.st.note }); }
    this.plugin.unprovedBlock(el, un, pick);
  }

  // The sentence under the cursor and the sentences it is connected to, each named by how it relates
  // to this one (evidence, elaborates, raises, …). Nothing to confirm: the panel only shows.
  renderCurrent() {
    if (!this.currentBox || !this.last || (this.last.file !== this.plugin.file && !this.pinned())) return;
    if (this.mapMode) return;
    const box = this.currentBox; box.empty();
    const { a, file, paras, L } = this.last;
    const g = this.plugin.graphs.get(file.path) || this.plugin.graph(file.path, this.last.text);  // the editor's live text wins
    const cur = this.plugin.cur && this.plugin.cur.path === file.path ? this.plugin.cur.i : null;
    const s = cur != null ? g.sents[cur] : null;
    this.curSent = s;
    if (!s) { this.curLines = null; box.createDiv({ cls: 'wt-empty', text: 'Put the cursor in a sentence to see its links' }); return; }
    const p = g.paras[s.para];
    const head = this.block('Current sentence', box);
    if (s.head) head.createDiv({ cls: 'wt-place', text: s.head });
    head.createDiv({ cls: 'wt-quote', text: s.text.slice(0, this.wide ? 500 : 220) });
    const x = L.byPara.get(p.idx);
    if (x && x.intent) { const it = head.createDiv({ cls: 'wt-intent' }); it.createSpan({ cls: 'wt-intent-k', text: 'Paragraph intent' }); it.createSpan({ cls: 'wt-intent-v', text: x.intent }); }
    // citation checks of this sentence (wt.js cite): weak or since-changed ones in red, the rest quiet
    for (const c of (g.cites || []).filter((z) => z.s === s.i)) {
      const st = citeState(c), row = head.createDiv({ cls: 'wt-cite' + (st ? ' is-todo' : '') });
      row.createSpan({ cls: 'wt-cite-k', text: `Citation [${c.n}] ${st || CITE_NAME[c.verdict] || c.verdict}` });
      if (c.note) row.createSpan({ cls: 'wt-cite-v', text: c.note });
      setTooltip(row, `Checked ${c.checked}${c.level ? ' · read up to ' + c.level : ''}${c.changed ? ' · sentence changed since the check' : ''}${c.source ? '\n' + c.source : ''}`);
    }

    // connections: sentence relations, plus the line analysis (definitions, citations, chapters) moved onto sentences
    const links = new Map(), whys = new Map(), changed = new Set();
    const addLink = (j, label) => { if (j == null || j === s.i) return; if (!links.has(j)) links.set(j, new Set()); links.get(j).add(label); };
    for (const e of g.edges) {
      const j = e.a === s.i ? e.b : e.b === s.i ? e.a : null; if (j == null) continue;
      addLink(j, relLabel(e.a === s.i ? REL_BACK[e.type] : e.type));
      if (e.why) whys.set(j, e.why); if (e.changed) changed.add(j);
    }
    const firstOn = (line) => { const q = g.sents.find((z) => z.line === line); return q ? q.i : null; };
    const c = context(a, s.line);
    const OUT = { uses: (e) => `${e.item} definition`, addresses: (e) => `${e.item} question`, falsifies: () => 'falsifies', supports: () => 'evidence', cites: (e) => `reference ${e.item}`, refers: (e) => `${e.item}`, evidence: () => 'evidence', relates: (e) => e.item };
    const IN = { uses: (e) => `uses ${e.item}`, addresses: () => 'answer', falsifies: () => 'rejection condition', supports: () => 'conclusion', cites: () => 'citing sentence', refers: () => 'pointing sentence', evidence: () => 'claim', relates: () => 'covered together' };
    for (const e of c.dependsOn) if (e.to != null) addLink(firstOn(e.to), (OUT[e.type] || (() => e.type))(e));
    for (const e of c.dependents) addLink(firstOn(e.from), (IN[e.type] || (() => e.type))(e));
    const order = [...links.keys()].sort((u, v) => u - v);
    // proof chain (same document): what supports this sentence, followed down
    if (g.recorded) {
      const key = (i) => file.path + '#' + i, idx = (k) => Number(k.slice(k.lastIndexOf('#') + 1));
      const tree = proofTree(key(s.i), (k) => supportersIn(g.edges, idx(k)).map((x) => ({ key: key(x.j), type: x.type, why: x.why })).concat(plannedSupporters(g.planned || [], idx(k), file.path)));
      this.plugin.proofBlock(box, tree, key(s.i), (k) => { const q = g.sents[idx(k)]; return { place: q.head !== s.head ? q.head : '', text: q.text, line: q.line }; }, (k) => { const q = g.sents[idx(k)]; this.plugin.jump(file, q.line, false, q.from); }, false);
    }
    // reference entries ([n] lines, references section) go to their own folded group under the body links
    const refs = order.filter((j) => isRefSent(g.sents[j])), body0 = order.filter((j) => !isRefSent(g.sents[j]));
    const blk = this.block(body0.length ? `Linked sentences ${body0.length}` : 'Linked sentences', box);
    if (!body0.length) blk.createDiv({ cls: 'wt-empty', text: 'None' });
    const max = this.wide ? 60 : 24;
    const relRow = (parent, j) => {
      const q = g.sents[j];
      const r = parent.createDiv({ cls: 'wt-row wt-rel' + (j < s.i ? ' is-before' : ' is-after') });
      r.createSpan({ cls: 'wt-tag', text: [...links.get(j)].join('·') });
      const body = r.createDiv({ cls: 'wt-rel-body' });
      if (q.head && q.head !== s.head) body.createDiv({ cls: 'wt-rel-src', text: q.head });
      body.createDiv({ cls: 'wt-line', text: `L${q.line + 1}  ${q.text.slice(0, this.wide ? 260 : 120)}` });
      if (whys.has(j)) body.createDiv({ cls: 'wt-why', text: whys.get(j) });
      if (changed.has(j)) body.createDiv({ cls: 'wt-sub', text: 'Sentence changed since recorded' });
      r.onClickEvent(() => this.plugin.jump(file, q.line, false, q.from));
    };
    for (const j of body0.slice(0, max)) relRow(blk, j);
    if (body0.length > max) blk.createDiv({ cls: 'wt-empty', text: `${body0.length - max} more` });
    if (refs.length) {
      const fold = blk.createDiv({ cls: 'wt-fold' });
      const hd = fold.createDiv({ cls: 'wt-fold-head' }), fb = fold.createDiv({ cls: 'wt-fold-body' });
      const draw = () => {
        hd.setText(`${this.refOpen ? '▾' : '▸'} References · ${refs.length}`);
        fb.empty();
        if (this.refOpen) for (const j of refs) relRow(fb, j);
      };
      hd.onClickEvent(() => { this.refOpen = !this.refOpen; draw(); });
      draw();
    }
    // other notes: this sentence's links out, and links from other notes into this paragraph
    const far = [];
    for (const x of g.ext || []) if (x.s === s.i) far.push({ note: x.note, line: x.p ? x.p.start : (x.at && x.at.line) || 0, label: relLabel(x.out ? REL_BACK[x.type] : x.type), text: x.p ? x.p.show : (x.at && x.at.text) || '', why: x.why });
    for (const x of this.plugin.incomingFor(file.path)) { const r = resolveAnchor(g.paras, x.at); if (r && r.p.idx === p.idx) far.push({ note: x.from, line: x.line || 0, label: relLabel(x.fromIsA ? x.type : REL_BACK[x.type]), text: x.text || '', why: x.why }); }
    if (far.length) {
      const fb = this.block(`Other notes ${far.length}`, box);
      for (const x of far) {
        const r = fb.createDiv({ cls: 'wt-row wt-rel' });
        r.createSpan({ cls: 'wt-tag', text: x.label });
        const body = r.createDiv({ cls: 'wt-rel-body' });
        body.createDiv({ cls: 'wt-rel-src', text: x.note.split('/').pop().replace(/\.md$/, '') });
        body.createDiv({ cls: 'wt-line', text: unmarkStr(x.text || '').slice(0, this.wide ? 260 : 120) });
        if (x.why) body.createDiv({ cls: 'wt-why', text: x.why });
        r.onClickEvent(() => { const f = this.app.vault.getAbstractFileByPath(x.note); if (f instanceof TFile) this.plugin.jump(f, x.line, true); });
      }
    }
    const kind = KIND_NAME[this.plugin.kindOf(file)];
    if (g.recorded) blk.createDiv({ cls: 'wt-sub', text: `${kind} note · links recorded by the writing agent` + (g.lost ? ` · records whose sentence is gone ${g.lost}` : '') });
    else blk.createDiv({ cls: 'wt-sub', text: `${kind} note · guessed links (no record)` });
    this.curLines = new Set([...order.map((j) => g.sents[j].line), s.line]);
    if (g.recorded) {
      const treeOf = (i) => proofTree('#' + i, (k) => supportersIn(g.edges, Number(k.slice(1))).map((x) => ({ key: '#' + x.j, type: x.type, why: x.why })));
      const un = claimReport(g.sents, g.paras, this.last.rec, g.edges, treeOf, g.ext).filter((r) => r.st.state === '부족').map((r) => ({ key: String(r.q.i), place: r.q.head, text: r.q.text, note: r.st.note }));
      this.plugin.unprovedBlock(box, un, (k) => { const q = g.sents[Number(k)]; this.plugin.jump(file, q.line, false, q.from); });
    }
    // PDF review comments on this sentence (imported with the command; kept in the record)
    const revs = reviewsFor(g.sents, this.last.rec).filter((x) => x.q && x.q.i === s.i);
    if (revs.length) {
      const rb = this.block(`Review comments ${revs.length}`, box);
      for (const x of revs) {
        const r = rb.createDiv({ cls: 'wt-row wt-rel' });
        r.createSpan({ cls: 'wt-tag', text: x.changed ? 'revised' : 'unchanged' });
        const body = r.createDiv({ cls: 'wt-rel-body' });
        body.createDiv({ cls: 'wt-line', text: `p. ${x.r.page} ${enLabel(x.r.type)}${x.r.author ? ' · ' + x.r.author : ''}${x.r.comment ? ': ' + x.r.comment : ''}` });
        if (x.r.quote) body.createDiv({ cls: 'wt-why', text: '“' + x.r.quote + '”' });
      }
    }
  }

  // Broken record (2026-12-01): after the text was rewritten by hand, how much of its record no longer holds — links whose
  // sentence is gone, links matched to a reworded sentence (to read again), paragraphs without an intent — and one
  // button that copies a request to hand to the writing agent. Shown only for notes with a record.
  brokenStrip(el, file, text, rec, L) {
    if (!rec || !Array.isArray(rec.links) || !rec.links.length) return;
    const g = this.plugin.graphs.get(file.path) || this.plugin.graph(file.path, text);
    const lost = typeof g.lost === 'number' ? g.lost : 0;
    const changed = (g.edges || []).filter((e) => e.changed).length + (g.ext || []).filter((x) => x.changed).length;
    const sentsOf = new Set(g.sents.map((q) => q.para));
    const noIntent = g.paras.filter((p) => sentsOf.has(p.idx) && p.kind !== 'figure' && !L.byPara.has(p.idx) && !g.sents.filter((q) => q.para === p.idx).every((q) => isRefSent(q))).length;
    if (!lost && !changed && !noIntent) return;
    const box = el.createDiv({ cls: 'wt-broken' });
    box.createSpan({ cls: 'wt-broken-k', text: 'Record broken' });
    box.createSpan({ cls: 'wt-broken-v', text: [lost ? `lost links ${lost}` : '', changed ? `links to re-read ${changed}` : '', noIntent ? `paragraphs without intent ${noIntent}` : ''].filter(Boolean).join(' · ') });
    const b = box.createEl('button', { cls: 'wt-ok', text: 'Copy request' });
    setTooltip(b, 'Copies a request to fix this note\'s record. Paste it to the writing agent.');
    b.onClickEvent(async () => {
      const req = [`Update this note's record to match its text (do not edit the text): ${file.path}`,
        `- See what is missing: node wt.js gaps "${file.path}" --all`,
        lost ? `- ${lost} links whose sentence is gone: find the sentence with the same meaning in the current text and record it again with wt.js links --set; delete the link if there is none` : '',
        changed ? `- ${changed} links to re-read: check that each changed sentence and its link still hold; record again if so, fix if not` : '',
        noIntent ? `- ${noIntent} paragraphs without intent: read them with wt.js paras and record intents with wt.js intent --set` : ''].filter(Boolean).join('\n');
      try { await navigator.clipboard.writeText(req); new Notice('Request copied'); } catch (e) { new Notice('Could not copy'); }
    });
  }

  // Document map (2026-12-01 layout): one row per paragraph, named by its recorded intent (else its first words),
  // grouped under the ## sections, which fold (the section of the current sentence opens by itself). A dot gives
  // the paragraph's role; a red dot marks a claim without what its kind needs. Arcs join paragraphs whose sentences
  // are linked: faint by default, the current paragraph's in red, a hovered row's in black; an arc to a folded
  // section ends at its heading. The reference list and skipped sections sit folded at the bottom.
  renderMap(el) {
    const { file } = this.last;
    const g = this.plugin.graphs.get(file.path) || this.plugin.graph(file.path, this.last.text);
    const cur = this.plugin.cur && this.plugin.cur.path === file.path ? this.plugin.cur.i : null;
    const curPara = cur != null && g.sents[cur] ? g.sents[cur].para : null;
    const L = linkIntents(g.paras, this.last.rec, null);
    const lines = (this.last.text || '').split('\n');
    // the ## section each paragraph is under
    const secAt = []; let sec = '(top)';
    for (let i = 0; i < lines.length; i++) { const h = /^##\s+(.*)$/.exec(lines[i]); if (h) sec = plain(h[1]); secAt[i] = sec; }
    const refRows = [];
    const sentsOf = new Map(); for (const q of g.sents) { if (!sentsOf.has(q.para)) sentsOf.set(q.para, []); sentsOf.get(q.para).push(q); }
    const nodes = [];
    for (const p of g.paras) {
      const qs = sentsOf.get(p.idx) || []; if (!qs.length) continue;
      if (qs.every((q) => isRefSent(q))) { for (const q of qs) refRows.push({ line: q.line, from: q.from, text: q.text }); continue; }
      const x = L.byPara.get(p.idx);
      nodes.push({ p, qs, sec: secAt[p.start] || '(top)', role: x ? x.role : '', label: x && x.intent ? x.intent : unmarkStr(p.show || qs[0].text) });
    }
    // weak claims (by kind) -> their paragraphs
    // and, per paragraph, its claims and how many reach evidence (evidence or example) down the proof chain (claim coverage)
    const weak = new Set(), claimsIn = new Map();
    try { const key = (i) => '#' + i; for (const r of claimReport(g.sents, g.paras, this.last.rec, g.edges, (i) => proofTree(key(i), (k) => supportersIn(g.edges, Number(k.slice(1))).map((y) => ({ key: key(y.j), type: y.type }))), g.ext)) {
      if (r.st.state === '부족') weak.add(r.q.para);
      if (r.st.state !== '전제') { const c = claimsIn.get(r.q.para) || { n: 0, reach: 0 }; c.n++; if (r.st.evidence.length) c.reach++; claimsIn.set(r.q.para, c); }
    } } catch (e) {}
    // paragraph links from sentence links
    const pa = (i) => (g.sents[i] ? g.sents[i].para : null), seen = new Set(), links = [];
    for (const e of g.edges) { const u = pa(e.a), v = pa(e.b); if (u == null || v == null || u === v) continue; const k = Math.min(u, v) + ':' + Math.max(u, v); if (seen.has(k)) continue; seen.add(k); links.push({ u, v, type: e.type }); }
    // sections and fold state
    const secs = [];
    for (const n of nodes) { if (!secs.length || secs[secs.length - 1].name !== n.sec) secs.push({ name: n.sec, nodes: [] }); secs[secs.length - 1].nodes.push(n); }
    if (!this.mapSecOpen) this.mapSecOpen = new Map();
    const curSec = curPara != null ? (nodes.find((n) => n.p.idx === curPara) || {}).sec : null;
    const isOpen = (name) => (this.mapSecOpen.has(name) ? this.mapSecOpen.get(name) : name === curSec || secs.length <= 3);
    const citeTodo = new Map(); for (const c of g.cites || []) if (citeState(c)) { const pi = g.sents[c.s] && g.sents[c.s].para; if (pi != null) citeTodo.set(pi, (citeTodo.get(pi) || 0) + 1); }
    el.createDiv({ cls: 'wt-mode', text: `paragraphs ${nodes.length} · links ${links.length} (${g.recorded ? 'recorded' : 'guessed'}) · unsupported ${weak.size}${citeTodo.size ? ' · citations to recheck ' + [...citeTodo.values()].reduce((a, b) => a + b, 0) : ''} · red: links of the current paragraph` });
    const legend = el.createDiv({ cls: 'wt-map-legend' });
    for (const r of ['문제', '주장', '근거', '방법', '계획', '정리']) { const it = legend.createSpan({ cls: 'wt-map-leg' }); it.createSpan({ cls: 'wt-map-dot is-' + r }); it.createSpan({ text: enLabel(r) }); }
    { const it = legend.createSpan({ cls: 'wt-map-leg' }); it.createSpan({ cls: 'wt-map-dot is-weak' }); it.createSpan({ text: 'unsupported' }); }
    const wrap = el.createDiv({ cls: 'wt-arcmap' });
    const H = this.wide ? 26 : 24, HH = H + 4, W = this.wide ? 90 : 60;
    const rows = wrap.createDiv({ cls: 'wt-arc-rows', attr: { style: `padding-left:${W}px` } });
    const y = new Map(), rowEls = new Map(); let top = 4;
    for (const sc of secs) {
      const open = isOpen(sc.name);
      const n = sc.nodes.length, nw = sc.nodes.filter((x) => weak.has(x.p.idx)).length;
      const hd = rows.createDiv({ cls: 'wt-arc-head wt-map-sec' + (sc.name === curSec ? ' is-current' : ''), attr: { style: `height:${HH}px` } });
      hd.createSpan({ cls: 'wt-map-caret', text: open ? '▾' : '▸' });
      hd.createSpan({ cls: 'wt-map-secname', text: sc.name });
      const cc = sc.nodes.map((x) => claimsIn.get(x.p.idx)).filter(Boolean), cn = cc.reduce((a, c) => a + c.n, 0), cr = cc.reduce((a, c) => a + c.reach, 0);
      const cnt = hd.createSpan({ cls: 'wt-map-seccount', text: `${n}${cn ? ' · evidence ' + cr + '/' + cn : ''}${nw ? ' · unsupported ' + nw : ''}` });
      if (cn) setTooltip(cnt, `${n} paragraphs · ${cr} of ${cn} claims reach evidence or an example down the proof chain${nw ? ' · unsupported ' + nw : ''}`);
      hd.onClickEvent(() => { this.mapSecOpen.set(sc.name, !open); this.render(); });
      const headY = top + HH / 2; top += HH;
      if (!open) { for (const x of sc.nodes) y.set(x.p.idx, headY); continue; }
      for (const x of sc.nodes) {
        const r = rows.createDiv({ cls: 'wt-arc-row wt-map-row' + (x.p.idx === curPara ? ' is-current' : ''), attr: { style: `height:${H}px;line-height:${H}px` } });
        r.createSpan({ cls: 'wt-map-dot is-' + (weak.has(x.p.idx) ? 'weak' : x.role || 'none') });
        r.createSpan({ cls: 'wt-map-label', text: x.label });
        if (citeTodo.has(x.p.idx)) r.createSpan({ cls: 'wt-map-cite', text: `citations ${citeTodo.get(x.p.idx)}` });
        if (x.qs.length > 1) r.createSpan({ cls: 'wt-map-n', text: String(x.qs.length) });
        setTooltip(r, `L${x.p.start + 1}${x.role ? ' · ' + enLabel(x.role) : ''}${weak.has(x.p.idx) ? ' · unsupported' : ''}\n${unmarkStr(x.p.show || '').slice(0, 300)}`);
        r.onClickEvent(() => this.plugin.jump(file, x.qs[0].line, false, x.qs[0].from));
        y.set(x.p.idx, top + H / 2); top += H; rowEls.set(x.p.idx, r);
      }
    }
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('class', 'wt-arc-svg'); svg.setAttribute('width', String(W)); svg.setAttribute('height', String(top + 4));
    const paths = [];
    for (const a of links) {
      const ya = y.get(a.u), yb = y.get(a.v); if (ya == null || yb == null || ya === yb) continue;
      const d = Math.min(W - 6, 6 + Math.sqrt(Math.abs(yb - ya)) * 2.2);
      const path = document.createElementNS(NS, 'path');
      path.setAttribute('d', `M ${W - 2} ${ya} C ${W - 2 - d} ${ya}, ${W - 2 - d} ${yb}, ${W - 2} ${yb}`);
      path.setAttribute('class', 'wt-arc' + (curPara != null && (a.u === curPara || a.v === curPara) ? ' is-hot' : ''));
      const t = document.createElementNS(NS, 'title'); t.textContent = relLabel(a.type); path.appendChild(t);
      svg.appendChild(path); paths.push({ el: path, a });
    }
    wrap.prepend(svg);
    for (const [i, r] of rowEls) {
      r.addEventListener('mouseenter', () => { for (const p of paths) p.el.toggleClass('is-hover', p.a.u === i || p.a.v === i); });
      r.addEventListener('mouseleave', () => { for (const p of paths) p.el.removeClass('is-hover'); });
    }
    // the reference list and skipped sections (review memos, track_skip): folded groups under the map
    const groups = new Map();
    if (refRows.length) groups.set('References', refRows);
    for (const k of g.sents.skipped || []) { const h = k.head || 'Skipped section'; if (!groups.has(h)) groups.set(h, []); groups.get(h).push(k); }
    // Slots: what is still to be written or measured (wt.js slot), with its state
    const holes = (g.slots || []).filter((z) => !z.fill);
    // Record check (wt.js lint): records that cannot be right as written — loops, reversed answers, duplicates, links
    // without a reason, evidence links whose sentence has no source of its own
    const lint = (g.lint || []).filter((it) => g.sents[it.s[0]]);
    if (lint.length) groups.set('Record check', lint.map((it) => { const q = g.sents[it.s[0]]; return { line: q.line, from: q.from, text: `[${LINT_NAME[it.rule]}] ${it.msg} — ${it.s.map((i) => 'L' + (g.sents[i].line + 1)).join(' · ')} ${q.text}` }; }));
    if (holes.length) groups.set('Slots', holes.map((z) => ({ line: Math.max(0, (Number(z.line) || 1) - 1), from: 0, text: `[${enLabel(z.state || '미착수')}] ${z.desc || z.id}${z.source ? ' (' + z.source + ')' : ''}` })));
    if (!this.mapOpen) this.mapOpen = new Set();
    for (const [h, list] of groups) {
      const box = el.createDiv({ cls: 'wt-fold' });
      const hd = box.createDiv({ cls: 'wt-fold-head' });
      const body = box.createDiv({ cls: 'wt-fold-body' });
      const draw = () => {
        const open = this.mapOpen.has(h);
        hd.setText(`${open ? '▾' : '▸'} ${h} · ${list.length}${h === 'Slots' ? ' (not yet written or measured)' : h === 'Record check' ? ' (records to look at again)' : ' lines (not tracked)'}`);
        body.empty();
        if (!open) return;
        for (const q of list) { const r = body.createDiv({ cls: 'wt-arc-row wt-fold-row' }); r.setText(unmarkStr(q.text)); setTooltip(r, `L${q.line + 1}  ${q.text.slice(0, 300)}`); r.onClickEvent(() => this.plugin.jump(file, q.line, false, q.from || 0)); }
      };
      hd.onClickEvent(() => { if (this.mapOpen.has(h)) this.mapOpen.delete(h); else this.mapOpen.add(h); draw(); });
      draw();
    }
    if (curPara != null && rowEls.get(curPara)) setTimeout(() => rowEls.get(curPara).scrollIntoView({ block: 'center' }), 0);
  }

}




// ---------- LaTeX papers: read where they are, shown read-only with the same sentence links ----------
// A paper is declared in a project MOC: `paper: "~/path/main.tex"`. Records live in the paper repo's .wt/.
const fsx = () => require('fs'), px = () => require('path');
const expandHome = (p) => String(p).replace(/^~(?=\/)/, require('os').homedir());
function gitTop(dir) { try { return require('child_process').execFileSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch (e) { return null; } }
const TEX_ENV = () => Object.assign({}, process.env, { PATH: `/opt/homebrew/bin:/Library/TeX/texbin:/usr/local/bin:/usr/bin:/bin:${process.env.PATH || ''}` });

// Before PDF export (2026-12-03): what breaks in the PDF, what is unfinished, what to check; a row jumps to its line,
// and a button goes on to Obsidian's own Export to PDF.
class ExportCheckModal extends Modal {
  constructor(app, plugin, file, items, pages, canAppendix) { super(app); this.plugin = plugin; this.file = file; this.items = items; this.pages = pages; this.canAppendix = canAppendix; this.appendix = false; }
  onOpen() {
    const { contentEl, titleEl } = this;
    titleEl.setText('Check before PDF export');
    contentEl.addClass('wt-export');
    const n = (g) => this.items.filter((x) => x.group === g).length;
    contentEl.createDiv({ cls: 'wt-export-sum', text: this.items.length ? `Broken ${n('broken')} · Unfinished ${n('unfinished')} · Check ${n('check')}` : 'Nothing to fix for the PDF' });
    const HELP = { broken: 'prints wrong in the PDF', unfinished: 'not written yet', check: 'look again for a shared copy' };
    const NAME = { broken: 'Broken', unfinished: 'Unfinished', check: 'Check' };
    for (const g of EXPORT_GROUPS) {
      const xs = this.items.filter((x) => x.group === g); if (!xs.length) continue;
      const sec = contentEl.createDiv({ cls: 'wt-export-group is-' + (g === 'broken' ? 'broken' : g === 'unfinished' ? 'open' : 'check') });
      sec.createDiv({ cls: 'wt-export-head', text: `${NAME[g]} ${xs.length}` }).createSpan({ cls: 'wt-export-help', text: ' ' + HELP[g] });
      for (const x of xs) {
        const row = sec.createDiv({ cls: 'wt-export-row' });
        row.createSpan({ cls: 'wt-export-line', text: 'L' + (x.line + 1) });
        row.createSpan({ cls: 'wt-export-kind', text: x.kind });
        row.createSpan({ cls: 'wt-export-msg', text: x.msg });
        row.onClickEvent(() => { this.close(); this.plugin.jump(this.file, x.line, false); });
      }
    }
    // Length: pages per ## section, measured by laying the note out at the PDF export's page width
    if (this.pages && this.pages.per.length) {
      const P = this.pages, sec = contentEl.createDiv({ cls: 'wt-export-group is-pages' });
      sec.createDiv({ cls: 'wt-export-head', text: `Length about ${P.total.toFixed(1)} pages` + (P.totalBudget ? ` / target ${P.totalBudget}` : '') })
        .createSpan({ cls: 'wt-export-help', text: ' measured with the PDF page size, margins and scale (page breaks not simulated)' });
      for (const x of P.per) {
        const row = sec.createDiv({ cls: 'wt-export-row' + (x.budget != null && x.pages > x.budget ? ' is-over' : '') });
        row.createSpan({ cls: 'wt-export-line', text: x.pages.toFixed(1) + ' p.' });
        row.createSpan({ cls: 'wt-export-kind', text: x.budget != null ? 'target ' + x.budget : '' });
        row.createSpan({ cls: 'wt-export-msg', text: x.name });
        if (x.line != null) row.onClickEvent(() => { this.close(); this.plugin.jump(this.file, x.line, false); });
      }
    }
    // review copy: the PDF gets an appendix (claims and their support, gaps) from a temporary copy of the note
    new Setting(contentEl).setName('Include review marks')
      .setDesc(this.canAppendix ? 'Exports a "(review copy)" PDF with each claim\'s state and where its support is in the margin beside it, and each slot beside its line. The note is not changed. Turn off for a submitted copy.' : 'Only for notes with recorded links.')
      .addToggle((t) => t.setValue(false).setDisabled(!this.canAppendix).onChange((v) => { this.appendix = v; }));
    const bar = contentEl.createDiv({ cls: 'modal-button-container' });
    const go = bar.createEl('button', { cls: 'mod-cta', text: 'Export to PDF' });
    go.onClickEvent(async () => {
      this.close();
      if (this.appendix) return this.plugin.exportReviewCopy(this.file);
      const leaf = this.app.workspace.getLeavesOfType('markdown').find((l) => l.view.file === this.file);
      if (leaf) this.app.workspace.setActiveLeaf(leaf, { focus: true });
      this.plugin.pdfExport(this.file);
    });
    bar.createEl('button', { text: 'Close' }).onClickEvent(() => this.close());
  }
  onClose() { this.contentEl.empty(); }
}

// PDF review comments of a note: each with its sentence (revised when the sentence was rewritten since, unchanged when
// not, sentence not found when it is gone); a row goes to the sentence.
class ReviewModal extends Modal {
  constructor(app, plugin, file, rows, title) { super(app); this.plugin = plugin; this.file = file; this.rows = rows; this.title = title; }
  onOpen() {
    const { contentEl, titleEl } = this;
    titleEl.setText(this.title || 'PDF review comments');
    contentEl.addClass('wt-export');
    const n = (f) => this.rows.filter(f).length;
    contentEl.createDiv({ cls: 'wt-export-sum', text: this.rows.length ? `comments ${this.rows.length} · unchanged ${n((x) => x.q && !x.changed)} · revised ${n((x) => x.changed)} · sentence not found ${n((x) => !x.q)}` : 'No review comments in the PDF' });
    for (const x of this.rows) {
      const row = contentEl.createDiv({ cls: 'wt-export-row wt-review' + (x.changed ? ' is-fixed' : '') });
      row.createSpan({ cls: 'wt-export-line', text: x.q ? 'L' + (x.q.line + 1) : '—' });
      row.createSpan({ cls: 'wt-export-kind', text: x.changed ? 'revised' : x.q ? 'unchanged' : 'not found' });
      const body = row.createDiv({ cls: 'wt-export-msg' });
      body.createDiv({ text: `${x.r.id} · p. ${x.r.page} ${enLabel(x.r.type)}${x.r.author ? ' · ' + x.r.author : ''}${x.r.comment ? ': ' + x.r.comment : ''}` });
      if (x.r.quote) body.createDiv({ cls: 'wt-why', text: '“' + x.r.quote + '”' });
      if (x.q) row.onClickEvent(() => { this.close(); this.plugin.jump(this.file, x.q.line, false, x.q.from); });
    }
    const bar = contentEl.createDiv({ cls: 'modal-button-container' });
    bar.createEl('button', { text: 'Close' }).onClickEvent(() => this.close());
  }
  onClose() { this.contentEl.empty(); }
}

class PaperSuggest extends SuggestModal {
  constructor(app, plugin) { super(app); this.plugin = plugin; this.setPlaceholder('Choose a paper'); }
  getSuggestions(q) { return this.plugin.papers().filter((x) => (x.name + x.main).toLowerCase().includes(q.toLowerCase())); }
  renderSuggestion(x, el) { el.createDiv({ text: x.name }); el.createDiv({ cls: 'wt-sub', text: x.main }); }
  onChooseSuggestion(x) { this.plugin.openPaper(x.main); }
}

class PaperView extends ItemView {
  constructor(leaf, plugin) { super(leaf); this.plugin = plugin; this.main = null; this.file = null; this.cur = null; }
  getViewType() { return PAPER_VIEW; }
  getDisplayText() { return this.file ? px().basename(this.file) : 'Paper'; }
  getIcon() { return 'file-text'; }
  getState() { return { main: this.main, file: this.file }; }
  async setState(st, res) { this.main = st.main; this.file = st.file || st.main; this.cur = null; this.watch(); this.render(); return super.setState(st, res); }
  async onClose() { if (this.unmarkObs) this.unmarkObs.disconnect(); if (this.watcher) this.watcher.close(); }
  watch() {
    if (this.watcher) this.watcher.close();
    try { this.watcher = fsx().watch(this.file, () => { clearTimeout(this.wt); this.wt = setTimeout(() => this.render(), 400); }); } catch (e) { this.watcher = null; }
  }
  graph() { return this.plugin.paperGraph(this.file); }
  render() {
    const el = this.contentEl; el.empty(); el.addClass('wt'); el.addClass('wt-paper');
    if (!this.file) { el.createDiv({ cls: 'wt-empty', text: 'Choose a paper with the command "Open paper"' }); return; }
    let g; try { g = this.graph(); } catch (e) { el.createDiv({ cls: 'wt-empty', text: 'Could not read: ' + e.message }); return; }
    this.g = g;
    // toolbar: files of the paper, compile, PDF
    const bar = el.createDiv({ cls: 'wt-top' });
    const sel = bar.createEl('select', { cls: 'dropdown' });
    const dir = px().dirname(this.main);
    let files = [this.main]; try { files = files.concat(texInputs(fsx().readFileSync(this.main, 'utf8')).map((f) => px().join(dir, f)).filter((f) => fsx().existsSync(f))); } catch (e) {}
    for (const f of files) { const o = sel.createEl('option', { text: px().relative(dir, f), value: f }); if (f === this.file) o.selected = true; }
    sel.onchange = () => this.leaf.setViewState({ type: PAPER_VIEW, state: { main: this.main, file: sel.value } });
    const cb = bar.createEl('button', { cls: 'wt-ok', text: 'Compile' }); cb.onclick = () => this.plugin.compile(this.main, cb);
    const pb = bar.createEl('button', { cls: 'wt-ok', text: 'PDF' }); pb.onclick = () => this.plugin.openPdf(this.main, true);
    el.createDiv({ cls: 'wt-mode', text: `sentences ${g.sents.length} · recorded links ${g.edges.length}${g.ext.length ? ' · other notes ' + g.ext.length : ''}${g.lost ? ' · lost links ' + g.lost : ''}${g.edges.length || g.ext.length ? '' : ' · no record (the writing agent adds links with wt.js links)'}` });
    this.box = el.createDiv({ cls: 'wt-paper-cur' });
    // source: each line, sentences as spans (a sentence over several lines has one span per line)
    const src = el.createDiv({ cls: 'wt-paper-src' }), lines = g.text.split('\n');
    const segs = new Map();  // line -> [{ from, to, i }]
    for (const q of g.sents) for (let ln = q.line; ln <= q.line2; ln++) {
      const from = ln === q.line ? q.from : 0, to = ln === q.line2 ? q.to : lines[ln].length;
      if (!segs.has(ln)) segs.set(ln, []); segs.get(ln).push({ from, to, i: q.i });
    }
    this.spans = new Map();
    lines.forEach((L, ln) => {
      const row = src.createDiv({ cls: 'wt-paper-line' });
      row.createSpan({ cls: 'wt-paper-no', text: String(ln + 1) });
      const body = row.createSpan({ cls: 'wt-paper-text' });
      let at = 0;
      for (const sg of (segs.get(ln) || []).sort((a, b) => a.from - b.from)) {
        if (sg.from > at) body.createSpan({ cls: 'wt-paper-tex', text: L.slice(at, sg.from) });
        const sp = body.createSpan({ cls: 'wt-paper-s', text: L.slice(sg.from, sg.to) });
        sp.onclick = () => this.plugin.paperSelect(this.main, this.file, sg.i, true);
        if (!this.spans.has(sg.i)) this.spans.set(sg.i, []); this.spans.get(sg.i).push(sp);
        at = Math.max(at, sg.to);
      }
      if (at < L.length) body.createSpan({ cls: 'wt-paper-tex', text: L.slice(at) });
      if (!L.length) body.setText(' ');
    });
    if (this.cur != null && this.cur < g.sents.length) this.mark(this.cur);
    else this.box.createDiv({ cls: 'wt-empty', text: 'Click a sentence to see its links' });
  }
  // draw sentence i as current, with its links (called by plugin.paperSelect)
  mark(i) {
    const g = this.g; if (!g) return; this.cur = i;
    this.contentEl.querySelectorAll('.wt-s-cur, .wt-s-rel').forEach((e) => e.removeClass('wt-s-cur', 'wt-s-rel'));
    this.contentEl.querySelectorAll('.wt-s-label, .wt-s-sum').forEach((e) => e.remove());
    const links = this.plugin.paperLinks(g, i, this.file), labels = new Map();
    for (const x of links.list) if (x.file === this.file) labels.set(x.j, x.tags);
    for (const sp of this.spans.get(i) || []) sp.addClass('wt-s-cur');
    for (const [j, ts] of labels) {
      const sps = this.spans.get(j) || []; sps.forEach((sp) => sp.addClass('wt-s-rel'));
      if (sps[0]) sps[0].before(createSpan({ cls: 'wt-s-label', text: [...ts].join(' · ') }));
    }
    const mine = this.spans.get(i) || [];
    if (mine.length && labels.size) {
      const up = new Map(), down = new Map();
      for (const [j, ts] of labels) for (const t of ts) { const m = j < i ? up : down; m.set(t, (m.get(t) || 0) + 1); }
      const f = (m) => [...m].map(([t, n]) => (n > 1 ? `${t} ${n}` : t)).join(' · ');
      mine[mine.length - 1].after(createSpan({ cls: 'wt-s-sum', text: [up.size ? '↑ ' + f(up) : '', down.size ? '↓ ' + f(down) : ''].filter(Boolean).join('   ') }));
    }
    // the box above the source: this sentence and its links, other notes included
    const q = g.sents[i], box = this.box; box.empty();
    const hb = box.createDiv({ cls: 'wt-block' }); hb.createDiv({ cls: 'wt-head', text: 'Current sentence' });
    if (q.head) hb.createDiv({ cls: 'wt-place', text: q.head });
    hb.createDiv({ cls: 'wt-quote', text: q.text.slice(0, 400) });
    const L = linkIntents(g.paras, g.rec, null).byPara.get(q.para);
    if (L && L.intent) { const it = hb.createDiv({ cls: 'wt-intent' }); it.createSpan({ cls: 'wt-intent-k', text: 'Paragraph intent' }); it.createSpan({ cls: 'wt-intent-v', text: L.intent }); }
    if (links.list.length || links.notes.length) {
      const lb = box.createDiv({ cls: 'wt-block' }); lb.createDiv({ cls: 'wt-head', text: `Linked sentences ${links.list.length + links.notes.length}` });
      this.plugin.linkRows(lb, this.main, this.file, i, links, true);
    }
  }
}

// The compiled PDF, read from where latexmk wrote it and drawn with Obsidian's own pdf.js (no copy in the vault).
// Pinch (ctrl+wheel) zooms. The PDF's text is matched to the .tex sentences (letters only), so clicking the PDF
// selects that sentence in the paper view, and the current sentence and its links are marked on the pages.
// letters only (Latin and Hangul syllables): what survives typesetting in both the source and the PDF
const normLetters = (t) => t.toLowerCase().replace(/\[cite\]/g, '').replace(/[^a-z\uac00-\ud7a3]/g, '');
const normAlnum = (t) => t.toLowerCase().replace(/\[cite\]/g, '').replace(/[^a-z0-9\uac00-\ud7a3]/g, '');  // table rows: mostly numbers
class PdfView extends ItemView {
  constructor(leaf, plugin) { super(leaf); this.plugin = plugin; this.pdf = null; this.zoom = 1; }
  getViewType() { return PDF_VIEW; }
  getDisplayText() { return this.pdf ? px().basename(this.pdf) : 'PDF'; }
  getIcon() { return 'file'; }
  // a LaTeX paper's PDF, or (note set) a PDF exported from an Obsidian note: clicks then go to the note's sentences
  getState() { return { pdf: this.pdf, note: this.note || null }; }
  async setState(st, res) { this.pdf = st.pdf; this.note = st.note || null; this.watchPdf(); await this.render(); return super.setState(st, res); }
  watchPdf() {
    if (this.watcher) this.watcher.close();
    try { this.watcher = fsx().watch(px().dirname(this.pdf), (ev, name) => { if (name !== px().basename(this.pdf)) return; clearTimeout(this.rt); this.rt = setTimeout(async () => { const st = this.contentEl.scrollTop, sl = this.contentEl.scrollLeft; await this.render(); this.contentEl.scrollTop = st; this.contentEl.scrollLeft = sl; }, 1500); }); } catch (e) { this.watcher = null; }
  }
  async onClose() { if (this.watcher) this.watcher.close(); }
  get main() { return this.pdf ? this.pdf.replace(/\.pdf$/, '.tex') : null; }
  async onOpen() {
    // trackpad pinch arrives as wheel events with ctrlKey; keep the point under the fingers in place
    this.registerDomEvent(this.contentEl, 'wheel', (e) => {
      if (!e.ctrlKey || !this.boxes) return;
      e.preventDefault();
      const el = this.contentEl, r = el.getBoundingClientRect(), cx = e.clientX - r.left, cy = e.clientY - r.top;
      const old = this.zoom, z = Math.min(5, Math.max(0.4, old * Math.exp(-e.deltaY * 0.01)));
      const ax = (el.scrollLeft + cx) / old, ay = (el.scrollTop + cy) / old;
      this.setZoom(z); el.scrollLeft = ax * z - cx; el.scrollTop = ay * z - cy;
    }, { passive: false });
  }
  setZoom(z) {
    this.zoom = z;
    for (const b of this.boxes) { b.box.style.width = this.base * z + 'px'; b.box.style.height = b.h * z + 'px'; b.layer.style.transform = `scale(${z})`; }
    if (this.zbar) this.zbar.setText(Math.round(z * 100) + '%');
    clearTimeout(this.zt); this.zt = setTimeout(() => this.paint(), 250);  // sharper canvases after the gesture
  }
  async render() {
    const el = this.contentEl; el.empty(); el.addClass('wt-pdf');
    if (!this.pdf || !fsx().existsSync(this.pdf)) { el.createDiv({ cls: 'wt-empty', text: this.note ? 'No PDF: export the note again, then open it' : 'No PDF: compile first' }); return; }
    // no toolbar: pinch to zoom, click a sentence for its links (shown in the tracker panel)
    this.zbar = null;
    const pdfjs = await loadPdfJs();
    this.doc = await pdfjs.getDocument({ data: new Uint8Array(fsx().readFileSync(this.pdf)) }).promise;
    this.base = Math.max(300, el.clientWidth - 32);
    this.boxes = []; this.items = []; this.lineNos = {}; let norm = '', alnum = '';
    for (let n = 1; n <= this.doc.numPages; n++) {
      const page = await this.doc.getPage(n), vp0 = page.getViewport({ scale: 1 }), scale = this.base / vp0.width, vp = page.getViewport({ scale });
      const box = el.createDiv({ cls: 'wt-pdf-box' }), c = box.createEl('canvas', { cls: 'wt-pdf-page' }), layer = box.createDiv({ cls: 'wt-pdf-layer' });
      const b = { n, page, box, c, layer, scale, h: vp.height, painted: 0 }; this.boxes.push(b);
      box.style.width = this.base * this.zoom + 'px'; box.style.height = vp.height * this.zoom + 'px'; layer.style.transform = `scale(${this.zoom})`; layer.style.width = this.base + 'px'; layer.style.height = vp.height + 'px';
      // text items with their boxes (base px) and their place in the letters-only text of the whole PDF
      const tc = await page.getTextContent();
      for (const it of tc.items) {
        if (!it.str) continue;
        const [x, y] = vp.convertToViewportPoint(it.transform[4], it.transform[5]);
        const h = Math.hypot(it.transform[2], it.transform[3]) * scale, w = it.width * scale;
        if (/^\s*\d{3}\s*$/.test(it.str)) { (this.lineNos[n] = this.lineNos[n] || []).push({ x, y: y - h, w, h }); continue; }
        const t = normLetters(it.str), ta = normAlnum(it.str); if (!ta) continue;
        this.items.push({ n, x, y: y - h, w, h, s: it.str, n0: norm.length, n1: norm.length + t.length, a0: alnum.length, a1: alnum.length + ta.length }); norm += t; alnum += ta;
      }
      // only text is clickable: a click on blank space or inside an image does nothing, and the pointer shows over text
      const at = (e) => { const r = box.getBoundingClientRect(); return [(e.clientX - r.left) / this.zoom, (e.clientY - r.top) / this.zoom]; };
      box.addEventListener('click', (e) => { const [x, y] = at(e); if (this.itemAt(n, x, y)) this.clicked(n, x, y); });
      box.addEventListener('mousemove', (e) => { const [x, y] = at(e); box.toggleClass('is-over-text', !!this.itemAt(n, x, y)); });
    }
    this.norm = norm; this.alnum = alnum; this.index(); this.setZoom(this.zoom); await this.paint();
    if (this.mark) this.highlight(this.mark.key, this.mark.labels, false);
  }
  async paint() {
    const dpr = window.devicePixelRatio || 1, k = Math.round(this.zoom * dpr * 100) / 100;
    for (const b of this.boxes) {
      if (b.painted === k) continue; b.painted = k;
      const vp = b.page.getViewport({ scale: b.scale * k }); b.c.width = vp.width; b.c.height = vp.height;
      await b.page.render({ canvasContext: b.c.getContext('2d'), viewport: vp }).promise;
    }
  }
  // where each sentence of the paper (main and its \input files) sits in the PDF's text. Sentences are found by
  // their letters; table rows (mostly numbers) by letters and digits, in order, after their table's caption.
  index() {
    this.ranges = new Map(); this.sents = new Map();
    if (this.note) return this.indexNote();
    const main = this.main, dir = px().dirname(main);
    let files = [main]; try { files = files.concat(texInputs(fsx().readFileSync(main, 'utf8')).map((f) => px().join(dir, f)).filter((f) => fsx().existsSync(f))); } catch (e) {}
    const toA = (n) => { const it = this.items.find((x) => x.n1 > n); return it ? it.a0 : 0; };
    for (const f of files) {
      let sents = []; try { sents = texParse(fsx().readFileSync(f, 'utf8')).sents; } catch (e) { continue; }
      this.sents.set(f, sents);
      const capAt = new Map();
      for (const q of sents) {
        if (q.kind === 'row') continue;
        const t = normLetters(q.text); if (t.length < 12) continue;
        // the opening letters, else a middle stretch (a sentence may open with a reference the PDF numbers)
        let at = this.norm.indexOf(t.slice(0, 40)), off = 0;
        if (at < 0) { off = Math.floor(t.length / 3); at = this.norm.indexOf(t.slice(off, off + 40)); }
        if (at >= 0) { this.ranges.set(f + '#' + q.i, { sp: 'l', a: at - off, b: at - off + t.length }); if (q.kind === 'caption' && q.label) capAt.set(q.label, at - off); }
      }
      let from = new Map();
      for (const q of sents) {
        if (q.kind !== 'row') continue;
        const t = normAlnum(q.text); if (t.length < 4) continue;
        const start = from.has(q.label) ? from.get(q.label) : capAt.has(q.label) ? toA(capAt.get(q.label)) : null; if (start == null) continue;
        const at = this.alnum.indexOf(t.slice(0, 30), start); if (at < 0 || at - start > 4000) continue;
        this.ranges.set(f + '#' + q.i, { sp: 'a', a: at, b: at + t.length }); from.set(q.label, at + t.length);
      }
    }
    // cut a sentence's range where the next one (same space) starts
    for (const sp of ['l', 'a']) {
      const list = [...this.ranges.values()].filter((r) => r.sp === sp).sort((x, y) => x.a - y.a);
      for (let k = 0; k + 1 < list.length; k++) if (list[k].b > list[k + 1].a) list[k].b = list[k + 1].a;
    }
  }
  // a note's sentences in the PDF, by their letters (markup taken off first, as it does not print)
  indexNote() {
    const file = this.app.vault.getAbstractFileByPath(this.note); if (!(file instanceof TFile)) return;
    let text = ''; try { text = fsx().readFileSync(px().join(this.app.vault.adapter.getBasePath(), this.note), 'utf8'); } catch (e) { return; }
    const sents = this.plugin.graph(this.note, text).sents; this.sents.set(this.note, sents);
    let from = 0;
    for (const q of sents) {
      // a caption's own prefix (`표:` (table), `Figure:`) prints as the theme's label (`Tab. 1.`), so it is left out
      const t = normLetters(plain(q.text).replace(/^(표|그림|Table|Figure|Tab\.|Fig\.)\s*[:：]\s*/, '')); if (t.length < 8) continue;
      let at = this.norm.indexOf(t.slice(0, 40), Math.max(0, from - 2000)), off = 0;
      if (at < 0) { at = this.norm.indexOf(t.slice(0, 40)); }
      if (at < 0 && t.length > 24) { off = Math.floor(t.length / 3); at = this.norm.indexOf(t.slice(off, off + 30)); }
      if (at >= 0) { this.ranges.set(this.note + '#' + q.i, { sp: 'l', a: at - off, b: at - off + t.length }); from = at - off + t.length; }
    }
    const list = [...this.ranges.values()].sort((x, y) => x.a - y.a);
    for (let k = 0; k + 1 < list.length; k++) if (list[k].b > list[k + 1].a) list[k].b = list[k + 1].a;
  }
  // boxes of a sentence: whole text items, cut to the letters that belong to it at a sentence's ends
  rects(key) {
    const r = this.ranges.get(key); if (!r) return [];
    const s0 = r.sp === 'a' ? 'a0' : 'n0', s1 = r.sp === 'a' ? 'a1' : 'n1';
    return this.items.filter((it) => it[s1] > r.a && it[s0] < r.b).map((it) => {
      const len = it[s1] - it[s0] || 1, a = Math.max(0, r.a - it[s0]) / len, b = Math.min(len, r.b - it[s0]) / len;
      return Object.assign({}, it, { x: it.x + it.w * a, w: it.w * (b - a) });
    });
  }
  // a click: the sentence under it (letters, then table rows), else where SyncTeX says the spot was typeset, else
  // the caption of the figure or table around it
  itemAt(n, x, y) { return this.items && this.items.find((z) => z.n === n && x >= z.x - 1 && x <= z.x + z.w + 1 && y >= z.y - 1 && y <= z.y + z.h + 1); }
  async clicked(n, x, y) {
    const pick = (key) => {
      const k = key.lastIndexOf('#');
      if (this.note) { this.highlight(key, [], false); this.openNoteAt(Number(key.slice(k + 1))); return true; }
      this.plugin.paperSelect(this.main, key.slice(0, k), Number(key.slice(k + 1)), false); return true;
    };
    const it = this.itemAt(n, x, y); if (!it) return;
    if (it) {
      const frac = Math.min(1, Math.max(0, (x - it.x) / (it.w || 1)));
      for (const sp of ['l', 'a']) {
        const s0 = sp === 'a' ? 'a0' : 'n0', s1 = sp === 'a' ? 'a1' : 'n1', at = it[s0] + Math.floor((it[s1] - it[s0]) * frac);
        // ranges can overlap a little (a reference reads longer in the .tex than in the PDF): the latest start wins
        let best = null; for (const [key, r] of this.ranges) if (r.sp === sp && at >= r.a && at < r.b && (!best || r.a > best[1])) best = [key, r.a];
        // letters LaTeX adds in front of a sentence ("Figure 1:", an item number) belong to the sentence right after
        if (!best && sp === 'l') for (const [key, r] of this.ranges) if (r.sp === 'l' && r.a > at && r.a - at <= 12 && (!best || r.a < best[1])) best = [key, r.a];
        if (best) return pick(best[0]);
      }
    }
    if (this.note) { new Notice('Could not match this place to a sentence of the note'); return; }
    const st = await this.synctexAt(n, x, y);
    if (st) return pick(st);
    const cap = this.captionNear(n, x, y);
    if (cap) return pick(cap);
    new Notice('Could not match this place to a sentence of the paper');
  }
  // review comments in the PDF (sticky notes, highlights, underlines, strike-outs, text boxes), each with the
  // sentence it sits on: the sentence holding most of the marked text, or for a note pinned to a point, the nearest text
  async readReviews() {
    const out = [], kinds = { Text: '메모', FreeText: '글상자', Highlight: '강조', Underline: '밑줄', StrikeOut: '취소선', Squiggly: '물결' };  // stored type keys (shown in English via LABEL)
    const keyAt = (it) => { const at = it.n0 + Math.floor((it.n1 - it.n0) / 2); let best = null; for (const [k, r] of this.ranges) if (r.sp === 'l' && at >= r.a && at < r.b && (!best || r.a > best[1])) best = [k, r.a]; return best ? best[0] : null; };
    for (const b of this.boxes || []) {
      let anns = []; try { anns = await b.page.getAnnotations(); } catch (e) { continue; }
      const vp = b.page.getViewport({ scale: b.scale });
      for (const a of anns) {
        if (!kinds[a.subtype]) continue;
        const comment = ((a.contentsObj && a.contentsObj.str) || a.contents || '').trim(), author = ((a.titleObj && a.titleObj.str) || a.title || '').trim();
        // marked areas in PDF units: quadPoints (flat 8 numbers per area, or lists of 4 points), else the rectangle
        let areas = [];
        const qp = a.quadPoints;
        if (qp && qp.length) {
          if (typeof qp[0] === 'number') { for (let k = 0; k + 7 < qp.length; k += 8) { const xs = [qp[k], qp[k + 2], qp[k + 4], qp[k + 6]], ys = [qp[k + 1], qp[k + 3], qp[k + 5], qp[k + 7]]; areas.push([Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]); } }
          else for (const q of qp) { const xs = q.map((p) => p.x), ys = q.map((p) => p.y); areas.push([Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]); }
        }
        if (!areas.length && a.rect) areas = [a.rect];
        const boxes = areas.map((r) => { const v = vp.convertToViewportRectangle(r); return { x0: Math.min(v[0], v[2]), x1: Math.max(v[0], v[2]), y0: Math.min(v[1], v[3]), y1: Math.max(v[1], v[3]) }; });
        let hit = this.items.filter((it) => it.n === b.n && boxes.some((r) => it.x + it.w > r.x0 && it.x < r.x1 && it.y + it.h > r.y0 + 1 && it.y < r.y1 - 1));
        if (!hit.length && boxes.length) {   // a note pinned beside the text: the nearest text on the page
          const c = boxes[0], cx = (c.x0 + c.x1) / 2, cy = (c.y0 + c.y1) / 2;
          // distance to the item's box (not its middle), and only text that belongs to a sentence, within 60px
          const dist = (it) => Math.hypot(Math.max(0, it.x - cx, cx - it.x - it.w), Math.max(0, it.y - cy, cy - it.y - it.h));
          const near = this.items.filter((it) => it.n === b.n && dist(it) < 60).sort((p, q) => dist(p) - dist(q)).find((it) => keyAt(it));
          if (near) hit = [near];
        }
        const votes = new Map(); for (const it of hit) { const k = keyAt(it); if (k) votes.set(k, (votes.get(k) || 0) + (it.n1 - it.n0)); }
        const key = [...votes.entries()].sort((p, q) => q[1] - p[1])[0];
        const quote = a.subtype === 'Text' ? '' : hit.map((it) => it.s).join('').replace(/\s+/g, ' ').trim().slice(0, 200);
        if (!comment && !quote) continue;
        out.push({ page: b.n, type: kinds[a.subtype], author, comment, quote, i: key ? Number(key[0].split('#').pop()) : null, date: a.modificationDate || '' });
      }
    }
    return out;
  }
  // the note beside the PDF, at the clicked sentence (opened in a split when it is not open yet)
  async openNoteAt(i) {
    const file = this.app.vault.getAbstractFileByPath(this.note); if (!(file instanceof TFile)) return;
    const q = (this.sents.get(this.note) || [])[i]; if (!q) return;
    let leaf = this.app.workspace.getLeavesOfType('markdown').find((l) => l.view.file === file);
    if (!leaf) { leaf = this.app.workspace.getLeaf('split', 'vertical'); await leaf.openFile(file); }
    await this.plugin.jump(file, q.line, false, q.from);
  }
  // SyncTeX (needs a build with -synctex=1): the source line typeset at this spot -> the sentence on that line
  synctexAt(n, x, y) {
    const b = this.boxes[n - 1]; if (!b || !fsx().existsSync(this.pdf.replace(/\.pdf$/, '.synctex.gz'))) return Promise.resolve(null);
    return new Promise((res) => require('child_process').execFile('synctex', ['edit', '-o', `${n}:${(x / b.scale).toFixed(1)}:${(y / b.scale).toFixed(1)}:${this.pdf}`], { cwd: px().dirname(this.pdf), env: TEX_ENV(), timeout: 4000 }, (err, out) => {
      if (err) return res(null);
      const f = /Input:(.*)/.exec(out), l = /Line:(\d+)/.exec(out); if (!f || !l) return res(null);
      const file = px().resolve(px().dirname(this.pdf), f[1].trim()), line = Number(l[1]) - 1, sents = this.sents.get(px().normalize(file)) || this.sents.get(file);
      if (!sents) return res(null);
      const on = sents.filter((q) => q.line <= line && q.line2 >= line);
      const q = on[0] || sents.filter((z) => z.line <= line).pop();
      res(q ? file + '#' + q.i : null);
    }));
  }
  // the caption of the figure or table the click is in: the nearest caption on the page in the same column
  captionNear(n, x, y) {
    let best = null;
    for (const [key, r] of this.ranges) {
      const k = key.lastIndexOf('#'), sents = this.sents.get(key.slice(0, k)), q = sents && sents[Number(key.slice(k + 1))];
      if (!q || q.kind !== 'caption') continue;
      const rs = this.rects(key).filter((z) => z.n === n); if (!rs.length) continue;
      const x0 = Math.min(...rs.map((z) => z.x)), x1 = Math.max(...rs.map((z) => z.x + z.w)), y0 = Math.min(...rs.map((z) => z.y)), y1 = Math.max(...rs.map((z) => z.y + z.h));
      if (x < x0 - 40 || x > x1 + 40) continue;
      const d = y < y0 ? y0 - y : y > y1 ? y - y1 : 0;
      if (d < 420 && (!best || d < best[1])) best = [key, d];
    }
    return best ? best[0] : null;
  }
  // mark the current sentence and, on its linked sentences, a tag with the relation
  highlight(key, labels, scroll = true) {
    this.mark = { key, labels };
    if (!this.boxes) return;
    for (const b of this.boxes) b.layer.empty();
    const draw = (k, cls, tag) => {
      const rs = this.rects(k); rs.forEach((it, z) => {
        const b = this.boxes[it.n - 1], d = b.layer.createDiv({ cls });
        // the shade covers the line; the underline sits below the letters (under descenders), not on them
        if (cls === 'wt-pdf-rel') Object.assign(d.style, { left: it.x + 'px', top: it.y + it.h * 1.18 + 'px', width: it.w + 'px', height: '0px' });
        else Object.assign(d.style, { left: it.x + 'px', top: it.y + 'px', width: it.w + 'px', height: it.h * 1.1 + 'px' });
        // the tag goes in the page margin beside the sentence's first line (left column: left edge, right column:
        // right edge), so it covers no text
        if (z === 0 && tag) {
          const t = b.layer.createDiv({ cls: 'wt-pdf-tag', text: tag }), left = it.x < this.base / 2, cy = it.y + it.h / 2;
          // over the blue line number of that line, on the same side as the column; else in the margin
          const nums = (this.lineNos[it.n] || []).filter((m) => (m.x < this.base / 2) === left);
          const num = nums.sort((p, q) => Math.abs(p.y + p.h / 2 - cy) - Math.abs(q.y + q.h / 2 - cy))[0];
          if (num && Math.abs(num.y + num.h / 2 - cy) < it.h) { t.addClass('is-on-number'); Object.assign(t.style, left ? { right: this.base - num.x - num.w - 2 + 'px' } : { left: num.x - 2 + 'px' }, { top: num.y + (num.h - 10) / 2 + 'px' }); }
          else Object.assign(t.style, left ? { left: '3px' } : { right: '3px' }, { top: it.y + (it.h - 10) / 2 + 'px' });
        }
      });
      return rs;
    };
    const cur = draw(key, 'wt-pdf-cur');
    for (const [k, t] of labels) draw(k, 'wt-pdf-rel', t);
    if (scroll && cur[0]) { const b = this.boxes[cur[0].n - 1], el = this.contentEl, top = b.box.offsetTop + cur[0].y * this.zoom; if (top < el.scrollTop || top > el.scrollTop + el.clientHeight - 60) el.scrollTop = top - el.clientHeight / 3; }
  }
}

class TrackerSettings extends PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }
  display() {
    const el = this.containerEl; el.empty();
    const p = this.plugin;
    new Setting(el).setName('Always show').setDesc('Keep the tracker tab in the right sidebar; it is reopened if closed.').addToggle((t) => t.setValue(p.data.autoOpen).onChange(async (v) => { p.data.autoOpen = v; await p.saveData(p.data); }));
    new Setting(el).setName('Check before PDF export').setDesc('Obsidian\'s Export to PDF first opens a check window (broken, unfinished, check, length, review marks). You can export from that window.').addToggle((t) => t.setValue(p.data.checkOnExport).onChange(async (v) => { p.data.checkOnExport = v; await p.saveData(p.data); }));
    new Setting(el).setName('Show sentence links').setDesc('In the editor, underline the sentences linked to the one under the cursor and label them with the relation.').addToggle((t) => t.setValue(p.data.sentOn).onChange(async (v) => { p.data.sentOn = v; await p.saveData(p.data); p.redraw(); }));
  }
}

module.exports = class WritingTracker extends Plugin {
  async onload() {
    this.data = Object.assign({ defs: {}, acks: {}, checkpoints: {}, findings: {}, autoOpen: true, script: '', checkOnExport: true }, (await this.loadData()) || {});
    this.graphs = new Map();
    if (this.data.sentOn == null) this.data.sentOn = true;
    this.registerEditorExtension(sentenceExtension(this));
    // reading view: blocks keep their source lines; a click picks the sentence; marks follow the current sentence
    this.registerMarkdownPostProcessor((el, ctx) => {
      const info = ctx.getSectionInfo && ctx.getSectionInfo(el); if (!info) return;
      el.dataset.wtLs = String(info.lineStart); el.dataset.wtLe = String(info.lineEnd);
      clearTimeout(this.rvTimer); this.rvTimer = setTimeout(() => this.rvRepaint(), 150);
    });
    this.registerDomEvent(document, 'click', (evt) => {
      const v = this.app.workspace.getActiveViewOfType(MarkdownView);
      if (!v || v.getMode() !== 'preview' || !v.containerEl.contains(evt.target) || evt.target.closest('a, button, input, .wt-rv-mark, .callout-fold')) return;
      const q = rvSentenceAt(this, v, evt); if (!q) return;
      this.file = v.file; this.onSentence(v.file.path, q.i); this.rvRepaint();
    });
    this.addCommand({ id: 'toggle-sentence-links', name: 'Toggle sentence links in the editor', callback: async () => { this.data.sentOn = !this.data.sentOn; await this.saveData(this.data); this.redraw(); } });
    this.addSettingTab(new TrackerSettings(this.app, this));
    this.registerView(VIEW, (leaf) => new TrackerView(leaf, this));
    this.registerView(PAPER_VIEW, (leaf) => new PaperView(leaf, this));
    this.registerView(PDF_VIEW, (leaf) => new PdfView(leaf, this));
    this.addCommand({ id: 'open-paper', name: 'Open paper (PDF with sentence links)', callback: () => new PaperSuggest(this.app, this).open() });
    this.addCommand({ id: 'open', name: 'Open panel', callback: () => this.openView(false) });
    this.addRibbonIcon('list-checks', 'Writing tracker', () => this.openView());
    const refresh = () => { clearTimeout(this.t); this.t = setTimeout(() => this.views().forEach((v) => v.render()), 400); };
    this.registerEvent(this.app.workspace.on('active-leaf-change', (leaf) => {
      const lv = leaf && leaf.view;
      if (lv && (lv.getViewType() === PDF_VIEW || lv.getViewType() === PAPER_VIEW)) { if (this.paperActive !== lv.main) { this.paperActive = lv.main; refresh(); } return; }
      const v = this.app.workspace.getActiveViewOfType(MarkdownView);
      if (v && v.file) { if (v.file !== this.file || this.paperActive) { this.file = v.file; this.paperActive = null; refresh(); } }
    }));
    this.registerEvent(this.app.metadataCache.on('changed', () => { if (this.file) refresh(); }));
    // state is keyed by path: carry it along when a note or a whole project folder moves (e.g. to 04_Archive)
    this.registerEvent(this.app.vault.on('rename', async (file, old) => {
      const move = (p) => p === old ? file.path : p.startsWith(old + '/') ? file.path + p.slice(old.length) : null;
      let dirty = false;
      for (const k of ['defs', 'acks', 'checkpoints', 'findings']) {
        const m = this.data[k] || {};
        for (const p of Object.keys(m)) { const np = move(p); if (np) { m[np] = m[p]; delete m[p]; dirty = true; } }
      }
      for (const page of Object.values(this.data.acks || {})) {
        for (const p of Object.keys(page)) { const np = move(p); if (np) { page[np] = page[p]; delete page[p]; dirty = true; } }
      }
      if (dirty) await this.saveData(this.data);
      // intent records follow their note (or folder)
      const fs = require('fs'), pth = require('path');
      const from = pth.join(this.app.vault.adapter.getBasePath(), '.wt', old), to = pth.join(this.app.vault.adapter.getBasePath(), '.wt', file.path);
      for (const [a, b] of [[from + '.json', to + '.json'], [from, to]]) {
        try { if (fs.existsSync(a)) { fs.mkdirSync(pth.dirname(b), { recursive: true }); fs.renameSync(a, b); } } catch (e) { console.error('writing-tracker: moving intent record failed', e); }
      }
    }));
    this.registerInterval(window.setInterval(() => {
      const v = this.app.workspace.getActiveViewOfType(MarkdownView);
      if (!v || v.file !== this.file || v.getMode() !== 'source') return;
      const line = v.editor.getCursor().line;
      const stamp = this.recStamp(this.file);
      for (const tv of this.views()) {
        if (tv.last && tv.last.file === this.file && tv.recStamp !== stamp) { const first = tv.recStamp === undefined; tv.recStamp = stamp; tv.cursorLine = line; if (!first) this.redraw(); tv.render(); continue; }
        if (tv.cursorLine !== line) tv.cursorLine = line;
      }
    }, 600));
    this.app.workspace.onLayoutReady(() => this.hookPdfExport());
    this.app.workspace.onLayoutReady(async () => {
      const v = this.app.workspace.getActiveViewOfType(MarkdownView); if (v && v.file) this.file = v.file;
      if (this.data.autoOpen) await this.ensureSide(false);
      this.registerEvent(this.app.workspace.on('layout-change', () => {
        if (!this.data.autoOpen) return;
        clearTimeout(this.ensureTimer);
        this.ensureTimer = setTimeout(() => this.ensureSide(false), 800);
      }));
    });
    this.addCommand({ id: 'check-before-pdf-export', name: 'Check before PDF export', checkCallback: (checking) => {
      const v = this.app.workspace.getActiveViewOfType(MarkdownView);
      if (!v || !v.file) return false;
      if (!checking) this.exportCheck(v.file);
      return true;
    } });
    this.addCommand({ id: 'open-note-pdf', name: 'Open exported PDF of this note (click text to go to its sentence)', checkCallback: (checking) => {
      const v = this.app.workspace.getActiveViewOfType(MarkdownView);
      if (!v || !v.file) return false;
      if (!checking) this.openNotePdf(v.file);
      return true;
    } });
    this.addCommand({ id: 'import-pdf-reviews', name: 'Import review comments from this note\'s PDF', checkCallback: (checking) => {
      const v = this.app.workspace.getActiveViewOfType(MarkdownView);
      if (!v || !v.file) return false;
      if (!checking) this.importReviews(v.file);
      return true;
    } });
    this.addCommand({ id: 'show-reviews', name: 'Show review comments of this note', checkCallback: (checking) => {
      const v = this.app.workspace.getActiveViewOfType(MarkdownView);
      if (!v || !v.file) return false;
      if (!checking) this.showReviews(v.file);
      return true;
    } });
    this.addCommand({ id: 'export-glossary', name: 'Export glossary of the current note', callback: async () => {
      if (!this.file) return; const a = analyzeNote(this.app, this.file, await this.app.vault.cachedRead(this.file)); this.exportGlossary(this.file, a);
    } });
  }

  // The PDF exported from a note, beside it: chosen once per note (Obsidian does not say where an export went), then
  // remembered; a click on its text goes to that sentence of the note.
  async openNotePdf(file, choose = false) {
    this.data.notePdf = this.data.notePdf || {};
    let pdf = this.data.notePdf[file.path];
    if (choose || !pdf || !fsx().existsSync(pdf)) {
      const { remote } = require('electron');
      const r = await remote.dialog.showOpenDialog({ title: 'PDF exported from this note', defaultPath: pdf || px().join(require('os').homedir(), 'Downloads', file.basename + '.pdf'), filters: [{ name: 'PDF', extensions: ['pdf'] }], properties: ['openFile'] });
      if (r.canceled || !r.filePaths.length) return;
      pdf = r.filePaths[0]; this.data.notePdf[file.path] = pdf; await this.saveData(this.data);
    }
    let leaf = this.app.workspace.getLeavesOfType(PDF_VIEW).find((l) => l.view.note === file.path);
    if (!leaf) leaf = this.app.workspace.getLeaf('split', 'vertical');
    await leaf.setViewState({ type: PDF_VIEW, state: { pdf, note: file.path } });
    this.app.workspace.revealLeaf(leaf);
  }

  // Review comments: read from the note's exported PDF (opened beside it), anchored to their sentences, and kept in the
  // note's record (rec.reviews) — the note's text is not touched. A comment imported again is not duplicated.
  async importReviews(file) {
    await this.openNotePdf(file);
    const leaf = this.app.workspace.getLeavesOfType(PDF_VIEW).find((l) => l.view.note === file.path); if (!leaf) return;
    const view = leaf.view;
    for (let k = 0; k < 60 && !(view.ranges && view.ranges.size); k++) await new Promise((r) => setTimeout(r, 250));
    const found = await view.readReviews();
    const text = await this.app.vault.cachedRead(file), sents = this.graph(file.path, text).sents;
    const rec = await this.readRec(file); rec.reviews = rec.reviews || [];
    const same = (r, f) => r.page === f.page && r.type === f.type && r.comment === f.comment && r.quote === f.quote;
    let added = 0, next = rec.reviews.reduce((m, r) => Math.max(m, Number(String(r.id).slice(1)) || 0), 0);
    for (const f of found) {
      if (rec.reviews.some((r) => same(r, f))) continue;
      const q = f.i != null ? sents[f.i] : null;
      rec.reviews.push({ id: 'R' + (++next), page: f.page, type: f.type, author: f.author, comment: f.comment, quote: f.quote, at: q ? sAnchorOf(q) : null, date: f.date, imported: new Date().toISOString().slice(0, 16) });
      added++;
    }
    if (added) { const fs = require('fs'), p = this.recFile(file.path); fs.mkdirSync(require('path').dirname(p), { recursive: true }); rec.updated = new Date().toISOString().slice(0, 16); fs.writeFileSync(p, JSON.stringify(rec, null, 1) + '\n'); this.graphs.delete(file.path); }
    new Notice(`Recorded ${added} new of ${found.length} PDF review comments`);
    this.showReviews(file, `PDF review comments (${added} new)`);
  }
  async showReviews(file, title) {
    const text = await this.app.vault.cachedRead(file), sents = this.graph(file.path, text).sents;
    const rows = reviewsFor(sents, await this.readRec(file));
    new ReviewModal(this.app, this, file, rows, title).open();
  }

  // Obsidian's own Export to PDF (note menu, command palette, hotkey) opens the check window first, when the setting is on
  // and the active file is a note. The window's button runs the original export (bypass), so nothing loops. Put back on unload.
  // Obsidian's own Export to PDF opens the check window first, when the setting is on. Every way in (the note menu,
  // the command, a hotkey) ends in MarkdownView.printToPdf, so that one method is wrapped; the window's button calls the
  // original (bypass), so nothing loops. Put back on unload.
  hookPdfExport() {
    const proto = MarkdownView.prototype;
    if (!proto.printToPdf || proto.printToPdf.__wt) return;
    const orig = proto.printToPdf, plugin = this;
    const wrapped = function (...args) {
      if (plugin.bypassExport || !plugin.data.checkOnExport || !this.file) return orig.apply(this, args);
      plugin.exportCheck(this.file);
    };
    wrapped.__wt = true;
    proto.printToPdf = wrapped;
    this.origPrintToPdf = orig;
    this.register(() => { proto.printToPdf = orig; });
  }
  // the original export of the note open in the active (or given) view, past the check window
  pdfExport(file) {
    const leaf = this.app.workspace.getLeavesOfType('markdown').find((l) => !file || l.view.file === file);
    const view = file ? leaf && leaf.view : this.app.workspace.getActiveViewOfType(MarkdownView);
    if (!view) return;
    this.bypassExport = true;
    try { (this.origPrintToPdf || view.printToPdf).call(view); } finally { this.bypassExport = false; }
  }

  // Check before export: the note's text checks plus, for a recorded note, its claims without what their kind needs
  async exportCheck(file) {
    const text = await this.app.vault.cachedRead(file);
    let rec = null; try { rec = JSON.parse(require('fs').readFileSync(this.recFile(file.path), 'utf8')); } catch (e) {}
    const items = exportCheck(text, rec);
    try {
      const g = this.graph(file.path, text);
      if (g.recorded) {
        const treeOf = (i) => proofTree('#' + i, (k) => supportersIn(g.edges, Number(k.slice(1))).map((x) => ({ key: '#' + x.j, type: x.type })));
        for (const r of claimReport(g.sents, g.paras, rec, g.edges, treeOf, g.ext)) if (r.st.state === '부족') items.push({ line: r.q.line, group: 'check', kind: 'claim', msg: `unsupported (${enLabel(r.kind)}): ${r.q.text.slice(0, 50)} — ${r.st.note}` });
      }
    } catch (e) { console.error('writing-tracker: export check claims', e); }
    let pages = null;
    try {
      pages = await this.measureSections(file, text);
      for (const x of pages.per) if (x.budget != null && x.pages > x.budget) items.push({ line: x.line || 0, group: 'check', kind: 'length', msg: `${x.name}: about ${x.pages.toFixed(1)} pages, over the target of ${x.budget}` });
      if (pages.totalBudget && pages.total > pages.totalBudget) items.push({ line: 0, group: 'check', kind: 'length', msg: `whole note about ${pages.total.toFixed(1)} pages, over the target of ${pages.totalBudget}` });
    } catch (e) { console.error('writing-tracker: section pages', e); }
    items.sort((x, y) => EXPORT_GROUPS.indexOf(x.group) - EXPORT_GROUPS.indexOf(y.group) || x.line - y.line);
    let canAppendix = false; try { canAppendix = this.graph(file.path, text).recorded; } catch (e) {}
    new ExportCheckModal(this.app, this, file, items, pages, canAppendix).open();
  }

  // The review copy's text: after each claim sentence a margin note (<span class="wt-rv">) with its state and where its
  // support is, and beside each open slot's line what goes there. Inserted from the end of each line backwards, so the
  // offsets of the sentences recorded for that line stay right.
  reviewMarked(file, text, rec) {
    const g = this.graph(file.path, text); if (!g.recorded) return null;
    const esc = (t) => String(t || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\|/g, '/');
    const treeOf = (i) => proofTree('#' + i, (k) => supportersIn(g.edges, Number(k.slice(1))).map((x) => ({ key: '#' + x.j, type: x.type })));
    const rows = claimReport(g.sents, g.paras, rec, g.edges, treeOf, g.ext);
    const lines = text.split('\n'), at = new Map();
    const put = (line, ch, html) => { if (!at.has(line)) at.set(line, []); at.get(line).push({ ch, html }); };
    // claims are numbered C1, C2 … in reading order, so an evidence note can name them in a few letters
    const cid = new Map(); rows.filter((r) => r.q.kind === 'text').sort((a, b) => a.q.line - b.q.line || a.q.from - b.q.from).forEach((r, k) => cid.set(r.q.i, 'C' + (k + 1)));
    for (const r of rows) {
      const q = r.q; if (q.kind !== 'text') continue;
      const L = lines[q.line] || ''; if (/^\s*\|/.test(L)) continue;             // table rows have no room
      const ev = (r.st.evidence || []).map((n) => g.sents[Number(String(n.key).slice(1))]).filter(Boolean);
      const heads = [...new Set(ev.map((z) => z.head).filter(Boolean))];
      let note;
      if (r.st.state === '갖춤') note = ev.length ? `evidence: ${heads.slice(0, 2).join(', ') || 'this section'}${heads.length > 2 ? ` +${heads.length - 2}` : ''}` : r.st.note;
      else note = r.st.note;
      const cls = r.st.state === '부족' ? 'wt-rv is-weak' : r.st.state === '예정' ? 'wt-rv is-planned' : 'wt-rv';
      put(q.line, q.to, `<span class="${cls}"><b>${cid.get(q.i)} ${esc(enLabel(r.st.state))}</b> · ${esc(note)}</span>`);
    }
    // evidence sentences: which claims they hold up (the claims whose proof chain reaches them), so a reader can go from
    // the evidence back to the claim as well as from the claim to its evidence
    const tagOf = (q) => (/^([\d.]*\d)/.exec(q.head || '') || [])[1] || (q.head || '').slice(0, 8);
    const holds = new Map();
    for (const r of rows) {
      if (r.q.kind !== 'text') continue;
      for (const n of r.st.evidence || []) {
        const j = Number(String(n.key).slice(1)); if (!g.sents[j] || j === r.q.i) continue;
        if (!holds.has(j)) holds.set(j, []);
        if (!holds.get(j).includes(r.q)) holds.get(j).push(r.q);
      }
    }
    for (const [j, cs] of holds) {
      const q = g.sents[j]; if (q.kind !== 'text' || /^\s*\|/.test(lines[q.line] || '')) continue;
      const ids = cs.map((c) => cid.get(c.i)).filter(Boolean);
      put(q.line, q.to, `<span class="wt-rv is-support"><b>↑ supports</b> ${ids.slice(0, 4).join(', ')}${ids.length > 4 ? ` +${ids.length - 4}` : ''}</span>`);
    }
    for (const z of (rec && rec.slots) || []) if (!z.fill && z.line && lines[z.line - 1] != null) put(z.line - 1, lines[z.line - 1].length, `<span class="wt-rv is-slot"><b>slot</b> · ${esc(z.desc)}</span>`);
    for (const [ln, xs] of at) {
      let L = lines[ln];
      for (const x of xs.sort((a, b) => b.ch - a.ch)) L = L.slice(0, x.ch) + x.html + L.slice(x.ch);
      lines[ln] = L;
    }
    // the document map, cut by section: under each ## / ### heading, that section's paragraphs and their links
    const maps = this.sectionMaps(g, rec, text.split('\n'), rows);
    for (const m of maps.sort((a, b) => b.line - a.line)) lines.splice(m.line + 1, 0, '', m.svg, '');
    return lines.join('\n');
  }

  // One inline SVG per section (## or ###) with at least two paragraphs: a row per paragraph (a dot for its role, red
  // when a claim in it is short of support; its intent or first words), arcs on the left between paragraphs of the
  // section that are linked, and on the right the other sections it links to. Inline SVG (not an image file), so the
  // theme and SRP Citations do not count it as a figure and the copy's figure numbers stay those of the note.
  sectionMaps(g, rec, lines, claimRows) {
    const xml = (t) => String(t || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const L = linkIntents(g.paras, rec, null);
    const heads = []; lines.forEach((l, i) => { const m = /^(#{2,3})\s+(.*)$/.exec(l); if (m) heads.push({ line: i, level: m[1].length, name: plain(m[2]) }); });
    const secOf = (ln) => { let h = null; for (const x of heads) { if (x.line <= ln) h = x; else break; } return h; };
    const sentsOf = new Map(); for (const q of g.sents) { if (!sentsOf.has(q.para)) sentsOf.set(q.para, []); sentsOf.get(q.para).push(q); }
    const weak = new Set(claimRows.filter((r) => r.st.state === '부족').map((r) => r.q.para));
    const nodes = [];
    for (const p of g.paras) {
      const qs = sentsOf.get(p.idx) || []; if (!qs.length || qs.every((q) => isRefSent(q))) continue;
      const h = secOf(p.start); if (!h || /검토 메모|작업 메모|제출본에서 삭제|참고문헌|references|bibliography|출처/i.test(h.name)) continue;
      const x = L.byPara.get(p.idx);
      nodes.push({ p, h, role: x ? x.role : '', label: plain(x && x.intent ? x.intent : (p.show || qs[0].text)) });
    }
    const pa = (i) => (g.sents[i] ? g.sents[i].para : null), seen = new Set(), links = [];
    for (const e of g.edges) { const u = pa(e.a), v = pa(e.b); if (u == null || v == null || u === v) continue; const k = Math.min(u, v) + ':' + Math.max(u, v); if (!seen.has(k)) { seen.add(k); links.push([u, v]); } }
    const byPara = new Map(nodes.map((n) => [n.p.idx, n]));
    const tag = (h) => (/^([\d.]*\d)/.exec(h.name) || [])[1] || h.name.slice(0, 8);
    const COLOR = { 문제: '#d97706', 배경: '#d97706', 주장: '#2f2a28', 근거: '#2563eb', 정의: '#2563eb', 방법: '#16a34a', 계획: '#16a34a', 정리: '#7c3aed', 전환: '#7c3aed' };
    const out = []; let first = true;
    for (const h of heads) {
      const ns = nodes.filter((n) => n.h === h); if (ns.length < 2) continue;
      // narrow, for the right margin: arcs, dot, a short label, and the other sections it links to
      const RH = 14, TOP = first ? 24 : 4, W = 200, AX = 20, TX = 31, LMAX = 12;
      const y = new Map(ns.map((n, k) => [n.p.idx, TOP + k * RH + RH / 2]));
      const H = TOP + ns.length * RH + 4;
      const parts = [];
      if (first) parts.push(`<text x="0" y="9" font-size="8" fill="#8a7f7b">Document map · dot: paragraph role, red: unsupported</text><text x="0" y="19" font-size="8" fill="#8a7f7b">arcs: links in this section · ↔: other sections</text>`);
      for (const [u, v] of links) {
        if (!y.has(u) || !y.has(v)) continue;
        const ya = y.get(u), yb = y.get(v), d = Math.min(AX - 6, 6 + Math.sqrt(Math.abs(yb - ya)) * 2.4);
        parts.push(`<path d="M ${AX} ${ya} C ${AX - d} ${ya}, ${AX - d} ${yb}, ${AX} ${yb}" fill="none" stroke="#9a8f8a" stroke-width="0.9" opacity="0.7"/>`);
      }
      for (const n of ns) {
        const yy = y.get(n.p.idx), wk = weak.has(n.p.idx);
        parts.push(`<circle cx="${AX + 5}" cy="${yy}" r="3" fill="${wk ? '#cd2623' : COLOR[n.role] || '#c8c2bf'}"${wk ? ' stroke="#cd2623" stroke-opacity="0.3" stroke-width="3"' : ''}/>`);
        const lab = n.label.length > LMAX ? n.label.slice(0, LMAX - 1) + '…' : n.label;
        const ext = [...new Set(links.filter(([u, v]) => u === n.p.idx || v === n.p.idx).map(([u, v]) => byPara.get(u === n.p.idx ? v : u)).filter((m) => m && m.h !== h).map((m) => tag(m.h)))];
        parts.push(`<text x="${TX}" y="${yy + 3.2}" font-size="9" fill="${wk ? '#cd2623' : '#4a4441'}">${xml(lab)}${ext.length ? `<tspan font-size="7.5" fill="#8a7f7b"> ↔${xml(ext.slice(0, 2).join('·') + (ext.length > 2 ? '…' : ''))}</tspan>` : ''}</text>`);
      }
      out.push({ line: h.line, svg: `<svg xmlns="http://www.w3.org/2000/svg" class="wt-secmap" viewBox="0 0 ${W} ${H}" font-family="Apple SD Gothic Neo, Noto Sans KR, sans-serif">${parts.join('')}</svg>` });
      first = false;
    }
    return out;
  }

  // Export the note with the margin notes: a temporary copy beside it ("<name> (review copy)"), exported with Obsidian's own
  // Export to PDF, then removed once the export is done or cancelled; the note itself is never changed.
  async exportReviewCopy(file) {
    const text = await this.app.vault.read(file);
    const marked = this.reviewMarked(file, text, await this.readRec(file));
    if (!marked) { new Notice('No recorded links, so no review marks can be made'); return; }
    const dir = file.parent && file.parent.path !== '/' ? file.parent.path + '/' : '';
    const path = dir + file.basename + ' (review copy).md';
    const old = this.app.vault.getAbstractFileByPath(path); if (old) await this.app.vault.delete(old);
    const tmp = await this.app.vault.create(path, marked);
    // the copy's own cssclass makes room in the right margin for the notes (official frontmatter API, copy only)
    await this.app.fileManager.processFrontMatter(tmp, (fm) => { const c = fm.cssclasses; fm.cssclasses = (Array.isArray(c) ? c : c ? [c] : []).concat('wt-review'); });
    const back = this.app.workspace.getLeavesOfType('markdown').find((l) => l.view.file === file);
    const leaf = this.app.workspace.getLeaf('tab');
    await leaf.openFile(tmp, { state: { mode: 'preview' } });
    this.app.workspace.setActiveLeaf(leaf, { focus: true });
    await new Promise((r) => setTimeout(r, 800));
    this.pdfExport(tmp);
    const t0 = Date.now();
    const done = async () => {
      // the export window, the save dialog and the print run are over (or ten minutes passed)
      const busy = document.querySelector('.modal-container') || document.querySelector('body > .print');
      if (busy && Date.now() - t0 < 600000) return void setTimeout(done, 2000);
      try { leaf.detach(); } catch (e) {}
      const f = this.app.vault.getAbstractFileByPath(path); if (f) await this.app.vault.delete(f);
      if (back) this.app.workspace.setActiveLeaf(back, { focus: true });
    };
    setTimeout(done, 3000);
  }

  // The PDF export's text box in CSS px: page size, margins and downscale from the export settings, @page rules and
  // the print font size from the theme. (The same measure as SRP Citations' page estimate.)
  printSetup() {
    const mm = 96 / 25.4;
    let page = { w: 210, h: 297 }, margin = [15, 15, 15, 15], font = null;
    const sizes = { A3: [297, 420], A4: [210, 297], A5: [148, 210], Letter: [215.9, 279.4], Legal: [215.9, 355.6], Tabloid: [279.4, 431.8] };
    const conf = this.app.vault.getConfig && this.app.vault.getConfig('pdfExportSettings');
    if (conf && sizes[conf.pageSize]) page = { w: sizes[conf.pageSize][0], h: sizes[conf.pageSize][1] };
    if (conf && conf.landscape) page = { w: page.h, h: page.w };
    const scale = conf && conf.downscalePercent ? conf.downscalePercent / 100 : 1;
    const toMm = (v) => { const m = /([\d.]+)\s*(mm|cm|in|px|pt)/.exec(v); if (!m) return null; const n = parseFloat(m[1]); return { mm: n, cm: n * 10, in: n * 25.4, px: n / mm, pt: n * 25.4 / 72 }[m[2]]; };
    for (const sheet of document.styleSheets) {
      let rules; try { rules = sheet.cssRules; } catch (e) { continue; }
      for (const r of rules) {
        if (!(r instanceof CSSMediaRule) || !/print/.test(r.conditionText || r.media.mediaText)) continue;
        for (const inner of r.cssRules) {
          if (inner instanceof CSSPageRule) {
            const mg = inner.style.getPropertyValue('margin').trim().split(/\s+/).map(toMm).filter((x) => x != null);
            if (mg.length) margin = [mg[0], mg[1] ?? mg[0], mg[2] ?? mg[0], mg[3] ?? mg[1] ?? mg[0]];
          } else if (inner instanceof CSSStyleRule && inner.selectorText === '.markdown-preview-view' && inner.style.fontSize) font = inner.style.fontSize;
        }
      }
    }
    return { width: (page.w - margin[1] - margin[3]) * mm / scale, height: (page.h - margin[0] - margin[2]) * mm / scale, font };
  }

  // Pages per ## section: the note laid out off screen at the export's text width, cut at its H2 headings.
  // Budgets come from track_budget ({"1": 2.5, total: 10}: keys are section numbers).
  async measureSections(file, text) {
    const fm = (this.app.metadataCache.getFileCache(file) || {}).frontmatter || {};
    const budget = fm.track_budget && typeof fm.track_budget === 'object' ? fm.track_budget : {};
    const fmEnd = /^---\n[\s\S]*?\n---\n?/.exec(text), skip = fmEnd ? fmEnd[0].split('\n').length - 1 : 0;
    const body = fmEnd ? text.slice(fmEnd[0].length) : text;
    const setup = this.printSetup();
    const host = document.body.createDiv({ cls: 'wt-page-measure' });
    host.style.setProperty('--wt-measure-width', setup.width + 'px');
    if (setup.font) host.style.setProperty('--wt-measure-font', setup.font);
    const el = host.createDiv({ cls: 'markdown-preview-view markdown-rendered' });
    const comp = new Component(); comp.load();
    try {
      await MarkdownRenderer.render(this.app, body, el, file.path, comp);
      await new Promise((r) => setTimeout(r, 500));
      const top0 = el.getBoundingClientRect().top, H = el.scrollHeight;
      const heads = [...el.querySelectorAll('h2')].map((h) => ({ name: h.textContent.trim(), y: h.getBoundingClientRect().top - top0 }));
      const srcHeads = []; body.split('\n').forEach((l, k) => { if (/^##\s/.test(l)) srcHeads.push(k + skip); });
      const per = [];
      if (heads.length && heads[0].y > 40) per.push({ name: '(before the first section)', pages: heads[0].y / setup.height, budget: null, line: skip });
      heads.forEach((h, i) => {
        const end = i + 1 < heads.length ? heads[i + 1].y : H, key = (/^(\d+)/.exec(h.name) || [])[1];
        const lim = key != null && budget[key] != null ? Number(budget[key]) : null;
        per.push({ name: h.name, pages: (end - h.y) / setup.height, budget: lim, line: srcHeads[i] });
      });
      return { per, total: H / setup.height, totalBudget: Number(budget.total) || null };
    } finally { comp.unload(); host.remove(); }
  }

  // Sentence graph of a note: rules at once, meaning when the local server answers (cached per note).
  // A note whose writer recorded its sentence links (.wt record, "links") shows those; others get the guesses.
  graph(path, text) {
    let g = this.graphs.get(path);
    const stamp = this.recStamp({ path });
    if (g && g.text === text && g.stamp === stamp) return g;
    const paras = paragraphs(text), sents = sentences(text, paras);
    let rec = null; if (stamp) try { rec = JSON.parse(require('fs').readFileSync(this.recFile(path), 'utf8')); } catch (e) {}
    const others = new Map();
    for (const n of extNotes(rec)) { try { others.set(n, paragraphs(require('fs').readFileSync(require('path').join(this.app.vault.adapter.getBasePath(), n), 'utf8'))); } catch (e) { others.set(n, null); } }
    const R = recordedRelations(sents, rec, others);
    if (R.any) { g = { text, stamp, paras, sents, edges: R.edges, ext: R.ext, planned: R.planned, slots: (rec && rec.slots) || [], lost: R.lost.length, recorded: true, cites: citeChecks(sents, rec), lint: lintRecord(sents, R, rec) }; this.graphs.set(path, g); return g; }
    g = { text, stamp, paras, sents, edges: sentenceRelations(sents, null), ext: [], recorded: false, cites: citeChecks(sents, rec) };
    this.graphs.set(path, g);
    return g;
  }
  redraw() {
    for (const l of this.app.workspace.getLeavesOfType('markdown')) { const cm = l.view.editor && l.view.editor.cm; if (cm) cm.dispatch({ effects: refreshEffect.of(null) }); }
    this.views().forEach((v) => (v.mapMode ? v.render() : v.renderCurrent()));
  }
  // notes that have a writing record (<vault>/.wt/<path>.json), most recently recorded first; cached 30 s
  recordedNotes() {
    const now = Date.now();
    if (this.recNotes && now - this.recNotes.t < 30000) return this.recNotes.list;
    const fs = require('fs'), pth = require('path'), base = pth.join(this.app.vault.adapter.getBasePath(), '.wt'), out = [];
    const walk = (d) => { let es = []; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; } for (const e of es) { const p = pth.join(d, e.name); if (e.isDirectory()) walk(p); else if (e.name.endsWith('.md.json')) { const f = this.app.vault.getAbstractFileByPath(pth.relative(base, p).slice(0, -5).split(pth.sep).join('/')); if (f instanceof TFile) { let t = 0; try { t = fs.statSync(p).mtimeMs; } catch (e2) {} out.push({ f, t }); } } } };
    walk(base);
    const list = out.sort((x, y) => y.t - x.t).map((x) => x.f);
    this.recNotes = { t: now, list };
    return list;
  }
  onSentence(path, i) {
    if (this.cur && this.cur.path === path && this.cur.i === i) return;
    this.cur = { path, i };
    clearTimeout(this.curTimer);
    this.curTimer = setTimeout(() => this.views().forEach((v) => { if (v.mapMode) { if (v.last && v.last.file.path === path) v.render(); } else v.renderCurrent(); }), 120);
    this.rvRepaint();
  }
  // repaint the reading-view marks of every open note in reading mode
  rvRepaint() {
    clearTimeout(this.rvPaintTimer);
    this.rvPaintTimer = setTimeout(() => { for (const l of this.app.workspace.getLeavesOfType('markdown')) { const v = l.view; if (v.getMode && v.getMode() === 'preview') { try { rvPaint(this, v); } catch (e) { console.error('writing-tracker: reading view marks', e); } } } }, 60);
  }

  // Intent records: <vault>/.wt/<note path>.json, written by the agent (wt.js intent); the panel only shows them.
  // Links other notes' records make to a note's paragraphs: note path -> [{ from, text, at, type, why, fromIsA }].
  // Rebuilt from <vault>/.wt at most every 10 s.
  incomingFor(path) {
    const now = Date.now();
    if (!this.inIdx || now - this.inIdx.t > 10000) {
      const fs = require('fs'), pth = require('path'), dir = pth.join(this.app.vault.adapter.getBasePath(), '.wt'), m = new Map();
      const walk = (d) => { let es = []; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; } for (const e of es) { const p = pth.join(d, e.name); if (e.isDirectory()) walk(p); else if (e.name.endsWith('.json')) {
        let rec; try { rec = JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e2) { continue; }
        for (const l of rec.links || []) for (const [tgt, src, fromIsA] of [[l.b, l.a, true], [l.a, l.b, false]]) {
          if (!tgt || !tgt.note || !src || src.note) continue;
          if (!m.has(tgt.note)) m.set(tgt.note, []); m.get(tgt.note).push({ from: rec.note, text: src.text, line: src.line, at: tgt.at, type: l.type, why: l.why || '', fromIsA });
        } } } };
      walk(dir); this.inIdx = { t: now, m };
    }
    return this.inIdx.m.get(path) || [];
  }
  // papers declared in any note's properties (usually the project MOC): paper: "~/…/main.tex" (or a list)
  papers() {
    const out = [];
    for (const f of this.app.vault.getMarkdownFiles()) {
      const fm = (this.app.metadataCache.getFileCache(f) || {}).frontmatter; if (!fm || !fm.paper) continue;
      for (const v of [].concat(fm.paper)) {
        const main = expandHome(v); if (out.some((o) => o.main === main)) continue;
        // the paper's own \title: "Short: the rest" gives the short name and the subtitle
        let title = ''; try { const t = fsx().readFileSync(main, 'utf8'), k = t.search(/\\title\s*\{/); if (k >= 0) title = plainTex(texBrace(t, t.indexOf('{', k))[0].replace(/\\\\/g, ' ')); } catch (e) {}
        const project = fm.project || f.parent.name, short = (title.split(':')[0] || px().basename(px().dirname(main))).trim();
        out.push({ main, project, short, sub: title.includes(':') ? title.slice(title.indexOf(':') + 1).trim() : '', name: `${project} · ${short}`, from: f.path });
      }
    }
    return out;
  }
  // a paper opens as its PDF; the .tex source is a button away
  async openPaper(main) { await this.openPdf(main); }
  async openSource(main, file) {
    let leaf = this.app.workspace.getLeavesOfType(PAPER_VIEW).find((l) => l.view.main === main);
    if (!leaf) leaf = this.app.workspace.getLeaf('split', 'vertical');
    await leaf.setViewState({ type: PAPER_VIEW, active: true, state: { main, file: file || main } });
    if (this.paperCur && this.paperCur.main === main && leaf.view.file === this.paperCur.file) leaf.view.mark(this.paperCur.i);
  }
  pdfOf(main) { return main.replace(/\.tex$/, '.pdf'); }
  async openPdf(main, split) {
    let leaf = this.app.workspace.getLeavesOfType(PDF_VIEW).find((l) => l.view.pdf === this.pdfOf(main));
    if (!leaf) { leaf = split ? this.app.workspace.getLeaf('split', 'vertical') : this.app.workspace.getLeaf('tab'); await leaf.setViewState({ type: PDF_VIEW, state: { pdf: this.pdfOf(main) } }); }
    this.app.workspace.revealLeaf(leaf);
  }
  compile(main, btn) {
    if (btn) { btn.setText('Compiling…'); btn.disabled = true; }
    require('child_process').execFile('latexmk', ['-pdf', '-interaction=nonstopmode', '-synctex=1', px().basename(main)], { cwd: px().dirname(main), env: TEX_ENV(), maxBuffer: 64 << 20, timeout: 300000 }, (err) => {
      if (btn) { btn.setText('Compile'); btn.disabled = false; }
      if (err) {
        let log = ''; try { log = fsx().readFileSync(main.replace(/\.tex$/, '.log'), 'utf8'); } catch (e) {}
        const errs = log.split('\n').filter((l) => l.startsWith('! ')).slice(0, 5).join('\n');
        new Notice('Compile failed\n' + (errs || String(err.message).slice(0, 200)), 10000); return;
      }
      new Notice('Compile done');
      for (const l of this.app.workspace.getLeavesOfType(PDF_VIEW)) if (l.view.pdf === this.pdfOf(main)) l.view.render();
    });
  }
  // record of a .tex file: <git top>/.wt/<path from git top>.json
  texRecFile(f) { const top = gitTop(px().dirname(f)) || px().dirname(f); return px().join(top, '.wt', px().relative(top, f) + '.json'); }
  paperGraph(file) {
    const c = (this.pgCache = this.pgCache || new Map()).get(file);
    if (c && Date.now() - c.t < 3000) return c.g;
    const g = this.paperGraphRead(file); this.pgCache.set(file, { t: Date.now(), g }); return g;
  }
  paperGraphRead(file) {
    const text = fsx().readFileSync(file, 'utf8'), { paras, sents } = texParse(text);
    const recPath = this.texRecFile(file), top = gitTop(px().dirname(file)) || px().dirname(file), me = px().relative(top, file);
    let rec = null; try { rec = JSON.parse(fsx().readFileSync(recPath, 'utf8')); } catch (e) {}
    const base = this.app.vault.adapter.getBasePath(), others = new Map(), otherSents = new Map();
    for (const n of extNotes(rec)) { try { others.set(n, paragraphs(fsx().readFileSync(px().join(base, n), 'utf8'))); } catch (e) { others.set(n, null); } }
    const sentsOf = (rel) => { if (!otherSents.has(rel)) { try { otherSents.set(rel, texParse(fsx().readFileSync(px().join(top, rel), 'utf8')).sents); } catch (e) { otherSents.set(rel, null); } } return otherSents.get(rel); };
    for (const n of xfFiles(rec)) sentsOf(n);
    const R = recordedRelations(sents, rec, others, otherSents, (rel) => { try { return JSON.parse(fsx().readFileSync(px().join(top, '.wt', rel + '.json'), 'utf8')).slots || []; } catch (e) { return []; } });
    // links other files of the paper make to this one (their records in <top>/.wt)
    const inc = [];
    const walk = (d) => { let es = []; try { es = fsx().readdirSync(d, { withFileTypes: true }); } catch (e) { return; } for (const e of es) { const pth = px().join(d, e.name); if (e.isDirectory()) walk(pth); else if (e.name.endsWith('.tex.json') && pth !== recPath) {
      let r2; try { r2 = JSON.parse(fsx().readFileSync(pth, 'utf8')); } catch (e2) { continue; }
      for (const l of r2.links || []) for (const [here, there, hereIsA] of [[l.a, l.b, true], [l.b, l.a, false]]) {
        if (!here || here.file !== me || !there || there.file || there.note) continue;
        const r = resolveSent(sents, here.at); if (!r) continue;
        const ts = sentsOf(r2.note), t = ts ? resolveSent(ts, there) : null;
        inc.push({ s: r.s.i, file: r2.note, j: t ? t.s.i : null, q: t ? t.s : null, type: l.type, why: l.why || '', thereIsA: !hereIsA });
      } } } };
    walk(px().join(top, '.wt'));
    return { text, paras, sents, edges: R.edges, ext: R.ext, xf: R.xf, inc, planned: R.planned, slots: (rec && rec.slots) || [], lost: R.lost.length, rec, top, me };
  }
  // all links of sentence i: [{ file (absolute), j, q, tags: Set (English), why }], same file first, then other
  // files of the paper; and the links to vault notes
  paperLinks(g, i, file) {
    const map = new Map(), add = (f, j, q, tag, why) => { if (j == null) return; const k = f + '#' + j; if (!map.has(k)) map.set(k, { file: f, j, q, tags: new Set(), why: '' }); const x = map.get(k); x.tags.add(tag); if (why) x.why = why; };
    for (const e of g.edges) { const j = e.a === i ? e.b : e.b === i ? e.a : null; if (j != null) add(file, j, g.sents[j], REL_EN[e.a === i ? REL_BACK[e.type] : e.type], e.why); }
    for (const x of g.xf) if (x.s === i) add(px().join(g.top, x.file), x.j, x.q, REL_EN[x.out ? REL_BACK[x.type] : x.type], x.why);
    for (const x of g.inc) if (x.s === i) add(px().join(g.top, x.file), x.j, x.q, REL_EN[x.thereIsA ? x.type : REL_BACK[x.type]], x.why);
    const list = [...map.values()].sort((a, b) => (a.file !== file) - (b.file !== file) || a.file.localeCompare(b.file) || a.j - b.j);
    return { list, notes: g.ext.filter((x) => x.s === i) };
  }
  // supporters of a paper sentence "<file>#<i>", across the paper's files
  paperSupport(key) {
    const k = key.lastIndexOf('#'), f = key.slice(0, k), i = Number(key.slice(k + 1));
    let g; try { g = this.paperGraph(f); } catch (e) { return []; }
    const out = supportersIn(g.edges, i).map((x) => ({ key: f + '#' + x.j, type: x.type, why: x.why }));
    for (const x of g.xf) if (x.s === i && x.j != null) {
      if (!x.out && SUPPORT.has(x.type)) out.push({ key: px().join(g.top, x.file) + '#' + x.j, type: x.type, why: x.why });
      else if (x.out && x.type === '정리') out.push({ key: px().join(g.top, x.file) + '#' + x.j, type: '바탕', why: x.why });
    }
    for (const x of g.inc) if (x.s === i && x.j != null) {
      if (x.thereIsA && SUPPORT.has(x.type)) out.push({ key: px().join(g.top, x.file) + '#' + x.j, type: x.type, why: x.why });
      else if (!x.thereIsA && x.type === '정리') out.push({ key: px().join(g.top, x.file) + '#' + x.j, type: '바탕', why: x.why });
    }
    return out.concat(plannedSupporters(g.planned || [], i, g.me));
  }
  // Proof chain, one step at a time (2026-12-01 user: listing every sentence was hard to read → click to follow).
  // Head: the trail from where the walk started (click a step to go back) and the verdict. Below: only the sentences
  // that directly support the current one, grouped by relation, each named by its recorded reason (full sentence on
  // hover); ● marks a branch that reaches evidence (evidence, an example or a cited sentence). A click steps down: the editor goes
  // to that sentence and it becomes the current one.
  proofBlock(parent, tree, root, textOf, onPick, en) {
    if (!tree.length) return;
    const name = (t) => (en ? REL_EN[t] || t : relLabel(t));
    const tx = (k) => (textOf(k) || {});
    const short = (t, n) => { t = (t || '').replace(/\*\*|==|`/g, '').replace(/^\[![^\]]*\]\s*/, '').trim(); return t.length > n ? t.slice(0, n) + '…' : t; };
    const kids = (k) => tree.filter((n) => n.parent === k);
    const isEv = (n) => EVIDENCE_TYPES.has(n.type);
    const cited = (n) => !n.planned && CITES.test(tx(n.key).text || '');
    const reach = new Map();
    const reaches = (n) => { if (reach.has(n.key)) return reach.get(n.key); const v = isEv(n) || cited(n) || kids(n.key).some(reaches); reach.set(n.key, v); return v; };
    tree.forEach(reaches);
    // the trail: kept while the walk goes down through clicks here; reset when the cursor lands elsewhere
    let trail = this.proofTrail || [];
    const at = trail.findIndex((x) => x.key === root);
    trail = at >= 0 ? trail.slice(0, at + 1) : [{ key: root, label: short(tx(root).text, 18) }];
    this.proofTrail = trail;
    const rootText = tx(root).text || '';
    const st = claimStatus(tree, rootText);
    const direct = kids(root);
    const b = parent.createDiv({ cls: 'wt-block wt-proof' });
    const head = b.createDiv({ cls: 'wt-head wt-proof-head' });
    head.createSpan({ text: 'Proof chain' });
    head.createSpan({ cls: 'wt-proof-state is-' + ({ 증명됨: 'ok', '인용 근거': 'cite', '근거 예정': 'plan' }[st.state] || 'none'), text: enLabel(st.state) });
    const byType = new Map();
    for (const n of direct) { const t = name(n.type); if (!byType.has(t)) byType.set(t, []); byType.get(t).push(n); }
    head.createSpan({ cls: 'wt-proof-count', text: [...byType].map(([t, l]) => `${t} ${l.length}`).join(' · ') });
    if (trail.length > 1) {
      const crumbs = b.createDiv({ cls: 'wt-proof-trail' });
      trail.forEach((x, k) => {
        if (k) crumbs.createSpan({ cls: 'wt-proof-sep', text: '›' });
        const c = crumbs.createSpan({ cls: 'wt-proof-crumb' + (k === trail.length - 1 ? ' is-here' : ''), text: x.label });
        setTooltip(c, short(tx(x.key).text, 300));
        if (k < trail.length - 1) c.onclick = () => onPick(x.key);
      });
    }
    const ORDER = ['evidence', 'example', 'reason', 'answers', 'elaborates', 'detail'];
    const groups = [...byType].sort((p, q) => { const i = ORDER.indexOf(p[0]), j = ORDER.indexOf(q[0]); return (i < 0 ? 99 : i) - (j < 0 ? 99 : j); });
    for (const [t, list] of groups) {
      const g = b.createDiv({ cls: 'wt-proof-group' });
      g.createDiv({ cls: 'wt-proof-gname', text: t });
      list.sort((p, q) => (reach.get(q.key) ? 1 : 0) - (reach.get(p.key) ? 1 : 0));
      for (const n of list) {
        const info = n.planned ? { text: (n.info ? n.info.desc : n.key.slice(5)), line: null } : tx(n.key);
        const r = g.createDiv({ cls: 'wt-proof-step' + (n.planned ? ' is-slot' : '') + (reach.get(n.key) ? ' is-reach' : '') });
        r.createSpan({ cls: 'wt-proof-dot', text: n.planned ? '◌' : reach.get(n.key) ? '●' : '○' });
        const label = n.planned ? 'slot · ' + short(info.text, 30) : (n.why ? short(n.why, 40) : short(info.text, 40));
        r.createSpan({ cls: 'wt-proof-label', text: label });
        if (cited(n)) r.createSpan({ cls: 'wt-proof-cite', text: 'cited' });
        const more = kids(n.key).length;
        const meta = [info.line != null ? 'L' + (info.line + 1) : '', more ? `› ${more}` : ''].filter(Boolean).join('  ');
        if (meta) r.createSpan({ cls: 'wt-proof-meta', text: meta });
        setTooltip(r, short(info.text, 400));
        if (!n.planned) r.onclick = () => { this.proofTrail = trail.concat([{ key: n.key, label }]); onPick(n.key); };
      }
    }
  }
  // Claims without support: claims of the paper (all its files) or of a note with no support
  unprovedBlock(parent, list, onPick) {
    if (!list.length) return;
    const b = parent.createDiv({ cls: 'wt-block' });
    const d = b.createEl('details'); d.createEl('summary', { cls: 'wt-head', text: `Unsupported claims ${list.length}` });
    for (const x of list) { const r = d.createDiv({ cls: 'wt-row' }); const body = r.createDiv({ cls: 'wt-rel-body' }); if (x.place) body.createDiv({ cls: 'wt-rel-src', text: x.place }); body.createDiv({ cls: 'wt-line', text: x.text.slice(0, 150) }); if (x.note) body.createDiv({ cls: 'wt-why', text: x.note }); r.onclick = () => onPick(x.key); }
  }
  paperFiles(main) { const dir = px().dirname(main); let files = [main]; try { files = files.concat(texInputs(fsx().readFileSync(main, 'utf8')).map((f) => px().join(dir, f)).filter((f) => fsx().existsSync(f))); } catch (e) {} return files; }
  // rows of links (panel and source view): tag, where, sentence, reason; a click makes that sentence current
  linkRows(parent, main, file, i, links, wide) {
    for (const x of links.list) {
      const same = x.file === file;
      const r = parent.createDiv({ cls: 'wt-row wt-rel' + (same ? (x.j < i ? ' is-before' : ' is-after') : '') });
      r.createSpan({ cls: 'wt-tag', text: [...x.tags].join(' · ') });
      const b = r.createDiv({ cls: 'wt-rel-body' });
      const cur = same ? null : px().basename(x.file);
      const head = x.q && x.q.head ? x.q.head : '';
      if (cur || head) b.createDiv({ cls: 'wt-rel-src', text: [cur, head].filter(Boolean).join(' · ') });
      b.createDiv({ cls: 'wt-line', text: (x.q ? x.q.text : '').slice(0, wide ? 260 : 160) });
      if (x.why) b.createDiv({ cls: 'wt-why', text: x.why });
      r.onclick = () => this.paperSelect(main, x.file, x.j, true);
    }
    for (const e of links.notes) {
      const r = parent.createDiv({ cls: 'wt-row wt-rel' });
      r.createSpan({ cls: 'wt-tag', text: REL_EN[e.out ? REL_BACK[e.type] : e.type] });
      const b = r.createDiv({ cls: 'wt-rel-body' }); b.createDiv({ cls: 'wt-rel-src', text: e.note.split('/').pop().replace(/\.md$/, '') });
      b.createDiv({ cls: 'wt-line', text: unmarkStr(e.p ? e.p.show : (e.at && e.at.text) || '').slice(0, 160) });
      if (e.why) b.createDiv({ cls: 'wt-why', text: e.why });
      r.onclick = () => { const f = this.app.vault.getAbstractFileByPath(e.note); if (f instanceof TFile) this.jump(f, e.p ? e.p.start : 0, true); };
    }
  }
  // one sentence of a paper is current: the PDF marks it and its links, the source view (if open) and the
  // side panel show it. Called by a click in the PDF, in the source view or in the panel.
  paperSelect(main, file, i, scrollPdf) {
    this.paperCur = { main, file, i };
    let g; try { g = this.paperGraph(file); } catch (e) { return; }
    const L = this.paperLinks(g, i, file);
    const marks = new Map(L.list.map((x) => [x.file + '#' + x.j, [...x.tags].join(' · ')]));
    for (const n of proofTree(file + '#' + i, (k) => this.paperSupport(k))) if (!marks.has(n.key)) marks.set(n.key, '↳ ' + (REL_EN[n.type] || n.type));
    this.pdfShow(main, file + '#' + i, marks, scrollPdf);
    for (const l of this.app.workspace.getLeavesOfType(PAPER_VIEW)) if (l.view.main === main && l.view.file === file) l.view.mark(i);
    this.views().forEach((v) => v.render());
  }
  pdfShow(main, key, labels, scroll) {
    for (const l of this.app.workspace.getLeavesOfType(PDF_VIEW)) if (l.view.main === main) l.view.highlight(key, labels, scroll);
  }
  kindOf(file) { return noteKind(file.path, (this.app.metadataCache.getFileCache(file) || {}).frontmatter || {}); }
  recFile(path) { return require('path').join(this.app.vault.adapter.getBasePath(), '.wt', path + '.json'); }
  recStamp(file) { try { return require('fs').statSync(this.recFile(file.path)).mtimeMs; } catch (e) { return 0; } }
  async readRec(file) { try { return JSON.parse(require('fs').readFileSync(this.recFile(file.path), 'utf8')); } catch (e) { return { version: 1, paras: [] }; } }
  async otherParas(rec) {
    const m = new Map();
    for (const e of rec.paras || []) for (const t of [...(e.basis || []), ...(e.promises || []).map((q) => q.payoff).filter(Boolean)]) {
      if (!t.note || m.has(t.note)) continue;
      const f = this.app.vault.getAbstractFileByPath(t.note);
      m.set(t.note, f instanceof TFile ? paragraphs(await this.app.vault.cachedRead(f)) : null);
    }
    return m;
  }
  async editRec(file, fn) {
    const fs = require('fs'), p = this.recFile(file.path);
    const rec = await this.readRec(file); fn(rec);
    fs.mkdirSync(require('path').dirname(p), { recursive: true });
    rec.note = file.path;
    fs.writeFileSync(p, JSON.stringify(rec, null, 1) + '\n');
    this.views().forEach((v) => v.render());
  }

  views() { return this.app.workspace.getLeavesOfType(VIEW).map((l) => l.view).filter((v) => v instanceof TrackerView); }
  sideLeaf() { return this.app.workspace.getLeavesOfType(VIEW).find((l) => l.getRoot() === this.app.workspace.rightSplit); }
  wideLeaf() { return this.app.workspace.getLeavesOfType(VIEW).find((l) => l.getRoot() === this.app.workspace.rootSplit); }

  // Keep one tracker tab in the right sidebar at all times (setting "Always show").
  async ensureSide(reveal = false) {
    const sides = this.app.workspace.getLeavesOfType(VIEW).filter((l) => l.getRoot() === this.app.workspace.rightSplit);
    sides.slice(1).forEach((l) => l.detach());
    let leaf = sides[0];
    if (!leaf) {
      leaf = this.app.workspace.getRightLeaf(false);
      if (!leaf) return;
      await leaf.setViewState({ type: VIEW, active: false });
    }
    if (reveal) this.app.workspace.revealLeaf(leaf);
  }

  async openView() {
    const w = this.wideLeaf(); if (w) w.detach();  // a wide panel left from an earlier version
    await this.ensureSide(true);
    this.views().forEach((v) => v.render());
  }

  async jump(file, line, newTab, ch = 0) {
    let leaf = this.app.workspace.getLeavesOfType('markdown').find((l) => l.view.file === file);
    if (!leaf) { leaf = this.app.workspace.getLeaf(newTab ? 'tab' : false); await leaf.openFile(file); }
    this.app.workspace.setActiveLeaf(leaf, { focus: true });
    const view = leaf.view;
    if (view.getMode && view.getMode() === 'preview') {
      // centered, as the editor branch does; the public applyScroll puts the line at the top
      const rd = view.previewMode.renderer;
      if (!(rd && rd.applyScroll && rd.applyScroll(line, { center: true }))) view.previewMode.applyScroll(line);
      // reading view: the sentence there becomes the current one, as a cursor move does in the editor
      const g = this.graph(file.path, view.data), q = sentenceAt(g.sents, line, ch);
      if (q) { this.file = file; this.onSentence(file.path, q.i); setTimeout(() => this.rvRepaint(), 300); }
      // reading view draws sections lazily with guessed heights, so the first scroll drifts as they render:
      // re-center on the sentence's drawn place a few times while the layout settles
      const recenter = () => {
        const box = rd && rd.previewEl; if (!box) return;
        const x = q && rvLocate(view.previewMode.containerEl, g, q.line).find((y) => y.q.i === q.i), r = x && rvRange(x.ix, x.f, x.t);
        if (!r) { if (rd.applyScroll) rd.applyScroll(line, { center: true }); return; }
        const b = r.getBoundingClientRect(), e = box.getBoundingClientRect(), d = (b.top + Math.min(b.height, e.height / 2) / 2) - (e.top + e.height / 2);
        if (Math.abs(d) > 30) box.scrollTop += d;
      };
      for (const ms of [120, 400, 900]) setTimeout(recenter, ms);
    }
    else { const pos = { line, ch }; view.editor.setCursor(pos); view.editor.scrollIntoView({ from: pos, to: pos }, true); }
  }

  async flags(file, a) {
    const out = [];
    if (a.mode === 'track') {
      const store = this.data.defs[file.path] || (this.data.defs[file.path] = {});
      let dirty = false;
      for (const r of a.rows) {
        const dl = a.defs.get(r.id); if (dl == null) continue;
        const dt = (a.units.find((u) => u.line === dl) || {}).text || '';
        if (store[r.id] == null) { store[r.id] = dt; dirty = true; continue; }
        if (store[r.id] !== dt) for (const u of r.list) if (u.line !== dl) out.push({ id: r.id, unit: u, reason: `definition line of ${r.id} changed` });
      }
      if (dirty) await this.saveData(this.data);
    } else {
      const acks = this.data.acks[file.path] || {};
      for (const r of a.rows) {
        const src = this.app.vault.getAbstractFileByPath(r.id);
        if (!(src instanceof TFile)) continue;
        const base = acks[r.id] != null ? acks[r.id] : file.stat.mtime;
        if (src.stat.mtime > base) for (const u of r.list) out.push({ id: r.id, unit: u, reason: `source changed ${new Date(src.stat.mtime).toLocaleString()}` });
      }
    }
    return out;
  }
  async ack(file, a, id) {
    if (a.mode === 'track') {
      const dl = a.defs.get(id);
      (this.data.defs[file.path] || (this.data.defs[file.path] = {}))[id] = (a.units.find((u) => u.line === dl) || {}).text || '';
    } else {
      const src = this.app.vault.getAbstractFileByPath(id);
      (this.data.acks[file.path] || (this.data.acks[file.path] = {}))[id] = src ? src.stat.mtime : Date.now();
    }
    await this.saveData(this.data);
  }
  async saveCheckpoint(file, a) {
    this.data.checkpoints[file.path] = { when: new Date().toLocaleString(), lines: a.units.map((u) => u.text) };
    await this.saveData(this.data);
  }

  findingStatus(file, a) {
    const store = this.data.findings[file.path] || (this.data.findings[file.path] = {});
    const out = {}; let dirty = false;
    for (const f of a.findings) {
      const t = clean(f.unit.text);
      if (store[f.id] == null) { store[f.id] = t; dirty = true; out[f.id] = 'unchanged'; }
      else out[f.id] = store[f.id] === t ? 'unchanged' : 'revised';
    }
    if (dirty) this.saveData(this.data);
    return out;
  }
  async exportGlossary(file, a) {
    const rows = a.glossary.map((g) => `| ${g.term} | ${clean(g.unit.text).replace(/\|/g, '/').slice(0, 300)} | ${g.defined ? '' : 'no explanation'} |`);
    const body = `# Glossary — ${file.basename}\n\n| Term | First line | Note |\n| --- | --- | --- |\n${rows.join('\n')}\n`;
    const path = `${file.parent ? file.parent.path + '/' : ''}${file.basename} — glossary.md`;
    const ex = this.app.vault.getAbstractFileByPath(path);
    if (ex instanceof TFile) await this.app.vault.modify(ex, body); else await this.app.vault.create(path, body);
    new Notice(`Glossary written to ${path}`);
  }
  changedSince(file, a) {
    const cp = this.data.checkpoints[file.path];
    if (!cp) return null;
    const before = new Set(cp.lines);
    return { when: cp.when, lines: a.units.filter((u) => !before.has(u.text)) };
  }
};
