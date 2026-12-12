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

On macOS, use ⌘ instead of Ctrl. The shortcuts work in reader tabs, but not in readers opened in a separate window.

### Codebook

The plugin remembers codes even after no annotation uses them anymore, as QDA software does.

Only annotations stored in Zotero are supported. Annotations embedded in the PDF file that were never imported are left out. The menu also doesn't appear on other people's annotations in group libraries.

## Codes panel (retrieving segments)

Open the panel from **Tools → QDA Codes Panel** or from **Codes panel…** in an annotation's menu. From the annotation menu, the panel opens already filtered to that document.

- **Code tree:** on the left, with the number of segments for each code. A branch's number adds up its own segments and those of its subcodes, counting each segment once. Codes without segments are dimmed and can be hidden. The filter box searches the code path.
- **Segments:** on the right, the segments for the chosen code, grouped by work (author, year and title), with page, text, comment and every code on each segment. "Include subcodes" controls whether segments of child codes are included.
- **Navigation:** **Open ↗** (or double-clicking a segment) opens the document right at that annotation. Clicking a code on a segment switches the panel to that code.
- **Scope:** the entire library, a collection (with subcollections) or an open document.
- **Copy segments:** copies the segments as plain text, with work, page, comment and codes.
- **Create note from segments:** creates a Zotero note titled "Code: …" with citations linked to the PDFs, like Zotero's own "Add Note from Annotations". It goes into the collection of the current scope or, for the other scopes, to the library root.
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
