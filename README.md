# Writing Tracker

Keeps long documents consistent while writing: what each sentence connects to, whether what is raised early is paid off later, which claims stand on what, and what to re-check after a change. It has two parts that share one analysis core:

- an Obsidian plugin (`obsidian-plugin/`): a side panel, sentence marks in the editor and in reading view, a document map, and a step-by-step proof chain;
- a command-line tool (`wt.js`) that writing agents use to record and check the same links, for Markdown notes and LaTeX papers.

It is built for Korean research writing (proposals, reports, papers) and pairs well with the [Saint Red Paper](https://github.com/saint0721/saint-red-paper) theme, but works with any theme. Relation names and messages are in Korean.

## Install

- With [BRAT](https://github.com/TfTHacker/obsidian42-brat): add the beta plugin `saint0721/writing-tracker`, then turn on `Writing Tracker` in Community plugins.
- By hand: download `main.js`, `manifest.json` and `styles.css` from the [latest release](https://github.com/saint0721/writing-tracker/releases/latest) into `<vault>/.obsidian/plugins/writing-tracker/`, then turn the plugin on.
- From source: `npm install`, then `WT_VAULT=/path/to/vault ./sync-to-vault.sh` (builds and copies the plugin; default vault `~/Workspace/Obsidian`).
- Desktop only: the panel reads its records from `<vault>/.wt/` on disk and runs `wt.js` for agents.

### With Saint Red Paper

The panel takes its accent, ink, fonts and table rules from the [Saint Red Paper](https://github.com/saint0721/saint-red-paper) theme when it is active (red relation names on white, serif note fonts, the theme's table rules), and falls back to Obsidian's own colors with any other theme. With the theme's companion plugin SRP Citations, reading-view marks keep clear of citation numbers and `@tab:`/`@hyp:` references, and claim kinds follow the theme's boxes (`[!hypothesis]` 가설, `[!rq]` 질문, `[!definition]` 전제, `[!box]` 판단).

### Disclosures

- Desktop only. The plugin reads its records from `<vault>/.wt/` on disk with Node's file system.
- No network access, no telemetry, no account.
- Files outside the vault are read only for the paper view: a note that names a LaTeX paper (`paper: "~/…/main.tex"`) opens that file, its `\input` files, its PDF and the paper repository's `.wt/` records.
- External programs run only in the paper view and only when you use it: `git` (to find the paper repository), `latexmk` (the Compile button) and `synctex` (clicking in the PDF).

### Release

Edit the root `manifest.json` (version) and add the version to `versions.json`, run `./build.sh`, commit, tag the commit with the bare version (no `v`), and attach `obsidian-plugin/main.js`, `manifest.json` and `obsidian-plugin/styles.css` to the GitHub release.

## Obsidian plugin (`obsidian-plugin/`)
- Install or update: `./sync-to-vault.sh` (copies into the vault's `.obsidian/plugins/writing-tracker`), then reload the plugin.
- Open: command `Open panel` (side panel) or the ribbon icon.
- Notes without a `track` property (e.g. wiki pages) track the notes they link to. Lines citing a source that changed after the page (or after the last 확인) are listed under 다시 볼 문장.
- Notes with `track` track named items:

```yaml
track:
  - "Q2"                                   # matched as a whole token
  - "N4 | 실패 사전 자각 | 금지: 자기 확신과 원인 식별"   # aliases and banned names
track_skip: ["부록 초안"]                  # more sections to ignore (검토 메모 / 작업 메모 / 제출본에서 삭제 are skipped by default)
track_numbers: ["참여자", "토큰"]          # keywords whose numbers must agree everywhere
track_require: { N: ["차년도"], Q: ["차년도"] }   # every N*/Q* needs a line that also says 차년도
track_define: ["세계모델", "VLA"]          # first mention must explain the term
track_claims: ["처음으로", "최초"]         # optional; strong words that need a citation on the same line
```

- Opens by itself in the right sidebar when Obsidian starts (setting "Open on start").
- Source menu at the top: 현재 노트, or a note with a `track` property (grouped by project; archived projects last).
- More note keys: `track_claim_prefix: ["Q"]` (items treated as claims; the panel lists citations, `@tab:`/`@fig:` and links on their lines), `track_budget: {"1": 2.5, total: 10}` with `track_chars_per_page` (page estimate per numbered `##` section), review findings `%%!A23%%` (panel shows 그대로/고침 since first seen), and the 용어 사전 block with export to a note (command `Export glossary of the current note`).
- Panel sections: 다시 볼 문장, 점검(용어·숫자·필수 칸·정의·근거), 회수 표(item × `##` section: 회수, 미회수, 앞당겨 씀, 안 나옴), lines for a selected item, 기준점 이후 바뀐 줄(save a checkpoint before a review round), links of the current line.
- State (확인, 기준점, 지적) is stored by note path and follows the note when a note or folder is renamed or moved, e.g. a project moved to `04_Archive`.
- Hidden links: `%%@Q2%%` on a line that refers to Q2 without naming it; `%%#Q2%%` marks Q2's definition line. Obsidian comments do not show in reading view, PDF, or copied text.

## Relations, roles, and the CLI (`wt.js`)
- The analysis lives in `obsidian-plugin/core.js`, shared by the panel and the CLI. `obsidian-plugin/main.js` is built from `core.js` + `plugin.part.js` by `./build.sh` (run by `./sync-to-vault.sh`); edit those two, not `main.js`.
- Definitions, in order: `%%#ID%%`, a heading that starts with the name, a table row whose first cell starts with it, a gloss (`X(…: …)`, `"X"는 …`, `X란 …`), then the first ordinary line. Ranges count every member (`Q1~Q3`, `A01~A05`, `문제 2·3`); `문제 1` does not match `문제 10`.
- Typed relations between lines: 씀 (uses an item → its definition line), 대응 (table column 문제/질문, or a trailing parenthesis like `(N4, 문제 2·Q2)`), 반증 (a 반증/기각 column), 뒷받침 (bullets of a `###` block → its bold `따라서 …` line), 인용 (`[n]` → the reference entry; missing entries are a check), 참조 (`(2장)` → `## 2.`).
- Roles: 정의, 질문, 반증, 필요 결론, 근거, 가설, 계획, 지표, 새로움, 제목, 서술 (from table columns, bold conclusions and wording).
- Panel: see Sentence links below. With the cursor outside a sentence (properties, heading, blank line) the panel is empty.
- CLI, for agents and scripts (1-based lines; `--json` for machine output; needs `npm i` once for js-yaml):
  - `node wt.js context <note.md> --line N` — what the line leans on and what leans on it.
  - `node wt.js impact <note.md> [--since REF]` — lines changed since a git ref (default HEAD), each with its dependents; removed definitions and conclusions.
  - `node wt.js check <note.md>` — items, definition lines, statuses, checks.
  - `node wt.js paras <note.md>` — paragraphs with their P numbers and records; `intent <note.md> --set f.json` writes the records. `sents <note.md>` lists sentences (S numbers); `links <note.md> [--set f.json]` shows or writes sentence links.

## Sentence links (every note)
- In the editor, the sentence under the cursor gets a light tint, and each sentence connected to it gets a red underline with a small label in front: what that sentence is to the current one. Toggle: setting 문장 연결 표시 or command `Toggle sentence links in the editor`. Works in any note, no property needed.
- Relations (`a` is the … of `b`; seen from `b`, `a` shows the second name). Stored keys: 풀어씀/요지, 이유/결론, 근거/주장, 예시/설명, 대조/대조, 이어서/앞 내용, 회수/예고, 정리/바탕.
- How they are found (core.js `sentences`, `sentenceRelations`):
  - connectives at the start of a sentence (그러나 → 대조, 따라서 → 정리, 예를 들어 → 예시, 즉·특히·이는 → 풀어씀, 왜냐하면·…때문 → 이유, 또한·아울러 → 이어서), linked to the sentence before;
  - structure: the second sentence of a paragraph spells out the first; a nested item spells out its parent; table rows spell out the caption; `그림 n`/`표 n` makes the figure or table the 근거 of the sentence; a citation `[n]` is the 근거 of the sentence before it;
  - (removed 2026-11-27) meaning: a later item of a group spells out the group's lead item when similar (≥ the note's 95th percentile); a sentence in another section that says the same as an earlier one (≥ 99th percentile), or one with 앞서/상기 (≥ 95th), is its 회수.
- At the end of the current sentence a small box sums up its links by direction and name (`↑ 예고 ↓ 회수 4 · 풀어씀`).
- Reading view (2026-12-01): the same marks as the editor — the current sentence tinted, linked sentences underlined with their relation names, the link summary at its end. A click on a sentence makes it current (the panel follows); a click in the panel moves the reading view there. Blocks carry their source lines, and sentences are found by their letters and digits, so rendered citations and marks do not matter.
- Panel: 현재 문장 lists the connected sentences (↑ before, ↓ after) with the same labels, plus definitions, citations and chapter references from the line analysis; 문서 지도 draws one row per paragraph (named by its recorded intent, else its first words) under foldable `##` sections (the current one opens by itself), with a dot for the paragraph's role and a red dot for a claim without what its kind needs, and faint arcs between linked paragraphs (red: the current paragraph's; hover a row for its arcs; an arc to a folded section ends at its heading). The reference list, skipped sections and 빈칸 (slots still to be written or measured; the panel's separate 주장 점검 view was removed 2026-12-01) sit folded under the map (click to open, click a line to jump); the panel shows text without Markdown marks (`**`, `==`, backticks).
- Skipped sections (headings with 검토 메모, 작업 메모 or 제출본에서 삭제, at any level, plus `track_skip`) are not tracked at all: no sentences, paragraphs, links, intents, claims or citations, and `gaps` and the session hook ignore them. Links recorded earlier on a sentence still standing there are not counted as lost.

### Recorded sentence links (문장 연결 기록)
- The agent that writes or edits a document records its sentence links in the same turn, in the note's `.wt` record (`links`). A note with recorded links shows those in the editor, 현재 문장 and 문서 지도 (marked 기록, with each link's reason); notes without them show the guesses above (marked 추정).
- Write: `node wt.js sents <note.md>` lists sentences with S numbers; `node wt.js links <note.md> --set f.json` takes `[{"from": 16, "to": 8, "type": "회수", "why": "…"}]` (sentence `from` is the <type> of sentence `to`, types as above). Links leaving the listed `from` sentences are replaced, the rest kept; `--replace` replaces all. `node wt.js links <note.md>` prints them.
- Anchored by sentence text (hash, then similarity ≥ 0.6): an edited sentence keeps its links, marked 쓴 뒤 문장이 바뀜; a deleted one drops them (counted as 사라진 연결). A sentence reworded beyond that is still found when it stays in place: anchors that resolve are fixed points, and an unresolved one is matched, in reading order, to the most similar sentence of the same kind between them, near where the shift of its neighbours puts it (marked changed, to be read again).
- Citation checks (`wt.js cite <note> --set <file.json>`): per cited sentence and reference number, what a check of the source found (`SUPPORTED`, `PARTIAL`, `NOT SUPPORTED`, `UNVERIFIED`, `판단`), with a one-line note, the level read and the date; items name the sentence by `s`, by `text` (+ `line`), or by `line` with `cite`. They follow the sentence like links do, stay on a sentence that still cites the reference, and read as 다시 확인 once the sentence changes. The panel shows them under 현재 문장 (weak or changed ones in orange) and as `인용 N` on map rows; `wt.js cite <note>` lists them and `gaps` reports the ones to look at again.
- 기록 끊김: when a note's record no longer holds after a rewrite by hand, a strip at the top of the panel counts 사라진 연결, 다시 읽을 연결 and 의도 없는 문단, with a button that copies a request for the writing agent. `context --line N` prints the links of the sentences on line N; `impact` lists links on changed sentences and lost links.
- Either side of a link may be a paragraph of another note: `{"from": {"note": "<vault path>", "line": N}, "to": 16, "type": "근거"}`. The panel lists these under 다른 노트, and the other note's paragraph shows them too (read from all `.wt` records, refreshed every 10 s); `links` prints both directions and `impact` lists other notes that lean on a changed paragraph.
- Writing with the records (agents): before writing, `node wt.js brief <note.md> [--line N]` shows the paragraphs around the place with their intents, promises not paid off, what is already defined, and what leans on the paragraph here and in other notes. After writing, `node wt.js gaps <note.md> [--since REF | --all]` lists, for lines changed since HEAD, lines without a source (logs, wiki; a `[[link]]` counts), sentences without links, paragraphs without an intent and unpaid promises, ending with one line for the report. Both only read; nothing blocks the writing.
- Session hook (`hooks/session-gaps.js`; registered in `~/.claude/settings.json` under SessionStart and Stop (off 2026-11-27, back on 2026-12-01)): records when a session in the vault starts; when the agent stops, runs `gaps --json` on notes changed since then that the session's tool calls named, and if records are missing asks the agent once (Stop `decision: block`) to add them. Silent on `stop_hook_active`, on gaps already reported, and outside the vault. State: `~/.cache/writing-tracker/sessions/`.
- `gaps` also lists lines whose source paragraph in another note changed after they were written (원천 문단이 바뀐 줄) — the wiki lint uses this with `--all`.
- Anchors ignore spacing and table rules (`|`, `:`, `-`), so a table re-padded by a formatter keeps its records.
- Note kinds (`node wt.js kind <note.md>`, core.js `noteKind`): 문장 기록 (manuscript, proposal, report, plan, design, `track`), 문단 기록 (default), 출처 기록 (logs, journals, `Wiki/`), 기록 안 함 (MOC, wiki index). The kind says what the writing agent records; the panel names it.
- Pilot (008 chapter 2, 94 sentences): 90 recorded links; the guesses found 35 of the same pairs, and 6 of the 29 회수.

## LaTeX papers
- Papers are written as `.tex` (by agents in Herdr) and read where they are: nothing is copied or linked into the vault. Declare a paper in its project MOC: `paper: "~/path/main.tex"`.
- CLI: `sents`, `links`, `paras`, `intent`, `brief`, `gaps`, `kind` take a `.tex` file (core.js `texParse`: preamble, comments, math and command-only lines skipped; an `\item` is a paragraph; a figure/table is a paragraph whose sentence is its `\caption`, with its `\label`; sentences may span lines). Relation names are English (`elaborates`, `reason`, `evidence`, `example`, `contrast`, `continues`, `pays off`, `sums up`; seen from the other side `main point`, `conclusion`, `claim`, `explained`, `preceding`, `setup`, `basis`); `links --set` accepts English or Korean. Records go to the paper repo: `<git top>/.wt/<path>.json`, committed with the sources.
- Obsidian: a paper opens as its PDF — from the 추적 panel's menu (group 논문) or the command `Open paper (PDF with sentence links)`. While the PDF (or the source view) is active, the 추적 panel follows it: the sentence clicked last, its paragraph's intent, and its links with reasons (other notes included); clicking a link moves the PDF there. `원문(.tex)` opens a read-only view of the source (file menu: main and its `\input`s), with the same marks as the editor; clicking a sentence shows its links (other notes included). `컴파일` runs `latexmk -pdf -synctex=1` in the paper folder; `PDF` opens the compiled PDF drawn with Obsidian's pdf.js (`loadPdfJs`), read from the paper folder. The PDF's text is matched to the `.tex` sentences by their letters (no synctex needed): the current sentence is shaded on the pages and its linked sentences are underlined with the relation tag; clicking text in the PDF selects that sentence in the paper view (opening the right `\input` file). Pinch (ctrl+wheel) or −/+ zooms; `폭 맞춤` fits the width.
- Links across files of the same paper: a side may be `{"file": "sec/1_intro.tex", "s": 13}` (path from the file's folder or the repo top; stored from the repo top). Both files show the link (`links` prints links to and from other files); the PDF marks linked sentences in any file, and the panel names the file and section.
- PDF clicks resolve in three steps: the sentence by its letters (table rows, read row by row from `tabular`, by letters and digits after their caption); else SyncTeX (`synctex edit`, when the PDF was built with `-synctex=1`); else the caption of the figure or table around the click. A `\caption` outside a figure environment (the environment in the file that `\input`s it) counts as a caption. The PDF view reloads when the PDF changes (after a compile), keeping zoom and place.
- Only what changed: a record keeps the commit it was last written at (`commit`); `gaps --since rec` lists only the lines changed since then (also edits made by hand), so only those sentences' links are rewritten. Unchanged sentences keep their records through their text anchors; nothing is recomputed for them.
- The session hook also checks `.tex` files under declared paper folders that the session touched, against the repo's commit at session start.

## Paragraphs and intent records
- A paragraph is a prose block, one list item, a whole table with its caption, or a figure with its caption. Headings, box lines (`□ ○ ■`) and a short list item that has deeper items under it are not paragraphs; they name the place of the paragraphs under them. Same rules in `relate.py` (captions and image rows are not indexed).
- An intent record says, per paragraph: 역할 (배경 문제 주장 근거 정의 방법 계획 전환 정리), 의도 (one line: why the paragraph is there), 바탕 (paragraphs in this or another note it is written from, with a reason), 예고 (what it promises and the paragraph that pays it off, or none yet).
- Stored outside the note in `<vault>/.wt/<note path>.json`, anchored by the paragraph's text (hash, then similarity ≥ 0.55 when the text was edited, shown as 문단이 바뀜). Records follow a renamed or moved note. The vault backup commits them with the notes.
- Who writes them: an agent session proposes (`wt.js paras` to read, then `wt.js intent --set` with a JSON list like `[{"para": 2, "role": "계획", "intent": "…", "basis": [{"para": 4, "why": "…"}, {"note": "<vault path>", "line": 37, "why": "…"}], "promises": [{"what": "…", "payoff": {"para": 33}}]}]`). No API call from the plugin: the note text stays in the session. The panel shows only the paragraph's 의도 line. There is no confirm step: writing again replaces a paragraph's record.
- `context` prints the paragraph's record; `check` adds counts, unpaid promises, changed paragraphs, lost records; `impact` lists records on changed paragraphs, lost records and unpaid promises.

## 빈칸 (slots): what is not written or measured yet (2026-11-27)
- A slot is a planned sentence or result: `wt.js slot <file> --set f.json` with `[{"id", "desc", "state", "source", "line"}]` (state 있음 · 실행 중 · 미착수 · 결정 대기; line: where it will go, e.g. the `\todo`). Links can point at it before it exists: a side `{"slot": "m1"}` (this file) or `{"file": "03_method.tex", "slot": "m1"}`.
- When the sentence is written, `wt.js fill <file> --slot m1 --s S` makes the slot's links that sentence's links.
- `wt.js holes <file | main.tex>` (빈칸 지도): open slots with their state and the sentences waiting for them, 문제 paragraphs nothing answers yet, and `\todo`/TODO places with the slots placed there. `brief --line N` lists the slots to write at that place; the proof chain shows slots as `[빈칸 state]` leaves; the claim review adds 근거 예정 (evidence only planned) and a 빈칸 list.

## Names shown (2026-11-27)
- Stored keys stay as before; what is shown reads as writing terms: 부연/요지, 근거/주장, 이유/결론, 예시/일반 진술, 대조, 다음/앞, 응답/제기, 요약/세부 (Korean), and for papers elaborates, evidence, reason, example, contrast, next, answers, summarizes with main point, claim, conclusion, general claim, previous, raises, detail on the other side. `links --set` accepts the stored keys, the shown names (Korean or English) and the earlier English names (continues, pays off, sums up).

## Proof: claims and what supports them (2026-11-27)
- A sentence is supported by the sentences that are its 근거 (evidence), 회수 (pays off), 풀어씀 (elaborates), 이유 (reason) or 예시 (example); a sentence that sums up (정리) others is supported by what it sums up. Following that down gives the **증명 사슬** (proof chain): in a paper, from the abstract through the intro and method to experiment results and table rows.
- The panel (notes and papers alike) shows, in this order: 현재 문장, 문단의 의도, 증명 사슬 (one step at a time: the verdict, then only the sentences that directly support this one, grouped by relation and named by the link's recorded reason — full sentence on hover, ● when the branch reaches 근거·예시 or a cited sentence, L number and how many lie below; a click steps down and moves the editor there, and a trail at the top leads back), 이어진 문장, and **받침 부족한 주장** — claims judged by kind (2026-12-01): 사실 needs 근거·예시 or a citation, 판단 a reason or what it sums up (정리), 가설 its rejection condition (a linked sentence or one citing `@hyp:id` that says 기각·반증·판정), 질문 a sentence that answers it, 목표 the problem it answers, 전제·정의 nothing. The kind comes from the intent record's `claim` (`wt.js intent --set` with `"claim": "판단"`), else the box (`[!hypothesis]` 가설, `[!rq]` 질문, `[!definition]` 전제, `[!box]` 판단), else the role (정리 판단, 주장 사실). A box is one claim. In the panel, 받침 부족한 주장 shows as a red dot in 문서 지도 and in the list under 현재 문장; `wt.js claims` prints every claim with its kind and state, and `gaps` lists the 부족 ones. The PDF marks the chain's deeper sentences with `↳ evidence` etc.
- CLI: `wt.js proof <file> --s S | --line N` prints the chain; `gaps` reports 근거 없는 주장 (report only).

## Checking the records, coverage and argument diff (2026-12-03)
- 기록 점검 (`wt.js lint <file | folder> [--rule 순환,방향]`, core.js `lintRecord`): records are written by agents and everything else trusts them, so this lists what cannot be right as written — 순환 (sentences that support each other in a loop), 방향 (an answer more than three sentences before what it answers; a 다음 before the sentence it follows), 중복 (two links on one pair of sentences), 이유 없음 (a link without `why`), 근거 의심 (a 근거 whose sentence has no citation, number, table, figure or link of its own, and no evidence under it: maybe 부연 or 이유; a sentence that is itself supported, or names its source in a parenthesis such as `(… 카드 24행)`, `(arXiv:…)` or `` `초록` ``, is not flagged). A folder runs every record under it and prints one row per note. Report only. The panel lists the same under 문서 지도 as the folded group 기록 점검.
- Claims count as backed (2026-12-03) when they cite inline (`arXiv:2410.07824`, `doi:10.…`, a URL) as well as `[n]`, or when a paragraph of another note is recorded as their 근거·예시 (shown as 다른 노트 근거).
- 주장 커버리지 (`wt.js cover <note.md | main.tex>`, core.js `coverage`): per `##` section (a paper: per file's section), claims by state (갖춤 예정 부족 전제) and how many reach 근거·예시 down the proof chain; then the opening claims (초록·서론·개요·필요성·배경, else the first section with claims), each marked ● reaches evidence, ○ backed otherwise (citation, reason), ✗ 부족. The map's section rows show `근거 r/n`.
- 논증 diff (`wt.js argdiff <file> [--since REF]`): the note and its record at REF (git) against now — claims added, removed, and those whose kind or state changed (받침을 잃은 주장 first), promises that had an answer and lost it, links whose relation changed, links cut while both sentences stay, and how many links went with deleted sentences. Sentences are matched by their text anchors. CLI only.

## Before PDF export (2026-12-03)

- Obsidian's own **Export to PDF** (the note's ⋯ menu, the command, a hotkey) now opens a check window first: one list of what to fix, in three groups. Click a row to go to its line; the window's `PDF로 내보내기` button goes on to Obsidian's export. Turn this off under Settings → Writing Tracker → `PDF 내보내기 전에 점검`. The command `Check before PDF export` and `wt.js export <note.md>` give the same list.
  - 깨짐 (prints wrong): `@tab:`/`@fig:`/`@hyp:` references without a matching `{#…}` name, citation numbers with no reference entry (or no reference section), `- [n]` reference lines that become checkboxes, hand-numbered captions (`표 1.` prints twice with the theme's numbers), a table caption with no table under it.
  - 미완성 (unfinished): figure placeholders (`> [!figure]`), TODO / 작성 예정 / `\todo`, open slots (빈칸) of the note's record.
  - 확인 (check for a shared copy): wiki links (they do not open in a PDF), bare URLs in the references, references never cited, no `---` above the references, uncaptioned body tables (printed without a number), and, for a recorded note, claims without what their kind needs.
- The checks read only the note's text and its record; nothing is changed.
- Pages per section: the same window lists each `##` section's length in pages, measured by laying the note out off screen at the PDF export's text width (page size, margins and downscale from the export settings; the theme's print font size). Page breaks are not simulated, so the PDF runs a little longer (a 21-page proposal measured 20.3). With `track_budget: {"1": 2.5, total: 10}` (keys are section numbers) the sections over budget are listed under 확인. `wt.js export` uses the character estimate (`track_chars_per_page`) instead, since the CLI cannot lay the note out.
- Review copy: the check window's switch `검토용 표시 포함` (off by default; for notes with a record) exports "<name> (검토본).pdf" with margin notes: beside each claim, its number (C1, C2 … in reading order), its state (갖춤 / 예정 / 부족) and where its support is (the sections of its evidence, or 인용); beside each evidence sentence, the claims it holds up (↑ 받침 C2, C7); beside each open slot's line, what goes there. The text column gives up a fixed 12.5rem on the right for them (notes 11.5rem wide, the same inside lists); inside boxes and tables a note stays in the text as a small line. Beside each `##` / `###` heading with two or more paragraphs, in the same right margin as the notes, the copy also gets that section's part of the document map: a row per paragraph (a dot for its role, red when a claim in it is short of support; its intent or first words), arcs on the left between linked paragraphs of the section, and on the right the other sections each paragraph links to (↔ 1.2). The maps are inline SVG, so the theme and SRP Citations do not count them as figures and the copy keeps the note's figure numbers. Made from a temporary copy (with the cssclass `wt-review`) removed once the export is done or cancelled; the note itself never changes. Leave it off for a submitted copy.
- From the PDF back to the note: command `Open exported PDF of this note (click text to go to its sentence)` opens the PDF beside the note (chosen once per note, then remembered); a click on its text goes to that sentence of the note and marks it in the PDF. Sentences are matched by their letters (Latin and Hangul), as in the paper view; formulas and very short lines are not matched (98% of the sentences of a 21-page proposal were).

## Review comments from a PDF (2026-12-03)

- Command `Import review comments from this note's PDF`: reads the sticky notes, highlights, underlines, strike-outs and text boxes a reviewer left in the note's exported PDF (the one `Open exported PDF of this note` remembers), puts each on the sentence it marks (the sentence holding most of the marked text; for a note pinned beside the text, the nearest sentence within 60px), and keeps them in the note's record (`reviews`). The note's text is not touched. Importing the same PDF again adds only new comments.
- Each comment shows 그대로 while its sentence is unchanged and 고침 once the sentence is rewritten; the panel lists the comments on the current sentence, and `Show review comments of this note` lists them all (a row goes to its sentence). `wt.js reviews <note.md>` gives the same list to agents.

## No embeddings (2026-11-27)
- Relations are written by the agent that writes the text; nothing is embedded. What matters is how sentences connect inside a document — a claim, and where in the same document it is supported, spelled out or proven — not which documents resemble each other. The local embedding server (`relate.py`, related paragraphs and meaning-based guesses) was removed; notes without records show only the connective and structure guesses. Sources in other notes are found by reading and searching (grep), not by similarity.

