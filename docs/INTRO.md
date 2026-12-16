# Zotero reader for DSH · Illustrated introduction

[中文](INTRO.zh.md) | **English**

Read the PDFs in your Zotero library right inside DSH: view the original in the right sidebar, get answers with clickable page numbers, translate, explain or annotate selected text, and keep highlights and notes in sync with Zotero. Most people need no configuration — Zotero desktop installed with the library in the default location and a working model in DSH is enough.

> This is the illustrated tour. For every field, installation and configuration details see [README.en.md](../README.en.md); for implementation notes see [DETAIL.md](DETAIL.md).

## The right sidebar at a glance: three tabs

Open the "Zotero" tab in the right sidebar and you get three tabs at the top, one for each reading situation.

### Library: find the paper you want by collection

![Library: three tabs at the top; to the right of the search box are the sort ⇅ and reload ⟳ icons; below, 596 papers with PDF are listed in Zotero collections with their counts](https://raw.githubusercontent.com/minhaoli/dsh-zotero-reader/main/docs/images/library.png)

- All papers with a PDF are grouped along **the collection tree you built in Zotero**; the number on the right of a collection is how many papers with a PDF it holds (including sub-collections).
- The **search box** filters instantly by title, author, journal or collection name. `⇅` sorts by Title / Author / Year / Journal / Date added, and `⟳` reloads the Zotero library.
- Click any entry to open it in the reader beside the list.

### Zotero PDF: the reader for the original paper

![PDF reader: tabs and toolbar at the top, the paper's body page below; the toolbar buttons sit in one row](https://raw.githubusercontent.com/minhaoli/dsh-zotero-reader/main/docs/images/reader.png)

Every PDF you opened in this conversation is collected here as a closable tab, each keeping its own page and zoom. The title bar and a single row of tool buttons sit above the pdf.js-rendered paper. The rightmost button on the toolbar is the theme switch (light / dark / warm / follow system); the screenshot above uses the warm theme.

![Reader toolbar, raw: back to previous position, previous page, page-number box, total pages, next page, zoom in, zoom out, fit width, reload current PDF, note tool, a row of colour swatches, MinerU, outline, annotations, find in document, theme](https://raw.githubusercontent.com/minhaoli/dsh-zotero-reader/main/docs/images/reader-toolbar.png)

### Found here: jump back to what the assistant just found

![Found here: among the three tabs this one is active; on the right of the toolbar are Remove records and the ⇅ sort icon; below are the papers found by the assistant's searches in this conversation, each row showing title, authors, year and journal](https://raw.githubusercontent.com/minhaoli/dsh-zotero-reader/main/docs/images/session-search.png)

- It lists only **papers the assistant's Zotero searches actually hit in this conversation**, isolated per conversation. Ask the assistant to search your Zotero library and the hits show up here; click to read.
- Top-right are "Remove records" and, at the far right, the sort icon `⇅`. Removing only clears an entry from this list; it never deletes papers, PDFs or annotations in your Zotero library.
- Sort by Title / Author / Year / Journal / **Date added** / **Search time**. Search time is when the assistant's search found the paper and put it on this list.

## Reader toolbar: what every button does

![Annotated reader toolbar: one row of buttons numbered 1 to 16 from left to right; 15 is find in document and 16 is theme](https://raw.githubusercontent.com/minhaoli/dsh-zotero-reader/main/docs/images/reader-toolbar-annotated.png)

| # | Button | What it does |
|---|---|---|
| 1 | `↩` Back to previous position | Steps back along the jump history to where you were before the last jump; hover shows how many steps remain. |
| 2 | `‹` Previous page | Go to the previous page. |
| 3 | Page box | Type a page number and press Enter to jump. |
| 4 | `/ N` | Total number of pages. |
| 5 | `›` Next page | Go to the next page. |
| 6 / 7 | `+` / `−` | Zoom in / out one step (Ctrl+wheel or pinch also work). |
| 8 | `⤢` Fit width | Fits the page width to the reader pane; manual zoom leaves this mode. |
| 9 | `⟳` Reload current PDF | Re-reads and re-renders this PDF, staying at the same position. |
| 10 | `🗨` Note tool | After switching it on, click anywhere on a page to drop a sticky note there; it turns off after placing one. |
| 11 | Colour swatches | Annotation colours: yellow (default), red, green, blue, purple, magenta, orange, grey; pick a colour before highlighting or placing a note. |
| 12 | `MinerU` | Re-parses the current PDF (for scanned pages or garbled formulas); afterwards the title-bar source reads "Local / Cloud MinerU" and estimated page numbers carry `≈`. |
| 13 | `☰` Outline | Opens or closes the outline panel; click an entry to jump to that section. Hidden when the PDF has no outline. |
| 14 | `✎ N` Annotations | Opens or closes the annotations panel; N is how many annotations Zotero holds for this paper. Click an entry to jump to its page. |
| 15 | `🔍` Find in document | Opens the find bar (or Ctrl+F), highlights every hit and moves between hits. |
| 16 | Theme | Cycles light → dark → warm → follow system; dark by default, saved on this machine. |

The `←` at the far left of the title bar returns to the previous browsing view; it is not part of the numbered toolbar.

## Selection toolbar: appears after you select text

![Selection toolbar: after you drag-select text in the reader body, a dark toolbar floats beside the selection; from left to right it shows Translate, Explain, Ask, then a divider, Highlight with a yellow swatch, Underline with a yellow underline mark, and Note](https://raw.githubusercontent.com/minhaoli/dsh-zotero-reader/main/docs/images/selection-toolbar.png)

Drag-select a passage in the body and this small toolbar floats beside the selection:

- **Translate / Explain**: the result appears in a floating card you can drag; both follow the current conversation's model by default.
- **Ask**: puts the selected passage, together with the paper title and page number, into the current conversation's composer so you can add your question and send.
- **Highlight / Underline / Note**: writes the selection back to Zotero in the colour currently chosen at the toolbar; writing back needs Zotero 10+ with the local API, or the Zotero cloud API when needed.

## Hover preview: figures, equations and tables without leaving the page

![Hover preview: hovering an in-PDF link that points to a figure floats a rounded preview beside the page, showing the paper's figure with four labelled boxes; the preview overlays the body text and scrolls on its own](https://raw.githubusercontent.com/minhaoli/dsh-zotero-reader/main/docs/images/link-hover-preview.png)

- Rest the pointer for about half a second on an in-PDF link that points to a **figure, equation or table** (such as a "Fig 2." cross-reference) and a preview window appears beside it, drawing the target region enlarged — no need to jump there and back.
- You can scroll inside the window; it is read-only and never changes your current page or scroll position. Move the pointer off the link and it disappears.
- The preview follows the active theme. In-PDF links to other named destinations such as references show a text excerpt from the target plus "page N · destination name"; external links show their address.

## More

- Installation, every configuration field, where data lives and known limits: [README.en.md](../README.en.md) ([中文](../README.md)); implementation notes: [DETAIL.md](DETAIL.md).
- Release notes: [CHANGELOG](../CHANGELOG.md).
