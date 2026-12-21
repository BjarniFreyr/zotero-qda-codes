# QDA Codes — a Zotero plugin

QDA-style coding (qualitative data analysis, as in MAXQDA, NVivo or ATLAS.ti) for annotations in the Zotero reader.
In the PDF, EPUB or snapshot reader, codes are the tags that start with `cod:`.
You apply codes to annotations from the right-click menu, from a horizontal code picker or with keyboard shortcuts,
and you retrieve the segments for each code in a dedicated panel.

**Version 1.0.0.**

## Features at a glance

- **Coding in the reader:** apply and remove codes from the annotation menu, a horizontal code picker, keyboard shortcuts, pinned quick-code slots (1–9) and in-vivo coding.
- **Hierarchical codebook:** `cod:theme/subtheme` codes, codes kept even when unused, code colors and memos, all synced through Zotero with a codebook note. Tags stay plain `cod:` tags.
- **Codes panel:** a code tree with counts, document activation, boolean code queries (OR / AND / NOT), segment search, sorting and filters, inline comment editing, and renaming, merging, moving (drag and drop) and deleting codes across the whole library.
- **Analysis:** Code × Document (or × Collection) and Code Co-occurrence matrices, with heatmaps or bubbles and drill-down to the segments.
- **Export and import:** segments as CSV (for Excel or R) or Markdown, matrices as CSV, and the codebook as Markdown (for a methods appendix), JSON (backup) or **REFI-QDA `.qdc`**, the open codebook exchange format of MAXQDA, NVivo, ATLAS.ti and other QDA software. Codebooks can be imported back from JSON or `.qdc`.

