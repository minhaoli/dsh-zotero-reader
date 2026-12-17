# Zotero Paper Reader

Read the papers in your Zotero library right inside DSH: ask the assistant to search your library, ask page-aware questions, open the local PDF in the right sidebar, translate or explain selected text, and round-trip highlights and annotations with Zotero — no app switching.

**Most people can use it with zero configuration.** You only need:

1. Zotero desktop installed on this machine, with your library in the default location (or you know which folder holds `zotero.sqlite`);
2. A working model in DSH (translation and explanation follow the current conversation's model by default).

Open the "Zotero" tab in the right sidebar to browse your library, or ask the assistant to "search my Zotero for papers about X" — the hits appear in the sidebar and open with one click. Page numbers in answers are links back to the source.

## What it does

- **Open the source inline**: papers found by the assistant open in the right sidebar at the cited page.
- **Page-aware Q&A and find-in-document**: ask about a page or search inside the document; page numbers in answers link back to the source.
- **Selection translation and explanation**: after selecting text, click Translate or Explain in the floating selection toolbar; uses the current conversation's model by default, and you can pin a different model if you want.
- **Annotations in sync**: shows existing Zotero highlights, underlines and notes; highlights, underlines, comments and tags added in the sidebar are written back to Zotero. Writing back needs Zotero 10+ with the local API enabled; the first write asks for permission in a Zotero dialog. When the local write channel is unavailable and a cloud key is configured, it falls back to the cloud Web API.
- **Scanned PDFs and garbled formulas (optional)**: pages without a text layer, or formulas split badly by the text layer, can be re-parsed by MinerU (local service or cloud API); off by default.

## Interface guide

The "Zotero" tab in the right sidebar has three tabs at the top: **Library / Opened PDFs / Found here**. (The Chinese UI labels them 全部文献库 / Zotero PDF / 本次搜索, as in the screenshots.) This guide covers the controls in three parts: the library, the PDF reader toolbar, and Found here.

### The library (Library tab)

Use it to see which Zotero papers have a readable PDF, find them by collection, search, sort, or reload after changing your library. **Library** is the view you land on when you open the tab.

![Library: the three tabs 全部文献库, Zotero PDF and 本次搜索 across the top; to the right of the search box are two icons, sort ⇅ and reload ⟳; below, "596 papers with PDF" and the Zotero collections with their paper counts](https://raw.githubusercontent.com/minhaoli/dsh-zotero-reader/main/docs/images/library.png)

**The three tabs**

- **Library** (全部文献库): browses every paper in the library that has a PDF, grouped along your Zotero collection tree. Search, sorting, and reload live here (and the rest of this section is about this tab).
- **Opened PDFs** (labelled Zotero PDF in Chinese): collects the PDFs opened in this conversation. Click a title chip to switch to that paper, or its ✕ to close it. When nothing has been opened yet it says "No PDF opened yet. Pick one in the Zotero tab and it shows up here."
- **Found here** (本次搜索): shows only the papers the assistant found in this conversation — see "Found here" below.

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
| 16 | Theme | The button shows both the icon and name of the current theme (e.g. `☀ Light`, `☾ Dark`). Each click cycles **Light `☀` → Dark `☾` → Warm `☕` → System `🖥`**; the default is Dark. The choice is saved on this machine and persists next time. |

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

### Found here (`本次搜索`)

Found here answers: **which papers did the assistant find for me in this conversation?** It lists only papers that the assistant's Zotero searches actually hit in the current conversation; papers you opened by hand that no search matched are not included. Records are isolated per conversation — another conversation has its own list.

![Found here: among the three top tabs 本次搜索 is highlighted; the toolbar on the right shows Remove records and the ⇅ sort icon; below is the list of papers found by the assistant's searches in this conversation, each row with title and authors, year, and journal](https://raw.githubusercontent.com/minhaoli/dsh-zotero-reader/main/docs/images/session-search.png)

- **Empty state**: when no Zotero search has been run in this conversation yet, it shows "No Zotero papers searched in this conversation yet." (Chinese UI: 这次对话还没搜过 Zotero 文献。让 AI 搜一下，命中的文章会出现在这里。) Ask the assistant to search, and the hits will be listed here; click an entry to open it for reading.
- **Sorting**: the same `⇅` icon sits at the far right of the toolbar, right after the "Remove records" button. It sorts by Title / Author / Year / Journal / Date added / Search time; clicking the active field switches between ascending `↑` and descending `↓`, and "Clear sorting" appears at the bottom once a field is chosen. It shares the same field and direction choice with the Library tab. **Search time** is when the assistant's search hit the paper in this conversation and put it on this list: descending puts the most recently found papers first, and older records without a timestamp sink to the bottom.
- **No search box and no separate refresh button**: this tab's toolbar holds only "Remove records" and the sort icon `⇅`. The list is read again every time you switch to Found here, and it reloads automatically after you remove records — there is no refresh button to look for.

**Removing records: clears this list only, never the Zotero library**

1. Click "Remove records" (移除记录) in the toolbar to enter selection mode: every entry gets a checkbox on the left, and the toolbar turns into "Select all", the remove button, and "Cancel".
2. Tick the records you want to remove one by one, or click "Select all". In selection mode clicking a whole row also toggles its checkbox instead of opening the PDF.
3. Click "Remove from this search (N)" to confirm; N is the number of ticked records. While working the button reads "Removing…", and when it finishes the list reloads automatically. Removing everything returns to the empty state; clicking "Cancel" midway leaves selection mode without deleting anything.

> **Removing only clears the record from this "Found here" list; it does not delete the paper from your Zotero library.** The Zotero item, its PDF attachment, and your highlights and annotations in Zotero all stay untouched and can still be opened from Library or from Zotero itself — only the "this conversation found it" record is removed. If the assistant finds the same paper again later in the conversation, it will reappear here.

## When do you need to configure anything?

Open the settings page from "Zotero 伴读" in the left sidebar. It works out of the box; you only need to change things in these cases:

- Zotero lives in a non-default location and the library is not found → fill in "Zotero data directory";
- you want translation or explanation pinned to a specific model → set "Model for translation and explanation";
- you need scanned PDFs or garbled formulas → enable MinerU (local service, or cloud API + token);
- you want to read/write annotations while Zotero is not running or the local write channel is unavailable → configure the Zotero cloud API key.

Everything else (plugin cache directory, etc.) can stay at its default.

## Data notes

- PDFs are read from the local Zotero data directory; ordinary local reading never uploads them.
- With MinerU cloud mode enabled, PDFs are sent to mineru.net; with cloud annotations enabled, annotations are read/written through api.zotero.org.
- Configuration stores only environment variable names; key values live only in `~/.dsh/.env`. The password fields never show a saved value; saving writes to `.env`, and replacing an existing variable needs confirmation. Restart DSH to apply.
- Turning the plugin off removes the sidebar tab and the left-sidebar entry; saved settings remain.
