# dsh-zotero-reader — Zotero reader for DSH

**中文** | [English](README.en.md) | [GitHub](https://github.com/minhaoli/dsh-zotero-reader) | [npm](https://www.npmjs.com/package/dsh-zotero-reader)

图文插件介绍（独立成篇，含截图）：[插件介绍与图文使用指南](docs/INTRO.zh.md) · [Illustrated introduction](docs/INTRO.md)

Read the PDFs in your Zotero library right inside DSH — view the original in the right sidebar, get answers with clickable page numbers, translate or explain selected text, and write highlights and annotations back to Zotero. Most people need zero configuration: Zotero desktop installed with the library in the default location and a working model in DSH is all it takes.

![PDF reader: the title bar and one row of toolbar buttons (back to previous position, page navigation, zoom, reload, note, color palette, MinerU, outline, annotations, find, theme) above the paper's body text](https://raw.githubusercontent.com/minhaoli/dsh-zotero-reader/main/docs/images/reader.png)

## Why

Research in DSH means papers live in Zotero but reading happens elsewhere. Citing a passage means noting the page by hand; finding out what a paper argues means flipping through it; highlights made in Zotero are invisible everywhere else.

This plugin lets the assistant read PDFs straight out of your Zotero library, keeping content aligned to pages:

- Ask it to search your Zotero library; every result carries an `itemKey`, and `zotero://<key>` in an answer opens the paper
- The right sidebar renders the PDF, so answers cite "page N" exactly — click the page to jump there and highlight it
- The outline is extracted from the PDF text layer by font size, so the real section structure shows up
- Select text to translate, explain, or write it back to Zotero as a highlight

## Features

| Feature | Notes |
|---|---|
| Library tools (32) | Unified `zotero_*` tools for local search/fulltext, read-only session search, semantic search, annotations/cloud metadata, export/citation and scholarly lookup; see “Library tools” |
| Sidebar reader | pdf.js rendering with zoom, page jump, continuous scroll |
| Library browsing | Grouped along your Zotero collection tree; searchable, sortable and refreshable; plus the "Opened PDFs" and "Read here" views |
| Page-accurate Q&A | Passages come from the text layer, so page numbers are real; page references in answers are clickable |
| Outline | Headings detected by font size (more reliable than line length or word lists); click to jump |
| Selection actions | Translate / explain / ask / highlight / underline / note |
| Annotations | Shows existing Zotero annotations; highlights write back to Zotero |
| Multiple PDFs | One sidebar tab per paper, each keeping its own page and zoom |
| MinerU (optional) | Re-parse scanned or formula-garbled PDFs; off by default |
| Semantic search and index | Optional; migrate legacy Zoteus vectors, confirm the first build in Settings, and inspect background updates and own-index status |

## Interface guide

The "Zotero" tab in the right sidebar has three tabs at the top: **Library / Opened PDFs / Read here**. (The Chinese UI labels them 全部文献库 / Zotero PDF / 本次已读.) This guide covers the controls in three parts: the library, the PDF reader toolbar, and Read here.

> The screenshots below were taken before the rename; the third tab was then labelled 本次搜索 and is now 本次已读. This text describes the current behaviour.

### The library (Library tab)

Use it to see which Zotero papers have a readable PDF, find them by collection, search, sort, or reload after changing your library. **Library** is the view you land on when you open the tab.

![Library: the three tabs 全部文献库, Zotero PDF and 本次搜索 across the top; to the right of the search box are two icons, sort ⇅ and reload ⟳; below, "596 papers with PDF" and the Zotero collections with their paper counts](https://raw.githubusercontent.com/minhaoli/dsh-zotero-reader/main/docs/images/library.png)

**The three tabs**

- **Library** (全部文献库): browses every paper in the library that has a PDF, grouped along your Zotero collection tree. Search, sorting, and reload live here (and the rest of this section is about this tab).
- **Opened PDFs** (labelled Zotero PDF in Chinese): collects the PDFs opened in this conversation. Click a title chip to switch to that paper, or its ✕ to close it. When nothing has been opened yet it says "No PDF opened yet. Pick one in the Zotero tab and it shows up here."
- **Read here** (本次已读): shows only the papers actually read in this conversation — see "Read here" below.

**Search box: filter papers by keyword**

- It searches **titles, authors, journals** (the publication venue) and also **collection names**.
- It filters as you type: the list is refreshed about 260 ms after you stop typing (debounce), with no Enter needed. With several keywords, only papers matching all of them are shown.
- No match shows "No matching papers"; clearing the box brings back the full list. Only the Library tab has a search box.

**Sort icon `⇅`: change the order of the list**

- It sits just right of the search box and left of the reload button `⟳`. Clicking it opens a drop-down menu that sorts by **Title / Author / Year / Journal / Date added**.
- Nothing is sorted by default: the list keeps Zotero's original order (most recently modified papers first in Zotero).
- Clicking the currently selected field flips between ascending `↑` and descending `↓` (for example, Year ascending `↑` goes oldest to newest, and clicking it again becomes newest to oldest `↓`); the active row shows the arrow at its end. Clicking another field sorts by that field instead, carrying over the current direction (the first choice starts ascending).
- Once a field is selected, "Clear sorting" appears at the bottom of the menu; click it to return to the default order.
- Sorting only changes the display order and never changes anything in Zotero. The choice is saved on this machine and reused next time.
- **Date added** is when the paper entered your Zotero library (the item's Date Added field), not its publication year. Sort descending to see recently added papers first; entries without this value sink to the bottom.

**Reload button `⟳`: re-read the Zotero library**

- After you add a paper in Zotero or edit its title, authors, journal or other metadata, click `⟳` to make the sidebar read the library again; the list and collection groups update (the current search query still applies).
- This is not the same as the `⟳` in the reader toolbar: this one re-reads the Zotero library, whereas the reader's reload only reloads the current PDF.

**Collections and paper entries**

- The list follows the collection tree you built in Zotero; subcollections are indented by level, and papers in no collection go under "Uncategorized" (未分类).
- The header "N papers with PDF" (Chinese UI: 共 N 篇有 PDF): the list only includes papers that **have a PDF attachment**, and N is the total number of papers in the library that have one. Papers without a PDF never appear here.
- Each collection header has `▸` (collapsed) or `▾` (expanded) on its left; click the header to collapse or expand it. The collapsed/expanded state is remembered the next time you open the tab.
- The number on the right of a collection header is the number of **papers with a PDF** in that collection and its subcollections, counting each paper once.
- Click any paper entry to open its PDF in the reader. Its second line shows authors, year, and journal. A paper that belongs to several collections appears under each of them.

### PDF reader toolbar

Once you open a paper, the right side shows the PDF reader: a title bar and toolbar above, the PDF body below. The tools run from left to right; at the width of the screenshot they fit on one row, and in a narrower pane they wrap while keeping the same relative order.

![PDF reader: the title bar and one row of tool buttons above the paper's body page](https://raw.githubusercontent.com/minhaoli/dsh-zotero-reader/main/docs/images/reader.png)

![Reader toolbar, unannotated, left to right: back to previous position, previous page, page-number box, total pages, next page, zoom in, zoom out, fit width, reload PDF, note tool, a row of color swatches, MinerU, outline, annotations, find in document and theme](https://raw.githubusercontent.com/minhaoli/dsh-zotero-reader/main/docs/images/reader-toolbar.png)

The annotated copy numbers every button from 1 to 16, left to right. (The numbers cover only the toolbar; the back `←` at the far left of the title bar is described after the table.)

![Annotated reader toolbar: one row of buttons numbered 1 to 16 from left to right, with 15 for find in document and 16 for theme](https://raw.githubusercontent.com/minhaoli/dsh-zotero-reader/main/docs/images/reader-toolbar-annotated.png)

| No. | Name | What it does |
|---|---|---|
| 1 | Back to previous position (`↩`) | Steps back one place along the **jump history**, returning to where you were reading before the last jump. It does not mean previous page: ordinary scrolling is not recorded, while real page jumps (typing a page number, Previous/Next, an outline entry, an annotation entry, a page link in the conversation) are. The button is greyed when there is nothing to go back to; when there is, its hover tooltip tells you how many steps remain ("Back to previous position (N step(s) available)"). |
| 2 | Previous page (`‹`) | Moves to the page before the current one; unavailable on the first page. |
| 3 | Page-number box | Shows the current page. Type a page number and press Enter (or click elsewhere) to jump there; press Esc to cancel editing. |
| 4 | Total pages (`/ N`) | Read-only display of the PDF's page count, e.g. `/ 25` means 25 pages in all. |
| 5 | Next page (`›`) | Moves to the page after the current one; unavailable on the last page. |
| 6 | Zoom in (`+`) | Enlarges the page one step. You can also hold Ctrl and use the mouse wheel, or pinch with two fingers on a touchpad. |
| 7 | Zoom out (`−`) | Shrinks the page one step; Ctrl+wheel and two-finger pinch work too. |
| 8 | Fit width (`⤢`) | Sets the zoom automatically from the pane width so the page fits the pane without horizontal scrolling. Zooming manually leaves fit-width mode. |
| 9 | Reload current PDF (`⟳`) | Fetches and renders the current PDF again. It first records the current page and position, so you stay where you were. Use it when the PDF displays incorrectly or you want to rebuild the view; it does not re-read the Zotero library (that is the library's `⟳`). |
| 10 | Note tool (`🗨`) | Lights up to enter note mode: click anywhere on a PDF page to drop a note at that spot (the same kind of position mark Zotero uses for its 22 pt notes). Placing a note leaves the mode automatically, and clicking the button again cancels it. It only places new notes; to see existing annotations use 14. |
| 11 | Annotation color (8 swatches) | The always-visible palette. From left to right: yellow (selected by default, shown with a ring), red, green, blue, purple, magenta, orange, gray. Pick a color first, then choose Highlight or Underline from the selection toolbar or drop a note on the page, and the new annotation uses that color. |
| 12 | MinerU | Has MinerU re-parse the current PDF — useful for scanned pages with no text layer, or when the text layer breaks formulas apart. While idle the button reads "MinerU"; while parsing it shows a spinner and "MinerU 解析中…" (Parsing with MinerU…). When it finishes, look at the source label at the right of the title bar: it becomes "Local MinerU" or "Cloud MinerU", and page numbers are estimates marked `≈`. MinerU must first be enabled in settings (local service or cloud API); it is off by default, and ordinary PDFs read fine with the built-in local text layer. |
| 13 | Outline (`☰`) | Opens or closes the outline panel. Its entries are the PDF's outline: bookmarks, or sections detected from font size in the text layer. Each entry carries a page number; click it to jump to that section. The panel stays put while the document scrolls, and closes only via its own ×. The button is not shown when the PDF has no outline entries. |
| 14 | Annotations (`✎ N`) | The annotation entry for the current paper: click to open or close the annotations panel. N next to the icon is the number of annotations this paper has in Zotero (with none it shows only `✎`, no number). The panel lists existing annotations with page, text excerpt and comment; click an entry to jump to its page. This is the only annotations-panel entry on the toolbar. |
| 15 | Find in document (`🔍`) | Opens or closes the find bar for the current PDF; `Ctrl+F` (`Cmd+F` on Mac) does the same. Type a keyword to search and highlight matches across the pages: `Enter` or `∨` goes to the next match, `Shift+Enter` or `∧` to the previous one, and `F3` / `Shift+F3` also move between matches; `Esc` or `×` closes the bar. The checkboxes are "Highlight all" (on by default), "Match case", and "Whole word". The counter reads "n of m"; no hits explicitly shows "0/0 · No matches", and long documents show scan progress. The button is disabled until the PDF has finished loading. |
| 16 | Theme | The button shows the icon and name of the current PDF reading tone. Each click cycles **Match app `◐` → Light `☀` → Dark `☾` → Warm `☕` → System `🖥`**; the default matches the app's light/dark mode. It only tints PDF pages and previews; the toolbar always follows the host's current theme. The choice is saved on this machine and persists next time. |

**Back `←` on the title bar (not in the numbered picture)**

At the far left of the title bar above the toolbar is `←`, which returns to the previous browsing view (tooltip "Browse library"). It is neither previous page nor the jump-history back of item 1. The paper title sits in the middle of the title bar, and towards the right is the current text source: "Local text layer", "Local MinerU", or "Cloud MinerU", with `· ≈` appended when page numbers are estimates.

**The selection toolbar that appears after you select text**

10 is the note tool on the permanent toolbar. Actions on selected text do not take toolbar space: when you drag-select text in the body, a small toolbar floats next to the selection. From left to right:

![Selection toolbar: after you drag-select text in the reader, a dark toolbar floats beside the selection; from left to right it shows Translate, Explain and Ask, then a divider, Highlight (with a yellow swatch), Underline (with a yellow underline mark) and Note](https://raw.githubusercontent.com/minhaoli/dsh-zotero-reader/main/docs/images/selection-toolbar.png)

| Button | What it does |
|---|---|
| Translate | Translates the selected passage and shows the result in a floating card; uses the current conversation's model by default. |
| Explain | Asks the model to explain the selected concept or passage, also in a floating card; follows the current conversation model by default. |
| Ask | Places the selected passage, together with the paper title and page number, into the current conversation's composer with the cursor at the end, ready for your follow-up question. If the composer is unavailable it copies the prompt to the clipboard and says so. |
| Highlight | Writes the selection back to Zotero as a highlight, in the color currently selected at 11. |
| Underline | Writes the selection back to Zotero as an underline, in the color currently selected at 11. |
| Note | Drops a note at the selection, with the selected text written back to Zotero as the note's comment. |

Translate and Explain are the only two model actions here; they work on the selected passage. Writing annotations back (highlight, underline, note) needs Zotero 10+ with the local API enabled, and the first write must be allowed in Zotero's dialog; when the local write channel is unavailable and a cloud key is configured, writes fall back to the cloud. If writing is not possible, the three annotation buttons in the selection toolbar do not write anything; a pop-up explains why.

**Hover preview: figures, equations and tables without leaving the page**

- Rest the pointer for about half a second on an in-PDF link that points to a **figure, equation or table** (for example a "Fig 2." cross-reference) and a preview window floats beside it, drawing that region of the target page enlarged — no jump there and back required.
- The window shows the target page as a continuous region scaled to the window width; you can scroll inside the window to look around the target. It is only a preview and never changes your current page or scroll position.
- The preview follows the active theme (in dark mode the same inversion and colour-fringe cleanup is applied); move the pointer off the link and it disappears.
- In-PDF links to other named destinations such as references do not use a bitmap: they show a text excerpt from the target plus "page N · destination name"; links to external addresses show the address. The plugin removes the browser's built-in link tooltip so two bubbles never stack on top of each other.

![Hover preview: with the pointer resting on an in-PDF link that points to a figure, a rounded preview window floats beside the page and shows the paper's figure with its four labelled boxes; the window overlays the body text and scrolls on its own](https://raw.githubusercontent.com/minhaoli/dsh-zotero-reader/main/docs/images/link-hover-preview.png)

### Read here (`本次已读`)

Read here answers: **which papers have I actually read in this conversation?** It lists only papers that were genuinely read in the current conversation: a PDF opened in the right sidebar, or a paper whose full text was read by `zotero_get_fulltext`, `zotero_ask_paper`, `zotero_pdf_images`, or `zotero_fulltext get`. Hits from ordinary searches (`zotero_search_items`, `zotero_semantic_search`) never enter this list, so unrelated matches are not mixed in. Records are isolated per conversation and survive restarts; the legacy `searched.json` search-hit file is not migrated into read history.

![Read here: the third tab is active; the toolbar on the right has Remove records and the sort icon; below are papers actually read in this conversation, each with title, authors, year and journal](https://raw.githubusercontent.com/minhaoli/dsh-zotero-reader/main/docs/images/session-search.png)

- **Empty state**: when nothing has been read yet, it explains that opening a PDF in the sidebar or having the assistant read full text / ask / view figures will add papers here. Click an entry to open it for reading.
- **Sorting**: the same `⇅` icon sits at the far right of the toolbar, right after "Remove records". It sorts by Title / Author / Year / Journal / Date added / Read time; clicking the active field switches between ascending `↑` and descending `↓`, and "Clear sorting" appears at the bottom once a field is chosen. **Read time** is the most recent time you actually read the paper: descending puts recently read papers first, and older records without a timestamp sink to the bottom.
- **This session and read papers only**: to search within this list in chat, have the assistant call `zotero_search_read_items` (use `q` to filter only read papers and `limit` to cap results). Ordinary `zotero_search_items` still searches the whole library and no longer adds anything to this list.

**Removing records: clears this list only, never the Zotero library**

1. Click "Remove records" (移除记录) in the toolbar to enter selection mode: every entry gets a checkbox on the left, and the toolbar turns into "Select all", the remove button, and "Cancel".
2. Tick the records you want to remove one by one, or click "Select all". In selection mode clicking a whole row also toggles its checkbox instead of opening the PDF.
3. Click "Remove from read list (N)" (从本次已读移除) to confirm; N is the number of ticked records. While working the button reads "Removing…", and when it finishes the list reloads automatically. Removing everything returns to the empty state; clicking "Cancel" midway leaves selection mode without deleting anything.

> **Removing only clears the record from this Read here list; it does not delete the paper from your Zotero library.** The Zotero item, its PDF attachment, and your highlights and annotations all stay untouched and can still be opened from Library or from Zotero itself. Opening or reading the same paper again later will add it back.
## Install

The plugin is published on npm as `dsh-zotero-reader`. Install it with DSH's own plugin command, replacing `web` with the profile you actually use (the desktop app usually uses `desktop`):

```bash
dsh plugin --profile web add dsh-zotero-reader
```

The equivalent explicit form is `dsh plugin --profile web add dsh-zotero-reader@latest`; to pin a version write `dsh-zotero-reader@0.2.4`. This installs the plugin and its dependency (`pdfjs-dist`) into that profile's `node_modules`. The command forwards its arguments to pnpm, so it does not register the bundle for you — add the package name to the same profile's `package.json`:

```json
{
  "dsh": { "profile": { "bundles": ["...existing...", "dsh-zotero-reader"] } }
}
```

Restart DSH. A "Zotero reader" card appears on the right sidebar's start page.

To upgrade, run the same `dsh plugin ...` command again. Installing from GitHub (`add github:minhaoli/dsh-zotero-reader`) also works and follows `main`, but the npm command is recommended.

> For a version published less than 24 hours ago, pnpm may still resolve to the previous release; to install the newest version right away, name it explicitly as shown above.

### Developing from a local directory

To change the code, link to the source directory instead — reloading the plugin picks up edits:

```json
{ "dependencies": { "dsh-zotero-reader": "link:D:/path/to/dsh-zotero-reader" } }
```

With a link install you must install dependencies yourself once: `npm i`.

## Configuration

**Most people need zero configuration.** You only need to touch the settings page (open "Zotero 伴读" in the left sidebar) in these cases:

- Zotero lives in a non-default location and the library is not found → fill in "Zotero data directory"
- you want translation or explanation pinned to a specific model → set "Model for translation and explanation"
- you need scanned PDFs or garbled formulas → enable MinerU (local service, or cloud API + token)
- you want to read/write annotations while Zotero is not running or the local write channel is unavailable → configure the Zotero cloud API key

The settings page is the full page opened from "Zotero 伴读" in the left sidebar (not the bundle detail page). Saving writes to the current profile's `cordis.patch.yml`, and the host reloads the plugin so the change takes effect.

The “‹ Back to chat” button at the top left returns to the current conversation without switching sessions. The form keeps common fields and status visible while explanations move into `?` help icons (hover or keyboard focus); validation errors remain inline. When the app is in light mode, the settings page and right-sidebar toolbar, lists and panels follow the host's light tokens; dark mode works the same way. Only the PDF reading surface uses its own paper tone. The “Use a specific model” dropdown lists every available model for the chosen provider without filtering by text already entered; the provider list is also unfiltered and custom values can still be typed.

Configuration and the profile's `cordis.patch.yml` store only **environment variable names**; values live in `~/.dsh/.env` (loaded when DSH starts). The three credential sections for MinerU, Zotero cloud and semantic search use a two-column entry: variable name on the left, key value on the right. The right field is a password box that never shows the saved value; saving writes the value to `~/.dsh/.env` and clears the box. An existing variable is never overwritten unless you explicitly confirm replacement. Only the target line changes; comments and other variables are preserved. Restart DSH after saving to make sure every feature reads the new value.

Credential rules:

- Names may contain letters, digits and underscores only. Bootstrap names such as `DSH_*`, `PATH` or proxy settings cannot be written.
- If the process already receives the variable from the system or project environment, `~/.dsh/.env` cannot override it; the settings page asks you to change the source or pick another name.
- The settings page returns only status flags (found / written to file / restart pending), never values. Keys never enter profile YAML, logs or error text.
- Manual editing still works: put `MINERU_API_TOKEN=your-token` in `.env` and point `mineruTokenEnv` at it.

| Key | Default | Required? | Meaning |
|---|---|---|---|
| `zoteroDataDir` | auto-detected | usually not; only if auto-detection fails | Zotero data directory (contains `zotero.sqlite`) |
| `dataDir` | empty (uses `~/.dsh-zotero-reader`) | optional | Plugin storage root for parsed PDF caches, read history, annotation authorization and the default semantic index; usually leave empty, changing it does not migrate existing data |
| `mineruMode` | `none` | optional | Scanned-PDF / garbled-formula enhancement: `none` / `local` / `cloud`, off by default |
| `mineruLocalUrl` | `http://127.0.0.1:8000` | only for `local` | Local MinerU service URL |
| `mineruTokenEnv` | `MINERU_API_TOKEN` | only for `cloud` | **Environment variable name** holding the MinerU token |
| `mineruAutoOnScanned` | `true` | optional | Switch to MinerU automatically for scanned PDFs |
| `cloudApiKeyEnv` | `ZOTERO_API_KEY` | optional (not needed when local works) | Environment variable name holding the Zotero cloud key |
| `cloudUserID` | empty (auto-detected) | optional | Zotero cloud userID; usually leave empty |
| `embeddingApiKeyEnv` | `SILICONFLOW_API_KEY` | optional (needed for semantic search) | Environment variable name holding the embedding key; put the value in `~/.dsh/.env`; defaults to SiliconFlow `BAAI/bge-m3`, can use another OpenAI-compatible service |
| `embeddingModel` | `BAAI/bge-m3` | optional | Embedding model name; changing model or dimension requires rebuilding the index |
| `embeddingBaseUrl` | `https://api.siliconflow.cn/v1` | optional | Base URL of the OpenAI-compatible embeddings API |
| `embeddingBatchSize` | `32` | optional | Texts per embedding request (1–256) |
| `semanticIndexDir` | empty (`dataDir/semantic-index`) | optional | Follows the plugin data folder by default. To store the own index on another drive, enable “Use a separate semantic index location” under “Index database” in “Semantic search and index”, then enter an absolute path. Changing it does not move an existing index |
| `semanticIndexFulltext` | `false` | optional | Also embed chunked PDF full text (larger, slower, more quota) |
| `semanticIndexPath` | empty | advanced compatibility | Path to an existing Zoteus `search-index.sqlite` for read-only reuse. No longer shown in settings; kept only for configuration compatibility. Leave empty for the own index |
| `semanticAutoUpdate` | `false` | optional | Incrementally update an existing own index at `semanticAutoUpdateInterval` (default `1h`) in a dedicated worker thread without blocking the host event loop; unchanged runs inspect only lightweight summaries and fingerprints, never preload all passage text; off by default, may use embedding credits |
| `semanticAutoUpdateInterval` | `1h` | optional (only effective while automatic updates are enabled) | Auto-update check interval: combinations of `s` / `m` / `h` / `d` (for example `30m`, `2h`, `1d`, `1h30m`; minimum `1s`). `inf` runs once after startup and never schedules another check. Editable as “Check interval” in Settings; takes effect after saving and reloading the plugin |
| `toolsAllowPermanentDelete` | `false` | optional (dangerous) | Only controls whether the plugin may use `zotero_delete_items`. Permanent deletion is checked only when the plugin actually calls that tool with `confirm:true`; this version still refuses and suggests the trash. It never clears caches or settings. Emptying the Zotero trash in the Zotero client can still delete items permanently |
| `toolDisclosure` | `eager` | optional | `eager` lists every tool directly; `on-demand` exposes only `zotero_load_tools` first and the model loads tools into the current conversation without affecting other conversations; loaded selections are saved per conversation and restored after the host recreates the agent, the plugin reloads, or DSH restarts; requires a plugin reload |
| `features.translate` / `features.explain` | empty (follow the conversation model) | optional | Fixed `provider` + `model` + optional `reasoningEffort` for selection translation / explanation; takes effect only when both model fields are filled. With a pinned model only the chosen effort is requested; empty means the model default, without the cheap-first fallback chain |


### Writing annotations

Writes go through the [Zotero local API](https://www.zotero.org/support/dev/web_api/v3/local_api), which requires:

1. **Zotero 10 or later** (the local API is read-only in 7/8)
2. Zotero running, with Settings → Advanced → "Allow other applications on this computer to communicate with Zotero" enabled
3. A one-time confirmation dialog on the first write — choose "Allow" or "Always Allow"

Reading existing annotations has none of these requirements: it uses a database snapshot and works while Zotero is running.

## Where data lives

- Settings: written to the current profile's `cordis.patch.yml`; `~/.dsh-zotero-reader/settings.json` is only a legacy read-only fallback (renamed to `.migrated-*` after the first save)
- Cache and annotation authorization: `~/.dsh-zotero-reader/` (`cache/` etc.)
- On-demand tool selections: `tool-disclosure.json` under the plugin data directory, storing only conversation IDs and loaded tool names, never conversation content
- Read history: `read-items.json` / `read-at.json` under the plugin data directory, storing only per-session read item keys and last-read timestamps, never paper text
- The Zotero database is never modified directly; writes go through the local API so Zotero handles indexing and sync itself

## Development

```bash
node --check index.js          # syntax check
node test/host-e2e.mjs         # host-side end-to-end (needs a local Zotero library)
```

`test/host-e2e.mjs` exercises the real code path: it runs `apply()` against a minimal proxy context, captures the handler passed to `webServer.register`, and drives it with fake req/res objects.

## Sync GitHub Releases after publishing to npm

The [GitHub Actions workflow](.github/workflows/sync-npm-releases.yml) checks the npm registry hourly and can also be run manually from the Actions page. Set the repository's **Settings → Actions → General → Workflow permissions** to **Read and write permissions**, and allow `contents: write` for the workflow. It uses the short-lived Actions `GITHUB_TOKEN`; no npm token or PAT is required. The workflow does not run `npm publish` and never republishes a withdrawn version.

It mirrors every published stable version, not just the latest one. Tags point to the `gitHead` in that version's npm metadata. Release titles are version numbers, bodies come from that commit's changelog, and descriptions link to the npm version. Reject a version if its `gitHead` is missing or cannot be resolved in the full git history.

Existing tags pointing to the correct commit are reused to add a missing Release; tags pointing elsewhere are never moved. Draft releases are not overwritten. Reruns skip completed entries and resume missing Releases after interruption. Prereleases and withdrawn versions are not synced or reconstructed.

For a one-off run, specify a version (for example `0.1.4`) or enable `dry_run` to preview. The normal publishing workflow is: update the version and changelog, run `npm publish`, then wait for the scheduled check or start a manual sync. Before the first sync, preview locally without writing to GitHub:

```bash
node scripts/sync-npm-releases.mjs --dry-run
node test/check-npm-release-sync.mjs  # offline tests; never changes the real repository
```

## Known limitations

- Page numbers are exact on the native text-layer path; files re-parsed by MinerU get approximate pages, marked "≈" in the UI
- Multi-page selections only use the first page (Zotero stores annotations per page)
- Writing annotations needs Zotero 10+; otherwise clicking Highlight, Underline or Note in the selection toolbar shows an explanation instead of writing
- The outline falls back to section keywords for layouts where headings match body text in size

## Library tools

The `zotero_*` tools were migrated from [Zoteus](https://github.com/oscardvs/zoteus), the MIT-licensed Zotero MCP server by Oscar Devos (version `1.25.3` referenced), and adapted to DSH's plugin tool interface. They were not all built from scratch by this reader. The migrated reader keeps its original three tools; Zoteus is not required at runtime and reusing its index is optional. This unified tool set is included starting with the 0.2.0 release; releases before 0.2.0 do not contain it.
**Tools can be disclosed on demand.** Under “Zotero tool permissions” turn on “On-demand Zotero tools” (or set `toolDisclosure: on-demand`). The model initially sees only `zotero_load_tools`, while the system prompt lists every available Zotero tool with a one-line summary. After a tool is loaded through the loader, it is registered in that conversation's scoped context and hidden from that conversation's pending-tool catalog; other conversations are unaffected. Loaded tools are not registered twice; the selection is saved per conversation ID in `tool-disclosure.json` under the plugin data directory (only conversation IDs and tool names, never conversation content) and is restored automatically when the host disposes and recreates the agent, the plugin reloads, or DSH restarts. The old agent's scoped registrations are still released; what is restored is the original conversation's selection. Turning on-demand disclosure off keeps the record so it returns when you enable it again. Capacity trimming only drops inactive history, never live sessions (even when more than 256 are live). Invalid names or session rows produce readable warnings. A damaged selection file is read for its valid entries without rewriting it; the original stays intact, and the current process can still load tools and remember new selections without overwriting that file until you repair or move it. Ordinary write failures also never block loading in the current process. The default `eager` keeps listing all tools directly. If the host lacks the scoped tool API or guidance capabilities required for on-demand disclosure, the plugin logs a warning and safely falls back to `eager` without affecting the reader.

**The settings page shows the real state of the own index.** It comes from the `semanticIndex` field of `GET /config`. The own index lives at `semanticIndexDir/index.sqlite`; you can confirm its first build in Settings, or ask the assistant to call `zotero_index` action `build`. Automatic incremental updates only maintain an existing own index and never build the first one. A legacy Zoteus index such as `zoteus-search-index.sqlite` is not the own index even if it sits in the same folder or is reused read-only through `semanticIndexPath`; settings reports “Own index” and “Read-only reused index (legacy config)” separately. When no own index is built yet, Settings can offer to migrate a compatible legacy index: matching metadata vectors are imported without calling the embedding service, the old file is never modified, and stale legacy full text is not reused. The next incremental update fills in missing items and changed full text if automatic updates are enabled, or after you confirm an update in Settings; this may consume embedding quota.

**Semantic indexes can update incrementally in the background.** In “Semantic search and index” enable “Automatically update the own index” (or set `semanticAutoUpdate: true`, off by default) and reload the plugin. It checks once at startup and then repeats at the configured “Check interval” `semanticAutoUpdateInterval`, default 1h. This field is shown in Settings and accepts combinations of `s` / `m` / `h` / `d` (for example `30m`, `2h`, `1d`, `1h30m`; minimum `1s`). Set `inf` to check once after startup and then schedule no further check or automatic retry. Each check reads a read-only Zotero database snapshot, embeds only new or changed metadata and full-text passages, and removes deleted items. Unchanged runs inspect only lightweight per-item summaries and `item_state` fingerprints, never load all passage text, and make no embedding request. Index calculations, SQLite reads/writes and vector search run in a dedicated worker thread so the DSH host event loop stays responsive; old passages are loaded lazily only for items that actually need re-embedding. Use `zotero_index` `build`/`refresh` explicitly for the initial build, enabling full text, or changing embedder. Read-only reused Zoteus indexes are never updated; a manual `stop` is not automatically undone. `pause`/`resume` also control the background updater. Failed finite-interval runs and runs deferred by another index task retry after 1 minute; `inf` does not retry. `zotero_index action:"status"` and the `autoUpdate` field of the settings endpoint expose the current interval, status and next check time. An embedding key is required. The plugin does not write Zotero's database or a read-only Zoteus index directly, and never runs concurrent writes to its own index.

Old names were unified: `search_zotero_library` → `zotero_search_items`, `read_zotero_paper` → `zotero_get_fulltext`, `ask_zotero_paper` → `zotero_ask_paper`. For papers already read in the current conversation, ask the model to use `zotero_search_read_items` instead of `zotero_search_items`.

| Group | Tools | Purpose |
|---|---|---|
| Local reads and app interface (9) | `zotero_whoami` / `zotero_search_items` / `zotero_search_read_items` / `zotero_get_item` / `zotero_list_collections` / `zotero_list_tags` / `zotero_saved_searches` / `zotero_schema` / `zotero_sync` | Read the personal-library SQLite snapshot; search by keyword, type, exact tag, collection (including children), since, sorting and paging. `zotero_search_items` searches the whole library without adding read history; `zotero_search_read_items` searches only papers read in this conversation (optional `q`, `limit`). saved_searches create/delete uses the cloud and needs write access; sync only maps local versions; zotero_schema queries the Zotero item field model |
| Full text and reading (4) | `zotero_fulltext` / `zotero_get_fulltext` / `zotero_pdf_images` / `zotero_ask_paper` | Zotero extracted-text cache (get/since with paging); PDF text with query, page_range and outline; render pages to PNG or list embedded figures; page-grounded Q&A |
| Annotations (1) | `zotero_annotate` | add/delete highlight, underline or note; local Zotero 10+ preferred with cloud fallback only when the local channel is absent; text-to-rect lookup or manual rects. No image annotations |
| Cloud metadata writes (9) | `zotero_create_items` / `zotero_update_item` / `zotero_trash_items` / `zotero_delete_items` / `zotero_merge_items` / `zotero_manage_collections` / `zotero_manage_tags` / `zotero_tag_audit` / `zotero_attachment` | Writable `ZOTERO_API_KEY` needed for writes (tag_audit, attachment and list actions are read-only); personal-library metadata only, no attachment upload/download and no Zotero file-storage quota. delete is disabled and conservatively refused; merge previews children and refuses execution when children exist (resolve in Zotero desktop); attachment only lists local metadata |
| Export and citation (5) | `zotero_export` / `zotero_styles` / `zotero_format_bibliography` / `zotero_bibliography` / `zotero_evidence_table` | BibTeX/biblatex/RIS/CSL-JSON/CSV export (simplified formats, not a full CSL engine); style aliases; bibliography; Markdown/CSV evidence table with blank-quote warnings and CSV formula-injection protection |
| Semantic (2) | `zotero_semantic_search` / `zotero_index` | Embedding key required; hybrid/auto RRF fusion, semantic, keyword; build/update/refresh/status/pause/resume/stop/libraries; read-only reuse of a Zoteus index; model/dimension mismatch warns or degrades |
| External services (2) | `zotero_scholar` / `zotero_import` | scholar: OpenAlex/Crossref lookup/references/citations/related/notices (notices separated from “this work is a notice”); import: parse DOI/arXiv or BibTeX/RIS/CSL-JSON text to metadata without saving; by_url/by_pdf/ISBN/PMID unsupported |

### Semantic index migration and manual controls

**Legacy Zoteus migration.** When there is no built own index and the configured index directory contains a compatible legacy Zoteus index (for example `zoteus-search-index.sqlite`), Settings offers “Migrate legacy index into own index” with a confirmation step. Migration verifies each legacy item against the current Zotero title, year, venue and abstract, and copies metadata vectors plus full-text vectors only when the current Zotero full text still contains every old chunk. Deleted items, note/annotation vectors and stale full text are not imported. The old database is opened read-only (`immutable=1`); the new index is built in a temporary file and validated before replacing the own index. Migration does not call an embedding service. It is not a complete rebuild: some current items may remain missing and full text may still be pending. With automatic updates enabled, the next background check embeds those missing passages; otherwise confirm “Incrementally update own index” in Settings. Old full text keeps its original chunks; changed metadata causes that item to be re-embedded with the current chunking.

**Manual build and update.** The settings page asks for confirmation before the first build or an incremental update. The host runs the job in the background and the page reports progress and results; leaving the page does not cancel it. Task progress is in memory, so restarting the host stops an in-progress task; committed batches remain and a later build/update resumes. `POST /zotero-reader/index` accepts `build`, `update` or `migrate-legacy` under the host authentication policy. Migration does not require an embedding key; build and update do.

### Migration boundaries and limitations

- Group libraries (`groups` and `library_type/library_id`) are intentionally skipped; personal library only.
- `attach_file` / attachment upload/download, `word_document`, a standalone OCR tool and image annotations are not implemented. Existing MinerU enhancement remains available for scanned PDFs; `zotero_get_fulltext` does not implement an `ocr` parameter.
- Cloud writes are verified with offline stubs and temporary SQLite only, not against real Zotero; response shapes and version concurrency need a small real-key test. No attachment uploads keeps Zotero cloud file quota untouched; desktop WebDAV PDF sync is unaffected.
- The semantic index is local SQLite with cosine search. The directory is configurable (default under plugin dataDir). Rate limiting is handled with backoff; build/update support batching via `limit`. An existing Zoteus index is opened read-only without writing its directory. Its remote index is stamped `openai:BAAI/bge-m3`; on the default SiliconFlow endpoint the same remote model is treated as compatible for that Zoteus reuse path and migration only. Other provider or dimension mismatches are reported rather than mixing vectors. Migration reuses legacy vectors and old full-text chunks; it does not re-embed them or guarantee that all current library content is present until a later update.
- Simplified citation formatting is not a complete CSL implementation; verify before submission.

## Credits

The library tools were migrated from [Zoteus](https://github.com/oscardvs/zoteus) by Oscar Devos (MIT) and adapted for DSH; see “Library tools” above. The upstream copyright and full license text are included in [Third-Party Notices](THIRD-PARTY-NOTICES.md).

This plugin's approach was informed by [@ggboy123/dsh-paper-reader](https://github.com/GGboya/dsh-paper-reader) (by GGboya, MIT). It was the paper reader I used before this one, and the idea of rebuilding it came after uninstalling it.

**No source code from that project was copied** (this repository contains none of its files). What was informed by it: the tool-declaration normalization (`host/define-tool.js`), the sidebar tab registration and its `guide` entry card (`client.js`), and the approach to loading pdf.js.

Because the MIT license requires the copyright and permission notice to be retained in copies or substantial portions, the upstream notice and full license text are reproduced verbatim below. Third-party dependency notices (pdf.js, Apache-2.0) are in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

**Upstream**: https://github.com/GGboya/dsh-paper-reader
**Version referenced**: 1.7.0
**License**: MIT

```text
Copyright (c) 2026 GGboya

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## License

This plugin is licensed under the [MIT + NO CLAUDE License (MITNC-1.0)](LICENSE). It grants MIT-style rights to use, modify, distribute and commercially use the work to everyone except the defined Excluded Parties, including Anthropic, PBC and its Affiliates (including Claude and automated systems controlled by them), and reserves all rights against them. This is a source-available license, not an OSI open-source license, and it is not a non-commercial restriction. The license text comes from [the-shop/mitnc](https://github.com/the-shop/mitnc/blob/main/versions/MITNC-1.0/LICENSE). Third-party components remain under their respective licenses.

At runtime this plugin uses [pdf.js](https://github.com/mozilla/pdf.js) (Apache-2.0), installed by npm as the `pdfjs-dist` dependency and not redistributed in this repository.
