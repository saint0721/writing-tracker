#!/usr/bin/env node
'use strict';
// Claude Code hook (SessionStart + Stop) for the Obsidian vault: when the agent is about to stop, check the
// notes it changed in this session with `wt.js gaps` and, if records are missing, ask the agent once to add
// them. It never blocks writing: it runs only at the end of a turn, asks once per turn (stop_hook_active),
// and does not ask again about gaps it already reported unless they grew.
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');

const VAULT = process.env.WT_VAULT || path.join(os.homedir(), 'Workspace', 'Obsidian');  // set WT_VAULT to your vault
const WT = path.join(__dirname, '..', 'wt.js');
const DIR = path.join(os.homedir(), '.cache', 'writing-tracker', 'sessions');
const SKIP = /(^|\/)(AGENTS|CLAUDE|README)\.md$|(^|\/)000_.*MOC\.md$|(^|\/)000_Wiki_Index\.md$/;

function readInput() { try { return JSON.parse(fs.readFileSync(0, 'utf8')); } catch (e) { return {}; } }
const inVault = (p) => !!p && path.resolve(p).startsWith(VAULT);
// papers declared in project MOCs (`paper: "~/…/main.tex"`): their folders are checked too, for .tex files
function paperDirs() {
  const out = [];
  for (const top of ['01_Projects', '04_Archive']) {
    const walk = (d, depth) => { let es = []; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
      for (const e of es) { const p = path.join(d, e.name);
        if (e.isDirectory() && depth < 4 && !e.name.startsWith('.')) walk(p, depth + 1);
        else if (e.name === '000_Project_MOC.md' || /^000_.+ MOC\.md$/.test(e.name)) { const m = /^paper:\s*"?([^"\n]+)"?/m.exec(fs.readFileSync(p, 'utf8').split('\n---')[0]); if (m) out.push(path.dirname(m[1].trim().replace(/^~(?=\/)/, os.homedir()))); } } };
    walk(path.join(VAULT, top), 0);
  }
  return out;
}
// the commit a repo was at when the session started (changes since then are this session's)
function headAt(dir, ms) { try { return execFileSync('git', ['-C', dir, 'rev-list', '-1', `--before=@${Math.floor(ms / 1000)}`, 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null; } catch (e) { return null; } }
const statePath = (id) => path.join(DIR, String(id).replace(/[^\w-]/g, '') + '.json');
function head() { try { return execFileSync('git', ['-C', VAULT, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch (e) { return null; } }
function save(id, st) { fs.mkdirSync(DIR, { recursive: true }); fs.writeFileSync(statePath(id), JSON.stringify(st)); }

// notes changed since the session began
function changedFiles(root, since, ext) {
  const out = [];
  const walk = (d) => { let es = []; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
    for (const e of es) {
      if (e.name.startsWith('.')) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(ext)) { try { if (fs.statSync(p).mtimeMs > since) out.push(p); } catch (e2) {} }
    } };
  walk(root);
  return out.filter((p) => !SKIP.test(path.relative(root, p)));
}
// only notes this session's tool calls touched (the user's own edits in Obsidian are left alone)
function touchedBySession(transcript, files) {
  let t = '';
  try { t = fs.readFileSync(transcript, 'utf8'); } catch (e) { return files; }
  const calls = [];
  for (const line of t.split('\n')) {
    if (!line.includes('"tool_use"')) continue;
    try { const m = JSON.parse(line); for (const c of (m.message && m.message.content) || []) if (c.type === 'tool_use') calls.push(JSON.stringify(c.input)); } catch (e) {}
  }
  const all = calls.join('\n');
  return files.filter((f) => all.includes(path.basename(f, '.md')) || all.includes(JSON.stringify(path.basename(f, '.md')).slice(1, -1)));
}

function main() {
  const h = readInput();
  const id = h.session_id || 'unknown';
  const papers = paperDirs();
  if (!inVault(h.cwd) && !papers.some((d) => path.resolve(h.cwd || '/').startsWith(path.dirname(d)))) return;
  if (h.hook_event_name === 'SessionStart') { save(id, { since: Date.now(), head: head(), reported: {} }); return; }
  if (h.hook_event_name !== 'Stop' || h.stop_hook_active) return;
  let st; try { st = JSON.parse(fs.readFileSync(statePath(id), 'utf8')); } catch (e) { save(id, { since: Date.now(), head: head(), reported: {} }); return; }
  const files = touchedBySession(h.transcript_path, changedFiles(VAULT, st.since, '.md').concat(...papers.map((d) => changedFiles(d, st.since, '.tex'))));
  const lines = [];
  for (const f of files) {
    const since = f.endsWith('.tex') ? headAt(path.dirname(f), st.since) || 'HEAD' : st.head || 'HEAD';
    let r; try { r = JSON.parse(execFileSync('node', [WT, 'gaps', f, '--since', since, '--json'], { encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'ignore'] })); } catch (e) { continue; }
    const rel = inVault(f) ? path.relative(VAULT, f) : f, before = st.reported[rel] || 0;
    if (r.missing > before) lines.push(`- ${rel}: ${r.sum.join(', ')}`);
    st.reported[rel] = Math.max(before, r.missing);
  }
  save(id, st);
  if (!lines.length) return;
  process.stdout.write(JSON.stringify({ decision: 'block', reason: `Writing Tracker: 이번 세션에 쓴 노트에 기록이 빠짐 (vault AGENTS.md "Recording while writing").\n${lines.join('\n')}\n노트·원고마다 \`node ${WT} gaps <파일> --since <세션 시작 커밋>\`(이 볼트는 ${st.head || 'HEAD'})으로 빠진 줄을 보고 기록을 남기고, 일부러 두는 것이면 보고에 한 줄로 적고 마칠 것. 글은 고치지 않음.` }));
}
main();
