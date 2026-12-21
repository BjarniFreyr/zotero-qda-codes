# QDA Codes — a Zotero plugin

QDA-style coding (qualitative data analysis, as in MAXQDA, NVivo or ATLAS.ti) for annotations in the Zotero reader.
In the PDF, EPUB or snapshot reader, codes are the tags that start with `cod:`.
You apply codes to annotations from the right-click menu, from a horizontal code picker or with keyboard shortcuts,
and you retrieve the segments for each code in a dedicated panel.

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

- **Recent codes:** the last 5 codes applied, with their full path (e.g. `us › sources`). One click applies the code; clicking a code marked with ✓ removes it.
- **Code annotation…** (Ctrl+Shift+E): opens the code picker.
- **Codes panel…:** opens the panel filtered to this document.

### Code picker (horizontal)

A floating panel that grows sideways instead of downwards:

- **Columns:** the first column shows the top-level codes. Clicking a branch (›) opens its subcodes in the next column, like the column view in the macOS Finder. If the branch is also a code itself, it appears at the top of its column as "(itself)".
- **Apply and remove:** clicking a code applies or removes it. ✓ means every selected annotation has the code, and – means only some of them do. The small box at the left of a branch applies the branch's own code without opening it.
- **Several codes in a row:** the picker stays open after each click. Esc closes it.
- **Recent:** the last codes applied appear as buttons at the top.
- **Search:** type part of a name to search all levels, ignoring accents. ↑↓ choose a result and Enter applies or removes it. Esc clears the search.
- **Create a code:** if what you typed isn't an existing code, the last row offers "Create code … and apply it". Use `/` to create subcodes (`theme/subtheme`). New codes follow the library's convention, with or without a space after `cod:`.
- **Footer:** a link to the panel and, when there are any, "Forget N unused", which removes codes that no annotation uses from the codebook.

When several annotations are selected in the sidebar, everything applies to all of them.

### Keyboard shortcuts (in the reader, with an annotation selected)

- **Ctrl+Shift+D:** reapplies the last code used. Typical flow: highlight a passage, then press Ctrl+Shift+D.
- **Ctrl+Shift+E:** opens the code picker.

On macOS, use ⌘ instead of Ctrl. The shortcuts work in reader tabs and in readers opened in a separate window.

### Codebook

The plugin remembers codes even after no annotation uses them anymore, as QDA software does.

Only annotations stored in Zotero are supported. Annotations embedded in the PDF file that were never imported are left out. The menu also doesn't appear on other people's annotations in group libraries.

## Codes panel (retrieving segments)

Open the panel from **Tools → QDA Codes Panel** or from **Codes panel…** in an annotation's menu. From the annotation menu, the panel opens already filtered to that document.

- **Documents:** at the top left, the documents of the current scope that have coded segments, with how many each has. As in MAXQDA, you can **activate** documents by clicking them or ticking their box. When some documents are active, the code counts and the segments only come from them. When none is active, segments from all documents are shown. **All** activates every document in the list (handy after typing in the document filter) and **None** deactivates them all. Double-clicking a document opens it.
- **Code tree:** at the bottom left, with the number of segments for each code. A branch's number adds up its own segments and those of its subcodes, counting each segment once. Codes without segments are dimmed and can be hidden. The filter box searches the code path, ignoring case and accents. Codes that differ only in case (`Theme` and `theme`) appear as one code. **Expand** and **Collapse** open or close every branch.
- **Renaming codes:** right-click a code and choose **Rename code…** (or select it and press F2).
  - The code is renamed on every annotation of the library, and its subcodes move along with it.
  - Typing a path with `/` moves the code to another level, for example `theme/subtheme`.
  - If the new name is a code that already exists, the panel asks before merging the two.
  - All annotations are renamed together: if something goes wrong, none of them is changed.
- **Several codes at once:** click a code to see its segments, and **Ctrl+click** (⌘+click on macOS) other codes to add their segments to the list. A segment that has more than one of the chosen codes is listed once.
- **Segments:** on the right, the segments for the chosen codes, grouped by work (author, year and title), with page, text, comment and every code on each segment. Image annotations show a thumbnail of the selected area (Zotero creates it when the document is opened in the reader; until then, the segment shows “[image area]”). "Include subcodes" controls whether segments of child codes are included.
- **Opening a segment:** clicking a segment opens its document in Zotero right at that annotation, and the panel stays in front so you can go through segments one after another. Double-clicking also brings the Zotero window to the front. Clicking a code chip on a segment switches the panel to that code (Ctrl+click adds it).
- **Selecting segments:** Ctrl+click picks several segments, Shift+click picks a range, Ctrl+A picks all of them and Esc clears the selection.
- **Coding from the panel:** right-click the selected segments for a menu with:
  - **Add or remove codes…**, which opens the same code picker as in the reader for those segments;
  - the codes already on them: a checked code is on every selected segment and clicking removes it; a partial one is on only some and clicking adds it to the rest.
- **Searching segments:** the box above the segments filters the listed segments. It searches the text, comment, codes, document and page, ignoring case and accents, and highlights the matches.
  - Several words find segments with all of them.
  - `"exact phrase"` finds those words together.
  - `-word` leaves out segments that have it.
  - `a OR b` finds segments with either.

  With no code picked, the search goes through every coded segment. Ctrl+F jumps to the box and Esc clears it.
- **Scope:** the entire library, a collection (with subcollections) or an open document.
- **Copy segments:** copies the segments as plain text, with work, page, comment and codes. When segments are selected, only those are copied. Otherwise every listed segment is copied, so the search and the active documents count.
- **Create note from segments:** creates a Zotero note titled "Code: …" (or "Codes: …") with citations linked to the PDFs, like Zotero's own "Add Note from Annotations". When segments are selected, only those go into the note. It goes into the collection of the current scope or, for the other scopes, to the library root.
- The panel refreshes by itself when you code or uncode annotations.

Outside the panel, the tag selector in the reader sidebar still filters the open document's annotations by code.

## Settings

Open **Edit → Settings → QDA Codes** (on macOS, **Zotero → Settings**):

- **Code prefix:** which tags count as codes (default `cod:`). It takes effect when you leave the field or press Enter. Existing tags are not renamed, so after a change only tags that start with the new prefix appear as codes. The codebook and recent codes for each prefix are kept, so switching back brings them back.
- **Shortcut letters:** the letters of the Ctrl+Shift+D (reapply last code) and Ctrl+Shift+E (open the code picker) shortcuts.

The same values, plus the saved data, are in **Settings → Advanced → Config Editor**:

- `extensions.qdacodes.prefix`, `extensions.qdacodes.repeatKey`, `extensions.qdacodes.paletteKey`: the settings above.
- `extensions.qdacodes.codebook`: the saved codebook, as JSON.
- `extensions.qdacodes.recent`: recent codes, as JSON.

## Project layout

- `src/bootstrap.js`: plugin entry point (Zotero 7 bootstrap API).
- `src/qda-codes.js`: codes, codebook, recent codes, context menu and shortcuts.
- `src/palette.js`, `src/content/palette.css`: the horizontal code picker.
- `src/content/panel.*`: the codes panel window.
- `src/prefs.xhtml`: the plugin's section in Zotero's settings.
- `build.ps1`: packages `src/` into an `.xpi`.

## License

[MIT](LICENSE).