> **Who made it:** this plugin was written entirely by **Claude** (Anthropic's AI model, Claude Opus 5.5),
> working in Claude Code at the request of the repository owner, who defined what it should do, used it on a
> real library and reported the bugs. All of the code, the packaging script and this README were written by Claude.

## Installation

1. Build the package: `.\build.ps1` (PowerShell). It creates `dist\qda-codes-<version>.xpi`.
   Or download the `.xpi` from the Releases page, if there is one.
2. In Zotero, open **Tools → Plugins**, click the gear icon, choose **Install Plugin From File…** and select the `.xpi`.

Works with Zotero 7 or later.

## Usage

### Right-click menu

The context menu of an annotation gets only a few items, so it doesn't grow too long:

- **Pinned codes:** your pinned codes come first, marked with ★ and their quick-code shortcut (Ctrl+Shift+1…9). See [Pinned codes](#pinned-codes-and-quick-coding-19).
- **Recent codes:** the last codes applied that aren't pinned, with their full path (e.g. `us › sources`): 5 of them, or fewer when you have many pinned codes, so the menu stays short. One click applies the code; clicking a code marked with ✓ removes it.
- **Code in-vivo:** when one annotation is selected and its highlighted text is short (60 characters or fewer), **Code in-vivo: “…”** turns that text into a code and applies it, as in-vivo coding in QDA software. Spaces are tidied and `/` becomes `-`, so it is always a single-level code. If the code already exists (in any case or spacing), it is reused.
- **Code annotation…** (Ctrl+Shift+E): opens the code picker.
- **Codes panel…:** opens the panel filtered to this document.

### Code picker (horizontal)

A floating panel that grows sideways instead of downwards:

- **Columns:** the first column shows the top-level codes. Clicking a branch (›) opens its subcodes in the next column, like the column view in the macOS Finder. The branch's own code appears at the top of its column as "(itself)".
- **Apply and remove:** clicking a code applies or removes it. ✓ means every selected annotation has the code, and – means only some of them do. The small box at the left of a branch applies the branch's own code without opening it.
- **Several codes in a row:** the picker stays open after each click. Esc closes it.
- **Pinned and recent:** your pinned codes appear as buttons at the top with their slot numbers (1–9), followed by the last codes applied that aren't pinned. **Alt+1…Alt+9** (with the search box empty) applies or removes the code in that slot. With nothing pinned, the first recent codes get the slot numbers instead.
- **Keyboard in the columns:** with the search box empty, **↓/↑** move a cursor through the current column (the first press starts at the top of the first column), **→** opens the highlighted branch in the next column, **←** goes back to the parent in the previous column, and **Enter** or **Space** applies or removes the highlighted code. The focus stays in the search box, so typing a letter starts a search right away.
- **Search:** type part of a name to search all levels, ignoring accents. ↑↓ choose a result and Enter applies or removes it. Esc clears the search.
- **Create a code:** if what you typed isn't an existing code, the last row offers "Create code … and apply it". Use `/` to create subcodes (`theme/subtheme`). New codes follow the library's convention, with or without a space after `cod:`.
- **Colors:** codes that have a color show a small dot in their color, in the columns, the search results and the recent codes.
- **Footer:** a link to the panel and, when there are any, "Forget N unused", which removes codes that no annotation uses from the codebook (parents of codes in use stay).

When several annotations are selected in the sidebar, everything applies to all of them.

### Keyboard shortcuts (in the reader, with an annotation selected)

- **Ctrl+Shift+D:** reapplies the last code used. Typical flow: highlight a passage, then press Ctrl+Shift+D.
- **Ctrl+Shift+E:** opens the code picker.
- **Ctrl+Shift+1…9:** applies the pinned code in that slot, or removes it when every selected annotation already has it. A short message confirms what happened (or says that the slot is empty). With nothing pinned, the keys use the recent codes instead (1 is the last one applied).

On macOS, use ⌘ instead of Ctrl. The shortcuts work in reader tabs and in readers opened in a separate window.

### Pinned codes and quick coding (1–9)

Pin up to 9 codes you use all the time: right-click a code in the Codes panel's tree and choose **Pin for quick coding** (or **Unpin**). Codes take the slots 1 to 9 in the order you pin them, and unpinning frees a slot. Pinned codes show ★ in the code tree (the tooltip names the slot), come first in the annotation menu and in the code picker, and are applied with **Ctrl+Shift+1…9** in the reader (⌘⇧1…9 on macOS) or **Alt+1…9** in the code picker. Pins are kept per library on this computer, follow their code when it is renamed or merged, and go away when it is deleted.

### Codebook

The plugin remembers codes even after no annotation uses them anymore, as QDA software does.

Every level of the hierarchy is a code: when only `cod:theme/subtheme` is on an annotation, `theme` is a code too, which you can apply, color, pin and give a memo. No tag is added to your annotations for it until you apply it yourself. Such a parent goes away with its last subcode, unless you gave it a color or memo or pinned it: then it stays in the codebook.

Each code can also have a **color** and a **memo** (its definition, inclusion and exclusion criteria, examples or analytical notes); see the Codes panel below. They are stored apart from the tags, which stay plain `cod:` tags: Zotero's tag selector, Zotero Sync and other tools that read `cod:` tags see no difference. Colors and memos follow their code when it is renamed or merged (when two codes with memos are merged, both memos are kept, separated by `---`), and go away when it is deleted.

**Syncing the codebook:** tags sync with Zotero by themselves, but the codebook (codes that no annotation uses yet), code colors and memos would otherwise stay on one computer. So, by default, the plugin keeps them in a note titled **“QDA Codes — Codebook (do not delete)”** in each editable library where you code, tagged `_qda-codes-codebook`. The note syncs like any other item, and each computer merges it with its own data: codes from both sides are kept, and for a code's color and memo the latest change wins. The note lists the codes and memos in readable form, followed by the data the plugin uses. Don't edit it: change codes in the Codes panel. The note is only created after you change something (never in read-only libraries), and you can turn this off in the settings.

Only annotations stored in Zotero are supported. Annotations embedded in the PDF file that were never imported are left out. The menu also doesn't appear on other people's annotations in group libraries.

## Codes panel (retrieving segments)

Open the panel from **Tools → QDA Codes Panel** or from **Codes panel…** in an annotation's menu. From the annotation menu, the panel opens already filtered to that document.

- **Documents:** at the top left, the documents of the current scope that have coded segments, with how many each has. As in MAXQDA, you can **activate** documents by clicking them or ticking their box. When some documents are active, the code counts and the segments only come from them. When none is active, segments from all documents are shown. **All** activates every document in the list (handy after typing in the document filter) and **None** deactivates them all. Double-clicking a document opens it.
- **Code tree:** at the bottom left, with the number of segments for each code. A branch's number adds up its own segments and those of its subcodes, counting each segment once. Codes without segments are dimmed and can be hidden. The filter box searches the code path, ignoring case and accents. Codes that differ only in case (`Theme` and `theme`) appear as one code. **Expand** and **Collapse** open or close every branch.
- **Creating codes:** **New** in the Codes header creates a code in the codebook, ready to apply. Use `/` for levels (`theme/subtheme`). Right-click a code and choose **New subcode…** to create one under it.
- **Moving codes by drag and drop:** in an editable library, drag a code onto another code. A dialog shows how many annotations change and offers **Move as subcode** (the code, with its subcodes, goes under the target: `target › code`), **Merge into “target”** or **Cancel**, which is the default. To move a subcode back to the top level, drag it to the **Drop here to move to the top level** strip that appears at the top of the tree, or to the empty space below the codes. A code can't be dropped onto itself or into its own subcodes, and every annotation is changed together, as when renaming.
- **Renaming codes:** right-click a code and choose **Rename code…** (or select it and press F2).
  - The code is renamed on every annotation of the library, and its subcodes move along with it.
  - Typing a path with `/` moves the code to another level, for example `theme/subtheme`.
  - If the new name is a code that already exists, the panel asks before merging the two.
  - All annotations are renamed together: if something goes wrong, none of them is changed.
- **Merging codes:** right-click a code and choose **Merge into…**, then type the full path of an existing code. The annotations of the merged code get the target code instead, and its subcodes move under the target. The panel shows how many annotations change and asks before merging.
- **Deleting codes:** right-click a code and choose **Delete code…**. The code and its subcodes are removed from every annotation of the library and from the codebook; the annotations themselves are kept. The panel tells you how many subcodes and annotations are affected and asks first. This can't be undone.
- **Code colors and memos:** right-click a code and choose **Code memo & color…** to open an editor with the code's color (or none) and a multi-line memo for its definition, inclusion and exclusion criteria and analytical notes. Ctrl+Enter saves and Esc cancels. **Set color** in the same menu changes the color in one step; on a code with subcodes, **Apply color to subcodes** at the bottom of that submenu gives all of them the code's own color at once. Codes with a color show a dot in the tree and on segment code chips; codes with a memo show ✎ (click it to edit), and their tooltip previews the memo. When one code is picked, its memo appears under the segments title with an **Edit** button, or a **+ Add memo** link when it has none.
- **Several codes at once (OR / AND):** click a code to see its segments, and **Ctrl+click** (⌘+click on macOS) other codes to pick them too. The **Any (OR)** / **All (AND)** switch above the segments decides how they combine: *Any* lists segments with at least one of the codes (each listed once), *All* only segments that have every one of them.
- **Excluding codes (NOT):** **Alt+click** (Option+click on macOS) a code, or right-click it and choose **Exclude from query**, to leave its segments out of the list. Excluded codes are struck through in red with a `−`. With only excluded codes, the list shows every coded segment except theirs. Alt+click again or **Stop excluding** brings them back; Ctrl+click moves an excluded code to the picked ones, and a plain click picks one code and clears the exclusions. "Include subcodes" also applies to excluded codes. The title spells the query out, for example `A AND B NOT C`, and **Clear** next to it resets it.
- **Segments:** on the right, the segments for the chosen codes, grouped by work (author, year and title), with page, text, comment and every code on each segment. Image annotations show a thumbnail of the selected area (Zotero creates it when the document is opened in the reader; until then, the segment shows “[image area]”). "Include subcodes" controls whether segments of child codes are included.
- **Sorting:** the **Sort** menu lists segments by **Document & page** (grouped by work, the default), **Newest first** or **Oldest first** (by the date the annotation was added, in one list where each segment names its work and date), or **Highlight color** (grouped by color, then by work and page).
- **Filtering by type and color:** the type menu shows only highlights, underlines, notes or images. When the listed segments have more than one color, a dot appears for each: click one to show only that color, and click it again to show them all.
- **Uncoded annotations:** the **Uncoded annotations** entry at the top of the code tree lists the annotations in the current scope (and the active documents, if any) that have no code yet, so you can find what you missed. Select them and right-click to code them right there; coded annotations leave the list. They are only looked up while this view is shown, so the panel opens as fast as before.
- **Opening a segment:** clicking a segment opens its document in Zotero right at that annotation, and the panel stays in front so you can go through segments one after another. Double-clicking also brings the Zotero window to the front. Clicking a code chip on a segment switches the panel to that code (Ctrl+click adds it).
- **Editing comments:** hover a segment and click **Edit comment** (or **+ Comment**), or right-click it and choose **Edit comment…**, to edit the annotation's comment (your analytical memo on that passage) right in the card. Ctrl+Enter saves and Esc cancels. This works for annotations you can edit.
- **Selecting segments:** Ctrl+click picks several segments, Shift+click picks a range, Ctrl+A picks all of them and Esc clears the selection.
- **Keyboard in the segment list:** click a segment (or the list) and use **↓/↑** to select the next or previous segment. Each one is shown in the reader as you go, while the panel keeps the focus, so you can step through the coded quotes. **Enter** opens the selected segment and brings Zotero to the front, **C** opens the code picker for the selected segments, and **E** edits the comment of the selected segment.
- **Keyboard in the code tree:** click the tree and use **↓/↑** to pick the next or previous visible code (its segments are listed right away), **→** to open a closed branch (or go to its first subcode) and **←** to close an open branch (or go to the parent code). F2 renames the picked code.
- **Coding from the panel:** right-click the selected segments for a menu with:
  - **Add or remove codes…**, which opens the same code picker as in the reader for those segments;
  - the codes already on them: a checked code is on every selected segment and clicking removes it; a partial one is on only some and clicking adds it to the rest.
- **Searching segments:** the box above the segments filters the listed segments. It searches the text, comment, codes, document and page, ignoring case and accents, and highlights the matches.
  - Several words find segments with all of them.
  - `"exact phrase"` finds those words together.
  - `-word` leaves out segments that have it.
  - `a OR b` finds segments with either.

  With no code picked, the search (or the type filter) goes through every coded segment. Ctrl+F jumps to the box and Esc clears it.
- **Scope:** the entire library, a collection (with subcollections) or an open document.
- **Copy segments:** copies the segments as plain text, with work, page, comment and codes (if any). When segments are selected, only those are copied. Otherwise every listed segment is copied, so the search and the active documents count.
- **Create note from segments:** creates a Zotero note titled after the query ("Code: …", "Codes: A AND B NOT C"…) with citations linked to the PDFs, like Zotero's own "Add Note from Annotations". When segments are selected, only those go into the note. It goes into the collection of the current scope or, for the other scopes, to the library root.
- The panel refreshes by itself when you code or uncode annotations.

### Matrices (Code × Document and Co-occurrence)

Tabs at the top of the right side of the panel switch between **Segments** (the list above), **Code × Document** and **Co-occurrence**, like MAXQDA's Code Matrix Browser and Code Relations Browser. The left side is shared: the library, the scope, the active documents, the code filter, "Hide codes without segments" and the open or closed branches of the code tree all apply to the matrices, which update as you change them. The matrices are only computed while their tab is shown, so they don't slow down the Segments tab. The search, sorting, filters and segment actions belong to the Segments tab; the matrices have their own toolbar. **Include subcodes** applies to both: when checked, a code counts the segments of its subcodes too (each segment once).

- **Code × Document:** one row per code shown in the code tree, indented like the tree (click ▸/▾ to open or close a branch), with the code's color dot and a **Total** column. The columns are the documents with coded segments in the current scope and active documents, in alphabetical order; their names are turned sideways and cut short, and the full title is in the tooltip. Each cell counts the segments with that code in that document.
  - **By collection:** groups the columns by collection instead. In the entire library, these are the top-level collections; with a collection as the scope, its subcollections. Each column counts the segments of the documents in that collection and its subcollections (a document in several collections counts in each), and an **Unfiled** column (or **Not in a subcollection**) gathers the rest.
- **Co-occurrence:** the codes with segments (as shown in the code tree) on both axes. Each cell counts the segments that have both codes. The diagonal (a code with itself) is striped and shows the code's own count; it stays out of the color scale so the real co-occurrences stand out. When two or more codes are picked in the tree, **All active codes** / **Selected codes only** limits the matrix to the picked codes, which keeps large codebooks readable.
- **Heatmap / Bubbles:** *Heatmap* shows the numbers on a background that darkens with the count, relative to the largest cell. *Bubbles* draws circles whose area grows with the count, in the code's color (or the accent color); hover a bubble to see its number. Empty cells show only a faint dot.
- **From a cell to its segments:** click a cell to jump to the Segments tab with exactly those segments: in Code × Document, the code picked and that document activated (in By collection, the collection becomes the scope; for Unfiled, its documents are activated); in Co-occurrence, both codes picked with **All (AND)**. The segment search and the type and color filters are cleared so the list matches the count.
- **Reading large matrices:** the header row and the code column stay in place while you scroll, and the row and column under the mouse are highlighted.
- **Export as CSV:** **Export ▾ → Export Code × Document matrix as CSV…** / **Export Co-occurrence matrix as CSV…** saves the same table to a file. See [Export and import](#export-and-import).
- **Copy table (TSV):** copies the matrix shown as tab-separated values (a header row with the full document, collection or code names, then one row per code with its full path and counts, and the total in Code × Document). It pastes cleanly into Excel, Google Sheets or R (`read.delim("clipboard")`). In the co-occurrence table, the diagonal holds each code's own count.

Outside the panel, the tag selector in the reader sidebar still filters the open document's annotations by code.

### Export and import

The **Export ▾** button in the panel's top toolbar opens a menu in three groups. Each export asks where to save the file, suggesting a name such as `qda-segments-2026-12-21.csv`, and the status line confirms what was written (for example `Exported 42 segment(s) to qda-segments-2026-12-21.csv.`).

**Segments** (available in the Segments tab when segments are listed; when some are selected, only those are exported, otherwise every listed segment, so the code query, search, filters and active documents all count):

- **Export segments as CSV…:** one row per segment with the columns `Document, Author, Year, Collection, Page, Type, Color, DateAdded, Text, Comment, Codes, ZoteroLink`. `Author` lists the work's authors (`Last, First; …`), `Collection` the collections the work is in (separated by `;`), `Codes` the segment's codes as paths (`theme/subtheme; other`), and `ZoteroLink` a `zotero://open-pdf/…?page=…&annotation=…` link that opens the annotation in Zotero (in group libraries, `zotero://open-pdf/groups/<id>/…`; for EPUBs and snapshots, a `zotero://select/…` link to the attachment). The file is UTF-8 with a byte order mark and standard (RFC 4180) quoting, so accented text opens cleanly in Excel and reads directly in R with `read.csv("file.csv", fileEncoding = "UTF-8-BOM")` or `readr::read_csv("file.csv")`.
- **Export segments as Markdown…:** a report headed by the query, the date, the scope and the number of segments. Segments are grouped by document (in one date-ordered list when sorting by *Newest* or *Oldest first*), each with its page, an **Open in Zotero** link, the quoted text, the comment and the codes.

**Matrices** (available when the current scope has coded segments, from any tab):

- **Export Code × Document matrix as CSV…** (or **Code × Collection**, following the tab's *By document* / *By collection* switch) and **Export Co-occurrence matrix as CSV…** (following *All active codes* / *Selected codes only*). The rows, columns and totals are those of the matrix tabs: the codes shown in the code tree (as full paths), the active documents, and **Include subcodes**.

**Codebook** (the current library and code prefix):

- **Export codebook as Markdown…:** ready for a methodological appendix: the library, the prefix, the date and the number of codes, an overview table with every code, its segment counts in the current scope (direct and with subcodes), color and whether it has a memo, then one section per code with its full memo or definition.
- **Export codebook as JSON…:** a complete backup of the codebook (`qdaCodesExport`, `prefix`, `exportedAt`, `codes`, `meta` with colors and memos, `pinned`).
- **Export codebook as REFI-QDA (.qdc)…:** a REFI-QDA 1.0 codebook (`urn:QDA-XML:codebook:1.0`) with the code hierarchy as nested codes, their colors and their memos as descriptions.
- **Import codebook from JSON…** and **Import codebook from REFI-QDA (.qdc)…** (not in read-only libraries): read a codebook and add it to this library's. Codes take this library's prefix and spacing, and match existing codes regardless of case and spacing. In a `.qdc` file, nested codes become levels (`parent/child`), and a `/` inside a code's name becomes `-`. Codes that other software marks as non-codable are imported as normal codes, with their color and memo. Before anything changes, a dialog shows how many codes, colors and memos will be added. Nothing is ever deleted or renamed and no annotation changes. When colors or memos in the file differ from the library's, you choose **Import, keep mine** or **Import, use the file's**. A JSON backup also restores the pinned codes when none are pinned in the library. Imported codes join the codebook (and the sync note) right away, without segments until you apply them.

#### Working with MAXQDA, NVivo and ATLAS.ti (REFI-QDA)

REFI-QDA is the open exchange standard supported by the main QDA programs. A `.qdc` file carries a codebook only (codes, hierarchy, colors and descriptions), not documents or coded segments.

- **From QDA Codes to another program:** export the codebook as `.qdc`, then import it there with that program's REFI-QDA codebook import. Use the CSV exports to take the coded segments themselves to R, Excel or other tools.
- **From another program to Zotero:** export its codebook as REFI-QDA (`.qdc`) and use **Import codebook from REFI-QDA (.qdc)…** in the panel. The codes appear in the code tree, the code picker and the annotation menu, ready to apply.

Menu names differ between versions of each program; look for "REFI-QDA" or "codebook exchange".

## Settings

Open **Edit → Settings → QDA Codes** (on macOS, **Zotero → Settings**):

- **Code prefix:** which tags count as codes (default `cod:`). It takes effect when you leave the field or press Enter. Existing tags are not renamed, so after a change only tags that start with the new prefix appear as codes. The codebook and recent codes for each prefix are kept, so switching back brings them back.
- **Shortcut letters:** the letters of the Ctrl+Shift+D (reapply last code) and Ctrl+Shift+E (open the code picker) shortcuts.
- **Sync codebook (unused codes, colors and memos) in a Zotero note:** on by default. See [Codebook](#codebook). When off, the codebook, colors and memos are kept only on this computer, and an existing note is left as it is.

The same values, plus the saved data, are in **Settings → Advanced → Config Editor**:

- `extensions.qdacodes.prefix`, `extensions.qdacodes.repeatKey`, `extensions.qdacodes.paletteKey`: the settings above.
- `extensions.qdacodes.codebook`: the saved codebook, as JSON.
- `extensions.qdacodes.recent`: recent codes, as JSON.
- `extensions.qdacodes.pinned`: pinned codes (quick-code slots), as JSON.
- `extensions.qdacodes.codeMeta`: code colors and memos, as JSON.
- `extensions.qdacodes.syncCodebookNote`: the sync setting above.

## Project layout

- `src/bootstrap.js`: plugin entry point (Zotero 7 bootstrap API).
- `src/qda-codes.js`: codes, codebook, recent and pinned codes, code colors and memos, the codebook sync note, context menu and shortcuts.
- `src/palette.js`, `src/content/palette.css`: the horizontal code picker.
- `src/content/panel.*`: the codes panel window, with the matrices and the exports and imports.
- `src/prefs.xhtml`: the plugin's section in Zotero's settings.
- `build.ps1`: packages `src/` into an `.xpi`.

## License

[MIT](LICENSE).
