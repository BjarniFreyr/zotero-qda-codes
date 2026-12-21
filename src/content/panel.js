/* global ChromeUtils, Services, PathUtils, IOUtils, DOMParser, window, document */
"use strict";

var { Zotero } = ChromeUtils.importESModule("chrome://zotero/content/zotero.mjs");

const HTML_NS = "http://www.w3.org/1999/xhtml";

function h(tag, props = {}, ...children) {
	let el = document.createElementNS(HTML_NS, tag);
	for (let [key, value] of Object.entries(props)) {
		if (key == "className") el.className = value;
		else if (key == "text") el.textContent = value;
		else if (key.startsWith("on")) el.addEventListener(key.slice(2).toLowerCase(), value);
		else if (key == "style") el.setAttribute("style", value);
		else el.setAttribute(key, value);
	}
	for (let child of children) {
		if (child == null) continue;
		el.append(child);
	}
	return el;
}

function escapeHTML(str) {
	return String(str)
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
}

// One CSV field (RFC 4180): quoted when it holds a comma, a quote or a line
// break, with inner quotes doubled
function csvField(value) {
	let text = value == null ? "" : String(value);
	return /[",\r\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
}

// A whole CSV file: CRLF line ends, and a byte order mark so that Excel reads
// it as UTF-8 (R's read.csv / readr::read_csv skip it)
function csvText(rows) {
	return "\uFEFF" + rows.map(row => row.map(csvField).join(",")).join("\r\n") + "\r\n";
}

// Text for XML attributes and elements, without the characters XML forbids
function escapeXML(str) {
	return String(str)
		.replace(/[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, "")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&apos;");
}

// Text in a Markdown table cell
function markdownCell(str) {
	return String(str).replace(/\s*[\r\n]+\s*/g, " ").replace(/\|/g, "\\|").trim();
}

// Today as YYYY-MM-DD (local time), for file names
function isoDate(date = new Date()) {
	let pad = n => String(n).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

// A random RFC 4122 version 4 UUID
function newGUID() {
	if (window.crypto && window.crypto.randomUUID) {
		return window.crypto.randomUUID();
	}
	let bytes = new Uint8Array(16);
	window.crypto.getRandomValues(bytes);
	bytes[6] = (bytes[6] & 0x0f) | 0x40;
	bytes[8] = (bytes[8] & 0x3f) | 0x80;
	let hex = [...bytes].map(b => b.toString(16).padStart(2, "0")).join("");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// The arguments openPanel() passed to this window ({ qda, options })
function panelArgs() {
	let args = window.arguments && window.arguments[0];
	return (args && (args.wrappedJSObject || args)) || {};
}

// Lower case without accents, for searching: QDACodes.fold, also usable
// before QDAPanel.init() has run
function fold(str) {
	return (QDAPanel.qda || panelArgs().qda).fold(str);
}

// Parses the segment search:
//   words            segments with all of them
//   "exact phrase"   those words together
//   -word, -"..."    leave out segments with it
//   a OR b           segments matching either side
// Returns null for an empty search, else { clauses: [{ include, exclude }], terms }
function parseSearch(text) {
	let clauses = [{ include: [], exclude: [] }];
	let re = /(-?)"([^"]*)"?|(\S+)/g;
	let match;
	while ((match = re.exec(text))) {
		let negative = !!match[1];
		let term = match[2] !== undefined ? match[2] : match[3];
		if (match[3] !== undefined) {
			if (term == "OR" || term == "|") {
				clauses.push({ include: [], exclude: [] });
				continue;
			}
			if (term.startsWith("-") && term.length > 1) {
				negative = true;
				term = term.slice(1);
			}
		}
		term = fold(term).trim();
		if (!term) continue;
		clauses[clauses.length - 1][negative ? "exclude" : "include"].push(term);
	}
	clauses = clauses.filter(c => c.include.length || c.exclude.length);
	if (!clauses.length) return null;
	let terms = [...new Set(clauses.flatMap(c => c.include))].sort((a, b) => b.length - a.length);
	return { clauses, terms };
}

// Splits `text` into plain strings and <mark> elements around the search terms
function highlightTerms(text, terms) {
	if (!terms || !terms.length || !text) return [text];
	// Folded copy of the text, remembering where each folded character came from
	let folded = "";
	let starts = [];
	let ends = [];
	let index = 0;
	for (let ch of text) {
		let f = fold(ch);
		for (let i = 0; i < f.length; i++) {
			starts.push(index);
			ends.push(index + ch.length);
		}
		folded += f;
		index += ch.length;
	}
	let ranges = [];
	for (let term of terms) {
		let from = 0;
		let at;
		while ((at = folded.indexOf(term, from)) != -1) {
			ranges.push([starts[at], ends[at + term.length - 1]]);
			from = at + term.length;
		}
	}
	if (!ranges.length) return [text];
	ranges.sort((a, b) => a[0] - b[0]);
	let merged = [ranges[0]];
	for (let range of ranges.slice(1)) {
		let last = merged[merged.length - 1];
		if (range[0] <= last[1]) last[1] = Math.max(last[1], range[1]);
		else merged.push(range);
	}
	let parts = [];
	let pos = 0;
	for (let [start, end] of merged) {
		if (start > pos) parts.push(text.slice(pos, start));
		parts.push(h("mark", { className: "hit", text: text.slice(start, end) }));
		pos = end;
	}
	if (pos < text.length) parts.push(text.slice(pos));
	return parts;
}

// The panel's stylesheet is loaded here, with the plugin version in its URL:
// Firefox caches chrome:// stylesheets by URL until Zotero restarts, and a
// fixed URL would keep an updated plugin on its old styles.
(function loadStyleSheet() {
	let qda = panelArgs().qda;
	let url = "chrome://qdacodes/content/panel.css";
	url = qda && qda.styleSheetURL ? qda.styleSheetURL(url) : url;
	window.windowUtils.loadSheetUsingURIString(url, window.windowUtils.AUTHOR_SHEET);
})();

var QDAPanel = {
	qda: null,
	libraryID: null,
	scope: "library", // "library" | "collection:<id>" | "doc:<attachmentID>"
	allSegments: [], // every coded segment in the library
	scopeSegments: [], // segments within the current scope
	segments: [], // segments within the scope and the active documents
	activeDocs: new Set(), // top item IDs of the active documents (none = all)
	docFilterText: "",
	search: null, // parsed segment search, see parseSearch()
	segmentsByID: new Map(),
	docs: new Map(), // topItemID -> { title, label }
	tree: null,
	nodesByPath: new Map(),
	pathsByKey: new Map(), // lower-case path -> node.path
	codeToPath: new Map(), // code (tag name) -> node.path
	selectedPaths: new Set(), // codes picked in the tree (Ctrl+click adds more)
	excludedPaths: new Set(), // codes left out of the query (Alt+click), never also picked
	matchMode: "or", // how several picked codes combine: "or" (any) | "and" (all)
	uncodedMode: false, // listing annotations without any code instead of a code query
	uncodedSegments: null, // annotations of the library without a code, loaded on demand
	uncodedScope: null, // the uncoded ones within the current scope
	sortMode: "doc", // "doc" | "newest" | "oldest" | "color"
	typeFilter: "all", // annotation type to show, or "all"
	colorFilter: null, // annotation color to show, or null for any
	listedSegments: [], // segments shown on the right, in display order
	selectedSegmentIDs: new Set(), // segments picked on the right
	anchorSegmentID: null, // start of a Shift+click range
	expanded: new Set(),
	filterText: "",
	commentEdit: null, // inline comment editor: { id, draft, saving }
	metaEdit: null, // code memo & color editor: { code, color }
	viewMode: "segments", // right pane: "segments" | "doc-matrix" | "cooccurrence"
	matrixDisplay: "heatmap", // "heatmap" | "bubbles"
	matrixColumns: "doc", // Code × Document columns: "doc" | "collection"
	coocAxis: "all", // co-occurrence axes: "all" (active codes) | "selected" (picked codes)
	matrixModel: null, // the matrix on screen, for clicks on its cells
	notifierID: null,
	reloadTimer: null,
	collator: new Intl.Collator(undefined, { sensitivity: "base", numeric: true }),

	async init() {
		let args = panelArgs();
		this.qda = args.qda;
		let options = args.options || {};

		this.bindUI();

		let initialDoc = options.attachmentID && Zotero.Items.get(options.attachmentID);
		if (initialDoc) {
			this.libraryID = initialDoc.libraryID;
			this.scope = "doc:" + initialDoc.id;
		}
		else {
			let pane = Zotero.getActiveZoteroPane();
			this.libraryID = (pane && pane.getSelectedLibraryID()) || Zotero.Libraries.userLibraryID;
		}

		this.fillLibraryMenu();
		this.fillScopeMenu();

		this.notifierID = Zotero.Notifier.registerObserver(
			{ notify: (event, type, ids, extraData) => this.onNotify(event, type, ids, extraData) },
			["item", "item-tag", "collection"],
			"qdaCodesPanel"
		);

		await this.reload();
	},

	destroy() {
		if (this.notifierID) {
			Zotero.Notifier.unregisterObserver(this.notifierID);
			this.notifierID = null;
		}
		if (this.reloadTimer) {
			clearTimeout(this.reloadTimer);
		}
		if (this._openSegmentTimer) {
			clearTimeout(this._openSegmentTimer);
		}
		this.$("export-menu")?.hidePopup();
	},

	$(id) {
		return document.getElementById(id);
	},

	bindUI() {
		this.$("library-select").addEventListener("command", (event) => {
			let libraryID = parseInt(event.target.closest("menulist").value);
			if (libraryID && libraryID != this.libraryID) {
				this.libraryID = libraryID;
				this.scope = "library";
				this.selectedPaths = new Set();
				this.excludedPaths = new Set();
				this.uncodedMode = false;
				this.colorFilter = null;
				this.selectedSegmentIDs = new Set();
				this.activeDocs = new Set();
				this.fillScopeMenu();
				this.reload();
			}
		});
		this.$("scope-select").addEventListener("command", (event) => {
			if (this._fillingMenu) return;
			let value = event.target.closest("menulist").value;
			if (value && value != this.scope) {
				this.scope = value;
				this.applyScope();
			}
		});
		this.$("refresh-button").addEventListener("click", () => this.reload());
		// Export / Import menu
		let exportButton = this.$("export-button");
		let exportMenu = this.$("export-menu");
		exportButton.addEventListener("click", () => {
			this.updateExportMenu();
			exportMenu.openPopup(exportButton, "after_end", 0, 2, false, false);
		});
		exportMenu.addEventListener("popupshowing", (event) => {
			if (event.target == exportMenu) this.updateExportMenu();
		});
		let fileActions = {
			"export-segments-csv": () => this.exportSegmentsCSV(),
			"export-segments-md": () => this.exportSegmentsMarkdown(),
			"export-docmatrix-csv": () => this.exportMatrixCSV("doc-matrix"),
			"export-cooc-csv": () => this.exportMatrixCSV("cooccurrence"),
			"export-codebook-md": () => this.exportCodebookMarkdown(),
			"export-codebook-json": () => this.exportCodebookJSON(),
			"export-codebook-qdc": () => this.exportCodebookQDC(),
			"import-codebook-json": () => this.importCodebookJSON(),
			"import-codebook-qdc": () => this.importCodebookQDC()
		};
		for (let [id, action] of Object.entries(fileActions)) {
			// The file picker opens once the menu has closed
			this.$(id).addEventListener("command", () => setTimeout(() => this.runFileAction(action), 0));
		}
		this.$("code-filter").addEventListener("input", (event) => {
			this.filterText = fold(event.target.value.trim());
			this.renderTree();
		});
		this.$("hide-empty").addEventListener("change", () => this.renderTree());
		this.$("codes-new").addEventListener("click", () => this.createCode());
		this.$("codes-expand").addEventListener("click", () => this.expandAll());
		this.$("codes-collapse").addEventListener("click", () => this.collapseAll());
		let codeTree = this.$("code-tree");
		codeTree.addEventListener("keydown", (event) => {
			if (event.key == "F2" && this.selectedPaths.size == 1) {
				event.preventDefault();
				let node = this.nodesByPath.get([...this.selectedPaths][0]);
				if (node) this.renameNode(node);
				return;
			}
			this.onTreeKey(event);
		});
		// Dragging codes onto other codes (move or merge), or to the top level
		codeTree.addEventListener("dragover", event => this.onTreeDragOver(event));
		codeTree.addEventListener("dragleave", (event) => {
			if (!event.relatedTarget || !codeTree.contains(event.relatedTarget)) {
				this.setDropTarget(null);
			}
		});
		codeTree.addEventListener("drop", event => this.onTreeDrop(event));
		codeTree.addEventListener("dragend", () => this.endTreeDrag());
		this.$("doc-filter").addEventListener("input", (event) => {
			this.docFilterText = fold(event.target.value.trim());
			this.renderDocs();
		});
		this.$("docs-all").addEventListener("click", () => {
			this.setActiveDocs([...this.activeDocs, ...this.visibleDocs().map(d => d.topID)]);
		});
		this.$("docs-none").addEventListener("click", () => this.setActiveDocs([]));
		let search = this.$("segment-search");
		search.addEventListener("input", () => {
			if (this._searchTimer) clearTimeout(this._searchTimer);
			this._searchTimer = setTimeout(() => {
				this._searchTimer = null;
				this.search = parseSearch(search.value);
				this.renderSegments();
			}, 150);
		});
		search.addEventListener("keydown", (event) => {
			if (event.key == "Escape" && search.value) {
				event.preventDefault();
				event.stopPropagation();
				search.value = "";
				this.search = null;
				this.renderSegments();
			}
		});
		window.addEventListener("keydown", (event) => {
			if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() == "f") {
				event.preventDefault();
				if (this.viewMode != "segments") this.setViewMode("segments");
				search.focus();
				search.select();
			}
		});
		this.$("include-children").addEventListener("change", () => this.renderSegments());
		for (let button of document.querySelectorAll("#match-mode button")) {
			button.addEventListener("click", () => {
				this.matchMode = button.dataset.mode == "and" ? "and" : "or";
				this.renderSegments();
			});
		}
		this.$("query-clear").addEventListener("click", () => this.clearQuery());
		let sort = this.$("segment-sort");
		sort.value = this.sortMode;
		sort.addEventListener("command", () => {
			this.sortMode = sort.value || "doc";
			this.renderSegments();
		});
		let typeFilter = this.$("type-filter");
		typeFilter.value = this.typeFilter;
		typeFilter.addEventListener("command", () => {
			this.typeFilter = typeFilter.value || "all";
			this.renderSegments();
		});
		// View tabs and the matrix toolbar
		for (let tab of document.querySelectorAll("#view-tabs .view-tab")) {
			tab.addEventListener("click", () => this.setViewMode(tab.dataset.view));
		}
		for (let button of document.querySelectorAll("#matrix-columns button")) {
			button.addEventListener("click", () => {
				this.matrixColumns = button.dataset.columns == "collection" ? "collection" : "doc";
				this.renderMatrix({ resetScroll: true });
			});
		}
		for (let button of document.querySelectorAll("#cooc-axis button")) {
			button.addEventListener("click", () => {
				this.coocAxis = button.dataset.axis == "selected" ? "selected" : "all";
				this.renderMatrix({ resetScroll: true });
			});
		}
		for (let button of document.querySelectorAll("#matrix-display button")) {
			button.addEventListener("click", () => {
				this.matrixDisplay = button.dataset.display == "bubbles" ? "bubbles" : "heatmap";
				this.renderMatrix();
			});
		}
		this.$("matrix-copy").addEventListener("click", () => this.copyMatrix());
		let matrix = this.$("matrix");
		matrix.addEventListener("click", (event) => this.onMatrixClick(event));
		matrix.addEventListener("mouseover", (event) => this.highlightMatrixColumn(event.target.closest("td, th")));
		matrix.addEventListener("mouseleave", () => this.highlightMatrixColumn(null));
		this.$("copy-button").addEventListener("click", () => this.copySegments());
		this.$("note-button").addEventListener("click", () => this.createNote());
		this.$("segments").addEventListener("keydown", (event) => {
			if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() == "a") {
				event.preventDefault();
				this.selectAllSegments();
			}
			else if (event.key == "Escape" && this.selectedSegmentIDs.size) {
				event.preventDefault();
				this.setSegmentSelection([]);
			}
			else {
				this.onSegmentsKey(event);
			}
		});
		// The list of open documents changes when the user opens/closes tabs
		window.addEventListener("focus", () => this.fillScopeMenu());

		// Code memo & color editor
		let editor = this.$("meta-editor");
		editor.addEventListener("keydown", (event) => {
			// Keep the window's shortcuts (Ctrl+F…) out of the editor
			event.stopPropagation();
			if (event.key == "Escape") {
				event.preventDefault();
				this.closeMetaEditor();
			}
			else if (event.key == "Enter" && (event.ctrlKey || event.metaKey)) {
				event.preventDefault();
				this.saveMetaEditor();
			}
		});
		this.$("meta-editor-cancel").addEventListener("click", () => this.closeMetaEditor());
		this.$("meta-editor-save").addEventListener("click", () => this.saveMetaEditor());
	},

	setStatus(text) {
		this.$("status").textContent = text || "";
	},

	// ---------- Library and scope menus ----------

	fillMenu(menulist, entries, selectedValue) {
		let popup = menulist.menupopup || menulist.querySelector("menupopup");
		popup.replaceChildren();
		let selectedItem = null;
		for (let entry of entries) {
			if (entry.separator) {
				popup.appendChild(document.createXULElement("menuseparator"));
				continue;
			}
			let item = document.createXULElement("menuitem");
			item.setAttribute("label", entry.label);
			if (entry.value !== undefined) {
				item.setAttribute("value", entry.value);
			}
			if (entry.disabled) {
				item.setAttribute("disabled", "true");
			}
			popup.appendChild(item);
			if (entry.value === selectedValue) {
				selectedItem = item;
			}
		}
		if (selectedItem) {
			menulist.selectedItem = selectedItem;
		}
	},

	fillLibraryMenu() {
		let libraries = Zotero.Libraries.getAll()
			.filter(lib => lib.libraryType == "user" || lib.libraryType == "group");
		this.fillMenu(
			this.$("library-select"),
			libraries.map(lib => ({ label: lib.name, value: String(lib.libraryID) })),
			String(this.libraryID)
		);
	},

	scopeEntries() {
		let entries = [{ label: "Entire library", value: "library" }];

		let collections = [];
		let addCollections = (list, depth) => {
			list = [...list].sort((a, b) => this.collator.compare(a.name, b.name));
			for (let collection of list) {
				collections.push({
					label: "   ".repeat(depth) + collection.name,
					value: "collection:" + collection.id
				});
				addCollections(collection.getChildCollections(), depth + 1);
			}
		};
		addCollections(Zotero.Collections.getByLibrary(this.libraryID), 0);
		if (collections.length) {
			entries.push({ separator: true });
			entries.push({ label: "Collections (with subcollections)", disabled: true });
			entries.push(...collections);
		}

		let docs = new Map();
		for (let reader of Zotero.Reader._readers || []) {
			let item = Zotero.Items.get(reader.itemID);
			if (item && item.libraryID == this.libraryID) {
				docs.set(item.id, item);
			}
		}
		if (this.scope.startsWith("doc:")) {
			let item = Zotero.Items.get(parseInt(this.scope.slice(4)));
			if (item) docs.set(item.id, item);
		}
		if (docs.size) {
			entries.push({ separator: true });
			entries.push({ label: "Open documents", disabled: true });
			for (let item of docs.values()) {
				entries.push({ label: this.docTitle(item), value: "doc:" + item.id });
			}
		}
		return entries;
	},

	fillScopeMenu() {
		let menulist = this.$("scope-select");
		// Rebuilding the list while it is open (or when nothing changed) can make
		// the menulist pick another item by itself, changing the scope by accident.
		if (menulist.open) return;
		let entries = this.scopeEntries();
		if (!entries.some(e => e.value === this.scope)) {
			this.scope = "library";
			this.applyScopeLater = true;
		}
		let signature = JSON.stringify(entries) + "|" + this.scope;
		if (signature === this._scopeSignature) return;
		this._scopeSignature = signature;
		this._fillingMenu = true;
		try {
			this.fillMenu(menulist, entries, this.scope);
		}
		finally {
			this._fillingMenu = false;
		}
		if (this.applyScopeLater) {
			this.applyScopeLater = false;
			if (this.tree) this.applyScope();
		}
	},

	scopeLabel() {
		let entry = this.scopeEntries().find(e => e.value === this.scope);
		return entry ? entry.label.trim() : "Entire library";
	},

	setDocumentScope(attachmentID) {
		let item = Zotero.Items.get(attachmentID);
		if (!item) return;
		let libraryChanged = item.libraryID != this.libraryID;
		this.libraryID = item.libraryID;
		this.scope = "doc:" + item.id;
		this.fillLibraryMenu();
		this.fillScopeMenu();
		if (libraryChanged) {
			this.reload();
		}
		else {
			this.applyScope();
		}
	},

	// ---------- Data ----------

	docTitle(item) {
		let top = item.parentItem || item;
		let creator = top.isRegularItem() ? top.getField("firstCreator") : "";
		let year = top.isRegularItem() ? (top.getField("date", true, true) || "").slice(0, 4) : "";
		let title = top.getDisplayTitle();
		let prefix = creator ? creator + (year && year != "0000" ? ` (${year})` : "") + " — " : "";
		return prefix + title;
	},

	async loadSegments() {
		let library = Zotero.Libraries.get(this.libraryID);
		await library.waitForDataLoad("item");

		let prefix = this.qda.prefix.toLowerCase();
		let sql = "SELECT IA.itemID AS annID, T.name AS tag FROM itemAnnotations IA "
			+ "JOIN items I ON I.itemID = IA.itemID "
			+ "JOIN itemTags IT ON IT.itemID = IA.itemID "
			+ "JOIN tags T ON T.tagID = IT.tagID "
			+ "WHERE I.libraryID = ? AND substr(LOWER(T.name), 1, ?) = ? "
			+ "AND IA.itemID NOT IN (SELECT itemID FROM deletedItems)";
		let rows = await Zotero.DB.queryAsync(sql, [this.libraryID, prefix.length, prefix]);

		let codesByAnnotation = new Map();
		for (let row of rows) {
			let tag = row.tag;
			if (!this.qda.isCode(tag)) continue;
			if (!codesByAnnotation.has(row.annID)) {
				codesByAnnotation.set(row.annID, []);
			}
			codesByAnnotation.get(row.annID).push(tag);
		}

		let segments = [];
		this.docs = new Map();
		for (let [annID, codes] of codesByAnnotation) {
			let segment = this.makeSegment(Zotero.Items.get(annID), codes);
			if (segment) segments.push(segment);
		}
		this.allSegments = segments;
	},

	// The segment for an annotation item, or null when it (or its document) is
	// in the trash. Registers the annotation's document in this.docs.
	makeSegment(item, codes) {
		if (!item || !item.isAnnotation()) return null;
		let attachment = item.parentItem;
		if (!attachment || attachment.deleted) return null;
		let top = attachment.parentItem || attachment;
		if (top.deleted) return null;

		if (!this.docs.has(top.id)) {
			this.docs.set(top.id, { title: this.docTitle(attachment) });
		}
		return {
			id: item.id,
			key: item.key,
			item,
			attachmentID: attachment.id,
			topID: top.id,
			type: item.annotationType,
			text: item.annotationText || "",
			comment: item.annotationComment || "",
			page: item.annotationPageLabel || "",
			color: (item.annotationColor || "#ffd400").toLowerCase(),
			sortIndex: item.annotationSortIndex || "",
			dateAdded: item.dateAdded || "",
			codes: codes.sort(this.collator.compare)
		};
	},

	// Annotations of the library without any code, for the "Uncoded
	// annotations" view. Only loaded while that view is shown.
	async loadUncoded() {
		let library = Zotero.Libraries.get(this.libraryID);
		await library.waitForDataLoad("item");
		let prefix = this.qda.prefix.toLowerCase();
		let sql = "SELECT IA.itemID AS annID FROM itemAnnotations IA "
			+ "JOIN items I ON I.itemID = IA.itemID "
			+ "WHERE I.libraryID = ? "
			+ "AND IA.itemID NOT IN (SELECT itemID FROM deletedItems) "
			+ "AND NOT EXISTS (SELECT 1 FROM itemTags IT JOIN tags T ON T.tagID = IT.tagID "
			+ "WHERE IT.itemID = IA.itemID AND length(T.name) > ? AND substr(LOWER(T.name), 1, ?) = ?)";
		let ids = await Zotero.DB.columnQueryAsync(sql,
			[this.libraryID, prefix.length, prefix.length, prefix]);
		let segments = [];
		for (let id of ids || []) {
			let item = Zotero.Items.get(id);
			// Other people's annotations in group libraries can't be coded
			if (!item || (library.editable && !item.isEditable())) continue;
			// The SQL compares the prefix in ASCII lower case only
			if (item.getTags().some(t => this.qda.isCode(t.tag))) continue;
			let segment = this.makeSegment(item, []);
			if (segment) segments.push(segment);
		}
		this.uncodedSegments = segments;
		this.uncodedScope = this.segmentsInScope(segments);
	},

	// Uncoded annotations within the scope and the active documents
	uncodedInView() {
		let list = this.uncodedScope || [];
		return this.activeDocs.size ? list.filter(s => this.activeDocs.has(s.topID)) : list;
	},

	segmentsInScope(list = this.allSegments) {
		if (this.scope == "library") {
			return list;
		}
		if (this.scope.startsWith("doc:")) {
			let attachmentID = parseInt(this.scope.slice(4));
			return list.filter(s => s.attachmentID == attachmentID);
		}
		if (this.scope.startsWith("collection:")) {
			let collection = Zotero.Collections.get(parseInt(this.scope.slice(11)));
			if (!collection) return [];
			let ids = this.collectionItemIDs(collection);
			return list.filter(s => ids.has(s.topID) || ids.has(s.attachmentID));
		}
		return list;
	},

	// IDs of the items in a collection and its subcollections
	collectionItemIDs(collection) {
		let ids = new Set();
		let add = (c) => {
			for (let id of c.getChildItems(true)) ids.add(id);
			for (let sub of c.getChildCollections()) add(sub);
		};
		add(collection);
		return ids;
	},

	// Code tree with counts: direct = segments with the code itself,
	// total = segments with the code or any subcode (each counted once).
	buildTree() {
		let codes = new Set(this.qda.allCodes(this.libraryID));
		for (let segment of this.segments) {
			for (let code of segment.codes) codes.add(code);
		}
		let tree = this.qda.buildTree([...codes]);
		this.nodesByPath = new Map();
		this.pathsByKey = new Map();
		this.codeToPath = new Map();

		let segmentsByCode = new Map();
		for (let segment of this.segments) {
			for (let code of segment.codes) {
				if (!segmentsByCode.has(code)) segmentsByCode.set(code, new Set());
				segmentsByCode.get(code).add(segment.id);
			}
		}

		// node.path joins the display names, so it is unique regardless of case
		let walk = (node, parentPath, depth) => {
			node.path = parentPath === null ? "" : (parentPath ? parentPath + "/" : "") + node.name;
			node.foldedPath = fold(node.path);
			node.depth = depth;
			// Variants of the code that differ only in case or spacing count together
			node.direct = new Set();
			for (let code of node.codes) {
				for (let id of segmentsByCode.get(code) || []) node.direct.add(id);
				this.codeToPath.set(code, node.path);
			}
			node.total = new Set(node.direct);
			node.sorted = this.qda.sortedChildren(node);
			for (let child of node.sorted) {
				walk(child, node.path, depth + 1);
				for (let id of child.total) node.total.add(id);
			}
			if (parentPath !== null) {
				this.nodesByPath.set(node.path, node);
				this.pathsByKey.set(node.path.toLowerCase(), node.path);
			}
		};
		walk(tree, null, -1);
		this.tree = tree;
	},

	// `quiet` reloads (after an edit) keep the status line, which may hold a
	// message about that edit.
	async reload({ quiet = false } = {}) {
		if (!quiet) this.setStatus("Loading…");
		try {
			await this.loadSegments();
		}
		catch (e) {
			Zotero.logError(e);
			this.setStatus("Error loading segments: " + e);
			return;
		}
		this.segmentsByID = new Map(this.allSegments.map(s => [s.id, s]));
		// Uncoded annotations are only loaded while their view is shown
		this.uncodedSegments = null;
		this.uncodedScope = null;
		if (this.uncodedMode) {
			try {
				await this.loadUncoded();
			}
			catch (e) {
				Zotero.logError(e);
				this.setStatus("Error loading uncoded annotations: " + e);
			}
		}
		// Keep the picked codes, the picked segments and the scroll position, so
		// coding from the panel doesn't make the list jump.
		this.applyScope({ keepScroll: true });
		if (!quiet) this.setStatus("");
	},

	applyScope({ keepScroll = false } = {}) {
		this.scopeSegments = this.segmentsInScope();
		this.uncodedScope = this.uncodedSegments ? this.segmentsInScope(this.uncodedSegments) : null;
		this.$("codes-new").disabled = !Zotero.Libraries.get(this.libraryID).editable;
		let scopeDocs = new Set(this.scopeSegments.map(s => s.topID));
		for (let topID of [...this.activeDocs]) {
			if (!scopeDocs.has(topID)) this.activeDocs.delete(topID);
		}
		this.$("summary").textContent =
			`${this.scopeSegments.length} coded segment(s) in ${scopeDocs.size} document(s)`;
		this.applyActiveDocs({ keepScroll });
	},

	// Like MAXQDA's document activation: when some documents are active, the
	// code counts and the segments only come from them; with none, from all.
	applyActiveDocs({ keepScroll = false } = {}) {
		this.segments = this.activeDocs.size
			? this.scopeSegments.filter(s => this.activeDocs.has(s.topID))
			: this.scopeSegments;
		this.buildTree();
		// Picked and open codes are kept when only their case changed (e.g. after
		// a rename or merge); picked codes that are gone are dropped.
		this.selectedPaths = new Set([...this.selectedPaths]
			.map(path => this.canonicalPath(path))
			.filter(Boolean));
		this.excludedPaths = new Set([...this.excludedPaths]
			.map(path => this.canonicalPath(path))
			.filter(path => path && !this.selectedPaths.has(path)));
		this.expanded = new Set([...this.expanded].map(path => this.canonicalPath(path) || path));
		this.renderDocs();
		this.renderTree();
		this.renderSegments({ keepScroll });
	},

	setActiveDocs(topIDs) {
		this.activeDocs = new Set(topIDs);
		this.applyActiveDocs();
	},

	toggleDoc(topID) {
		let ids = new Set(this.activeDocs);
		if (ids.has(topID)) ids.delete(topID);
		else ids.add(topID);
		this.setActiveDocs(ids);
	},

	// ---------- Documents ----------

	// Documents of the current scope that have coded segments
	scopeDocs() {
		let docs = new Map();
		for (let segment of this.scopeSegments) {
			let doc = docs.get(segment.topID);
			if (!doc) {
				doc = {
					topID: segment.topID,
					attachmentID: segment.attachmentID,
					title: this.docs.get(segment.topID).title,
					count: 0
				};
				docs.set(segment.topID, doc);
			}
			doc.count++;
		}
		return [...docs.values()].sort((a, b) => this.collator.compare(a.title, b.title));
	},

	visibleDocs() {
		let docs = this.scopeDocs();
		if (!this.docFilterText) return docs;
		return docs.filter(d => fold(d.title).includes(this.docFilterText));
	},

	renderDocs() {
		let container = this.$("doc-list");
		let scrollTop = container.scrollTop;
		container.replaceChildren();
		let all = this.scopeDocs();
		let docs = this.visibleDocs();
		let active = this.activeDocs.size;
		container.classList.toggle("filtering", active > 0);

		let info = this.$("docs-info");
		info.textContent = active ? `${active} of ${all.length} active` : `${all.length}`;
		info.classList.toggle("active", active > 0);
		info.title = active
			? "Only segments from the active documents are counted and listed"
			: "No document is active, so segments from all of them are shown";
		this.$("docs-none").disabled = !active;
		this.$("docs-all").disabled = !docs.some(d => !this.activeDocs.has(d.topID));

		if (!docs.length) {
			container.append(h("div", {
				className: "empty-state small",
				text: all.length ? "No document matches the filter." : "No coded documents in this scope."
			}));
			return;
		}
		for (let doc of docs) {
			let isActive = this.activeDocs.has(doc.topID);
			let checkbox = h("input", { type: "checkbox", title: "Activate this document" });
			checkbox.checked = isActive;
			checkbox.addEventListener("click", (event) => {
				event.stopPropagation();
				this.toggleDoc(doc.topID);
			});
			let row = h("div", {
					className: "doc-row" + (isActive ? " active" : ""),
					title: doc.title + "\nClick: activate or deactivate · Double-click: open the document"
				},
				checkbox,
				h("span", { className: "doc-name", text: doc.title }),
				h("span", { className: "node-count", text: String(doc.count) })
			);
			row.addEventListener("click", (event) => {
				// The second click of a double-click undoes the first one
				if (event.detail > 1) return;
				this.toggleDoc(doc.topID);
			});
			row.addEventListener("dblclick", () => {
				this.toggleDoc(doc.topID);
				let win = Zotero.getMainWindow();
				win?.ZoteroPane.viewAttachment(doc.attachmentID);
				win?.focus();
			});
			container.append(row);
		}
		container.scrollTop = scrollTop;
	},

	onNotify(event, type, ids, extraData) {
		let relevant = false;
		if (type == "collection") {
			this.fillScopeMenu();
			relevant = this.scope.startsWith("collection:");
		}
		else if (this.qda._batchDepth) {
			// A rename is running; renameNode() reloads the panel when it ends
			return;
		}
		else if (type == "item-tag") {
			relevant = ids.some(id => {
				let data = extraData && extraData[id];
				return !data || !data.tag || this.qda.isCode(data.tag);
			});
		}
		else if (type == "item") {
			relevant = ids.some((id) => {
				if (this.segmentsByID.has(id)) return true;
				let item = Zotero.Items.get(id);
				return !item || item.isAnnotation();
			});
		}
		if (!relevant) return;
		if (this.reloadTimer) clearTimeout(this.reloadTimer);
		this.reloadTimer = setTimeout(() => {
			this.reloadTimer = null;
			this.reload({ quiet: true });
		}, 600);
	},

	// ---------- Tree ----------

	nodeVisible(node) {
		if (this.$("hide-empty").checked && !node.total.size) return false;
		if (!this.filterText) return true;
		if (node.foldedPath.includes(this.filterText)) return true;
		return node.sorted.some(child => this.nodeVisible(child));
	},

	// Whether a branch shows its subcodes (filtering opens every branch)
	nodeOpen(node) {
		return node.sorted.length > 0 && (this.expanded.has(node.path) || !!this.filterText);
	},

	// The nodes shown in the code tree, in tree order (the matrices' rows)
	visibleNodes() {
		let list = [];
		let walk = (node) => {
			if (!this.nodeVisible(node)) return;
			list.push(node);
			if (this.nodeOpen(node)) {
				for (let child of node.sorted) walk(child);
			}
		};
		for (let node of (this.tree ? this.tree.sorted : [])) walk(node);
		return list;
	},

	// Every node of the tree in tree order, open or not
	allNodesInOrder() {
		let list = [];
		let walk = (node) => {
			list.push(node);
			for (let child of node.sorted) walk(child);
		};
		for (let node of (this.tree ? this.tree.sorted : [])) walk(node);
		return list;
	},

	renderTree() {
		// The matrices follow the tree's filter, hidden codes and open branches
		if (this.viewMode != "segments") this.renderMatrixSoon();
		let container = this.$("code-tree");
		let scrollTop = container.scrollTop;
		container.replaceChildren();
		// Shown only while a subcode is dragged, over the top of the tree: drop
		// there to move it to the top level
		container.append(h("div", { className: "root-drop-zone", text: "Drop here to move to the top level" }));
		container.append(this.uncodedRow());
		if (!this.tree || !this.tree.sorted.length) {
			container.append(h("div", { className: "empty-state", text: "No codes found." }));
			return;
		}
		let editable = Zotero.Libraries.get(this.libraryID).editable;
		let pinned = this.qda.pinnedCodes(this.libraryID);
		for (let node of this.visibleNodes()) {
			let hasChildren = node.sorted.length > 0;
			let open = this.nodeOpen(node);
			let excluded = this.excludedPaths.has(node.path);
			let classes = ["node-row"];
			if (this.selectedPaths.has(node.path)) classes.push("selected");
			if (excluded) classes.push("excluded");
			if (!node.total.size) classes.push("empty");
			if (!node.code) classes.push("virtual");

			let twisty = h("span", { className: "twisty", text: hasChildren ? (open ? "▾" : "▸") : "" });
			twisty.addEventListener("click", (event) => {
				event.stopPropagation();
				if (!hasChildren) return;
				if (this.expanded.has(node.path)) this.expanded.delete(node.path);
				else this.expanded.add(node.path);
				this.renderTree();
			});

			let tooltip = node.code
				? `${node.direct.size} segment(s) with this code` + (hasChildren ? `, ${node.total.size} including subcodes` : "")
				: `${node.total.size} segment(s) in subcodes`;
			let meta = node.code ? this.qda.getCodeMeta(this.libraryID, node.code) : null;
			let memoIcon = null;
			if (meta && meta.memo) {
				tooltip += "\nMemo: " + this.memoPreview(meta.memo);
				memoIcon = h("span", { className: "memo-icon", text: "✎", title: "Code memo: " + this.memoPreview(meta.memo) + "\nClick to edit" });
				memoIcon.addEventListener("click", (event) => {
					event.stopPropagation();
					this.openMetaEditor(node);
				});
				memoIcon.addEventListener("dblclick", event => event.stopPropagation());
			}
			let slot = node.code ? this.pinSlot(pinned, node) : 0;
			let pinMark = slot
				? h("span", {
					className: "pin-mark",
					text: "★",
					title: `Pinned in quick-code slot ${slot}: ${this.qda.quickShortcutLabel(slot)} in the reader, `
						+ `Alt+${slot} in the code picker`
				})
				: null;
			if (slot) tooltip += `\nPinned: quick-code slot ${slot}`;
			let row = h("div", {
					className: classes.join(" "),
					title: tooltip + (excluded ? "\nExcluded: its segments are left out of the list" : "")
						+ "\nClick: show segments · Ctrl+click: add · Alt+click: exclude",
					"data-path": node.path,
					style: `padding-left: ${node.depth * 16 + 4}px`
				},
				twisty,
				excluded ? h("span", { className: "exclude-mark", text: "−" }) : null,
				meta && meta.color ? this.codeDot(meta.color) : null,
				h("span", { className: "node-name", text: node.name }),
				pinMark,
				memoIcon,
				h("span", { className: "node-count", text: String(node.total.size) })
			);
			if (editable) {
				row.setAttribute("draggable", "true");
				row.addEventListener("dragstart", event => this.onTreeDragStart(event, node));
			}
			row.addEventListener("click", (event) => {
				if (event.altKey) {
					this.toggleExclude(node.path);
					return;
				}
				this.selectNode(node.path, { toggle: event.ctrlKey || event.metaKey || event.shiftKey });
			});
			row.addEventListener("contextmenu", (event) => {
				event.preventDefault();
				this.showCodeMenu(node, event.screenX, event.screenY);
			});
			row.addEventListener("dblclick", () => {
				if (!hasChildren) return;
				if (this.expanded.has(node.path)) this.expanded.delete(node.path);
				else this.expanded.add(node.path);
				this.renderTree();
			});
			container.append(row);
		}
		container.scrollTop = scrollTop;
	},

	// The "Uncoded annotations" entry at the top of the code tree
	uncodedRow() {
		let count = this.uncodedScope ? this.uncodedInView().length : null;
		let row = h("div", {
				className: "node-row uncoded-row" + (this.uncodedMode ? " selected" : ""),
				title: "Annotations in the current scope and active documents that have no code yet.\n"
					+ "Click to list them, then select them and right-click to code them."
			},
			h("span", { className: "twisty", text: "∅" }),
			h("span", { className: "node-name", text: "Uncoded annotations" }),
			count === null ? null : h("span", { className: "node-count", text: String(count) })
		);
		row.addEventListener("click", () => this.showUncoded());
		return row;
	},

	async showUncoded() {
		this.uncodedMode = true;
		this.selectedPaths = new Set();
		this.excludedPaths = new Set();
		this.renderTree();
		this.renderSegments();
		if (this.uncodedSegments) return;
		try {
			await this.loadUncoded();
		}
		catch (e) {
			Zotero.logError(e);
			this.setStatus("Error loading uncoded annotations: " + e);
			return;
		}
		if (!this.uncodedMode) return;
		this.renderTree();
		this.renderSegments();
	},

	// Plain click picks only this code (and clears the exclusions); with
	// `toggle` (Ctrl+click) the code is added to or removed from the picked
	// codes, which combine with OR or AND.
	selectNode(path, { reveal = false, toggle = false } = {}) {
		this.uncodedMode = false;
		// Where the arrow keys move from
		this.treeCursor = path;
		if (toggle) {
			if (this.selectedPaths.has(path)) this.selectedPaths.delete(path);
			else this.selectedPaths.add(path);
			this.excludedPaths.delete(path);
		}
		else {
			this.selectedPaths = new Set([path]);
			this.excludedPaths = new Set();
		}
		if (reveal) {
			let parts = path.split("/");
			for (let i = 1; i < parts.length; i++) {
				this.expanded.add(parts.slice(0, i).join("/"));
			}
		}
		this.renderTree();
		this.renderSegments();
		if (reveal) {
			let row = [...document.querySelectorAll("#code-tree .node-row.selected")]
				.find(el => el.dataset.path == path);
			row?.scrollIntoView({ block: "nearest" });
		}
	},

	// Alt+click: leave this code's segments out of the list (NOT), or stop it
	toggleExclude(path) {
		this.uncodedMode = false;
		if (this.excludedPaths.has(path)) {
			this.excludedPaths.delete(path);
		}
		else {
			this.excludedPaths.add(path);
			this.selectedPaths.delete(path);
		}
		this.renderTree();
		this.renderSegments();
	},

	clearQuery() {
		this.uncodedMode = false;
		this.selectedPaths = new Set();
		this.excludedPaths = new Set();
		this.renderTree();
		this.renderSegments();
	},

	expandAll() {
		for (let [path, node] of this.nodesByPath) {
			if (node.sorted.length) this.expanded.add(path);
		}
		this.renderTree();
	},

	collapseAll() {
		this.expanded.clear();
		this.renderTree();
	},

	// ---------- Keyboard in the code tree ----------

	// ↑↓ move the selection through the visible codes; → opens a branch (or
	// goes to its first subcode); ← closes it (or goes to the parent code)
	onTreeKey(event) {
		if (event.target !== this.$("code-tree")) return;
		if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
		let key = event.key;
		if (!["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight"].includes(key)) return;
		event.preventDefault();
		let nodes = this.visibleNodes();
		if (!nodes.length) return;
		let current = this.treeCursorNode(nodes);
		if (!current) {
			this.selectTreeRow(nodes[0].path);
			return;
		}
		let index = nodes.indexOf(current);
		if (key == "ArrowDown") {
			if (index < nodes.length - 1) this.selectTreeRow(nodes[index + 1].path);
		}
		else if (key == "ArrowUp") {
			if (index > 0) this.selectTreeRow(nodes[index - 1].path);
		}
		else if (key == "ArrowRight") {
			if (!current.sorted.length) return;
			if (!this.nodeOpen(current)) {
				this.expanded.add(current.path);
				this.renderTree();
				this.scrollTreeRowIntoView(current.path);
			}
			else {
				let child = current.sorted.find(n => this.nodeVisible(n));
				if (child) this.selectTreeRow(child.path);
			}
		}
		else {
			if (this.nodeOpen(current) && this.expanded.has(current.path)) {
				this.expanded.delete(current.path);
				this.renderTree();
				this.scrollTreeRowIntoView(current.path);
				return;
			}
			let separator = this.qda.HIERARCHY_SEPARATOR;
			let parentPath = current.path.split(separator).slice(0, -1).join(separator);
			if (parentPath && this.nodesByPath.has(parentPath)) {
				this.selectTreeRow(parentPath);
			}
		}
	},

	// The node the keyboard moves from: the last code picked, if still picked
	// and visible, else the first picked one that is visible
	treeCursorNode(nodes) {
		let visible = new Set(nodes);
		let cursor = this.treeCursor && this.nodesByPath.get(this.treeCursor);
		if (cursor && visible.has(cursor) && this.selectedPaths.has(cursor.path)) return cursor;
		return nodes.find(n => this.selectedPaths.has(n.path)) || null;
	},

	selectTreeRow(path) {
		this.selectNode(path);
		this.scrollTreeRowIntoView(path);
	},

	scrollTreeRowIntoView(path) {
		let row = [...document.querySelectorAll("#code-tree .node-row[data-path]")]
			.find(el => el.dataset.path == path);
		row?.scrollIntoView({ block: "nearest" });
	},

	// ---------- Drag and drop in the code tree ----------

	DRAG_TYPE: "application/x-qdacodes-path",

	onTreeDragStart(event, node) {
		if (!Zotero.Libraries.get(this.libraryID).editable) {
			event.preventDefault();
			return;
		}
		this._drag = { path: node.path };
		event.dataTransfer.setData(this.DRAG_TYPE, node.path);
		event.dataTransfer.setData("text/plain", this.nodeLabel(node));
		event.dataTransfer.effectAllowed = "move";
		let tree = this.$("code-tree");
		tree.classList.add("dragging");
		// The top-level drop zone only makes sense for subcodes
		tree.classList.toggle("dragging-nested", node.depth > 0);
	},

	endTreeDrag() {
		this._drag = null;
		this.setDropTarget(null);
		let tree = this.$("code-tree");
		tree.classList.remove("dragging", "dragging-nested");
	},

	setDropTarget(el) {
		if (this._dropTarget && this._dropTarget !== el) {
			this._dropTarget.classList.remove("drop-target");
		}
		this._dropTarget = el;
		if (el) el.classList.add("drop-target");
	},

	// Where a drag over `eventTarget` would drop: { node } for a code row,
	// { root: true } for the top level, or null when it can't drop there
	dropTargetFor(eventTarget) {
		let source = this._drag && this.nodesByPath.get(this._drag.path);
		if (!source) return null;
		let row = eventTarget.closest && eventTarget.closest(".node-row[data-path]");
		if (row) {
			let target = this.nodesByPath.get(row.dataset.path);
			if (!target || !this.canDropOn(source, target)) return null;
			return { node: target, el: row };
		}
		// The top-level zone, or empty space in the tree
		if (source.depth == 0) return null;
		let zone = this.$("code-tree").querySelector(".root-drop-zone");
		return { root: true, el: zone };
	},

	// Whether `source` can be moved under or merged into `target`: never
	// onto itself or into its own subtree, and not onto its own parent
	// unless that parent is a code to merge into
	canDropOn(source, target) {
		let separator = this.qda.HIERARCHY_SEPARATOR;
		let s = source.path.toLowerCase();
		let t = target.path.toLowerCase();
		if (t == s || t.startsWith(s + separator)) return false;
		let parent = s.split(separator).slice(0, -1).join(separator);
		return t != parent || !!target.code;
	},

	onTreeDragOver(event) {
		if (!this._drag || !Array.from(event.dataTransfer.types || []).includes(this.DRAG_TYPE)) return;
		let drop = this.dropTargetFor(event.target);
		if (!drop) {
			this.setDropTarget(null);
			event.dataTransfer.dropEffect = "none";
			return;
		}
		event.preventDefault();
		event.dataTransfer.dropEffect = "move";
		this.setDropTarget(drop.el || null);
	},

	onTreeDrop(event) {
		if (!this._drag) return;
		event.preventDefault();
		let sourcePath = this._drag.path;
		let drop = this.dropTargetFor(event.target);
		this.endTreeDrag();
		if (!drop) return;
		let targetPath = drop.node ? drop.node.path : null;
		// The dialog opens once the drop has finished
		setTimeout(() => this.dropNode(sourcePath, targetPath), 0);
	},

	// A code dropped on another code (`targetPath`) or on the top level (null):
	// asks whether to move it there as a subcode or merge it into the target
	async dropNode(sourcePath, targetPath) {
		if (!Zotero.Libraries.get(this.libraryID).editable) return;
		let separator = this.qda.HIERARCHY_SEPARATOR;
		let source = this.nodesByPath.get(sourcePath);
		let target = targetPath === null ? null : this.nodesByPath.get(targetPath);
		if (!source || (targetPath !== null && !target)) return;
		let nodes = this.subtreeNodes(source);
		let codes = nodes.flatMap(n => n.codes);
		if (!codes.length) return;
		let annotations = this.annotationCount(codes);
		let subcodes = nodes.filter(n => n.code && n != source).length;
		let label = this.nodeLabel(source);
		let withSubcodes = subcodes ? `, with its ${subcodes} subcode(s)` : "";

		let actions = [];
		let movePath = target ? target.path + separator + source.name : source.name;
		if (movePath.toLowerCase() != source.path.toLowerCase()) {
			let plan = this.planMove(source, movePath);
			if (plan.renames.length) {
				actions.push({ kind: "move", path: movePath, plan });
			}
		}
		if (target && target.code && this.canDropOn(source, target)) {
			let plan = this.planMove(source, target.path);
			if (plan.renames.length) {
				actions.push({ kind: "merge", path: target.path, plan });
			}
		}
		if (!actions.length) return;

		let moveLabel = movePath.split(separator).join(" › ");
		let targetLabel = target ? this.nodeLabel(target) : "";
		let lines = [];
		let move = actions.find(a => a.kind == "move");
		let merge = actions.find(a => a.kind == "merge");
		if (move) {
			lines.push((target ? "• Move as subcode: " : "• Move to the top level: ")
				+ `“${label}”${withSubcodes} becomes “${moveLabel}”.`
				+ (move.plan.merges.length
					? ` ${move.plan.merges.length} code(s) with that name already exist there and will be merged.`
					: ""));
		}
		if (merge) {
			lines.push(`• Merge into “${targetLabel}”: its annotations get “${targetLabel}” instead`
				+ (subcodes ? `, its subcodes move under it` : "")
				+ `, and “${label}” no longer exists.`);
		}
		let message = `“${label}”${withSubcodes} was dropped `
			+ (target ? `on “${targetLabel}”.` : "on the top level.")
			+ `\n\n${lines.join("\n")}`
			+ `\n\n${annotations} annotation(s) in the whole library will change. This can't be undone.`;

		let prompt = Services.prompt;
		let actionLabel = a => (a.kind == "move"
			? (target ? "Move as subcode" : "Move to top level")
			: `Merge into “${target.name}”`);
		// Cancel is the second button: the default, and what Esc and closing give
		let flags = prompt.BUTTON_POS_0 * prompt.BUTTON_TITLE_IS_STRING
			+ prompt.BUTTON_POS_1 * prompt.BUTTON_TITLE_CANCEL
			+ prompt.BUTTON_POS_1_DEFAULT;
		if (actions.length > 1) {
			flags += prompt.BUTTON_POS_2 * prompt.BUTTON_TITLE_IS_STRING;
		}
		let title = target ? "Move or merge code" : "Move code";
		let button = prompt.confirmEx(window, title, message, flags,
			actionLabel(actions[0]), null, actions[1] ? actionLabel(actions[1]) : null, null, {});
		let action = button == 0 ? actions[0] : button == 2 ? actions[1] : null;
		if (!action) return;

		if (action.kind == "move") {
			this.setStatus("Moving…");
			let skipped = await this.executeMove(source, action.path, action.plan.renames, "Error moving the code: ");
			if (skipped === null) return;
			let path = this.canonicalPath(action.path);
			if (path) this.selectNode(path, { reveal: true });
			this.setStatus(`Code “${label}” moved to “${moveLabel}” (${annotations} annotation(s)).`
				+ (skipped ? ` ${skipped} item(s) you can't edit kept the old code.` : ""));
		}
		else {
			this.setStatus("Merging…");
			let skipped = await this.executeMove(source, action.path, action.plan.renames, "Error merging the code: ");
			if (skipped === null) return;
			let path = this.canonicalPath(action.path);
			if (path) this.selectNode(path, { reveal: true });
			this.setStatus(`Code “${label}” merged into “${targetLabel}” (${annotations} annotation(s)).`
				+ (skipped ? ` ${skipped} item(s) you can't edit kept the old code.` : ""));
		}
	},

	// ---------- Right-click menu on codes ----------

	showCodeMenu(node, screenX, screenY) {
		let popup = this.$("code-menu");
		popup.replaceChildren();
		let add = (label, onCommand, attrs = {}) => {
			let menuitem = document.createXULElement("menuitem");
			menuitem.setAttribute("label", label);
			for (let [key, value] of Object.entries(attrs)) menuitem.setAttribute(key, value);
			menuitem.addEventListener("command", onCommand);
			popup.appendChild(menuitem);
		};
		let separator = () => popup.appendChild(document.createXULElement("menuseparator"));
		let editable = Zotero.Libraries.get(this.libraryID).editable;
		let disabled = editable ? {} : { disabled: "true" };
		// Prompts open after the menu has closed
		add("New subcode…", () => setTimeout(() => this.createCode(node.path), 0), disabled);
		add("Rename code…", () => setTimeout(() => this.renameNode(node), 0),
			Object.assign({ acceltext: "F2" }, disabled));
		add("Merge into…", () => setTimeout(() => this.mergeNode(node), 0), disabled);
		add("Delete code…", () => setTimeout(() => this.deleteNode(node), 0), disabled);
		separator();
		// Memos and colors belong to codes, not to the virtual levels above them
		add("Code memo & color…", () => setTimeout(() => this.openMetaEditor(node), 0),
			node.code ? {} : { disabled: "true" });
		let colorMenu = document.createXULElement("menu");
		colorMenu.setAttribute("label", "Set color");
		if (!node.code || !editable) colorMenu.setAttribute("disabled", "true");
		let colorPopup = document.createXULElement("menupopup");
		let current = node.code ? this.qda.getCodeMeta(this.libraryID, node.code).color : null;
		for (let { value, name } of [{ value: null, name: "No color" }, ...this.qda.CODE_COLORS]) {
			let item = document.createXULElement("menuitem");
			item.setAttribute("label", name);
			if (value) {
				item.className = "menuitem-iconic";
				item.setAttribute("image", this.swatchImage(value));
			}
			if (value == current) item.setAttribute("acceltext", "✓");
			item.addEventListener("command", () => this.setNodeColor(node, value));
			colorPopup.appendChild(item);
		}
		// The branch's color on every code below it, in one step
		let subcodes = this.subtreeNodes(node).filter(n => n.code && n != node);
		if (subcodes.length) {
			colorPopup.appendChild(document.createXULElement("menuseparator"));
			let apply = document.createXULElement("menuitem");
			apply.setAttribute("label", `Apply color to subcodes (${subcodes.length})`);
			if (current) {
				apply.className = "menuitem-iconic";
				apply.setAttribute("image", this.swatchImage(current));
			}
			else {
				apply.setAttribute("disabled", "true");
				apply.setAttribute("tooltiptext", "Give this code a color first");
			}
			apply.addEventListener("command", () => this.applyColorToSubcodes(node));
			colorPopup.appendChild(apply);
		}
		colorMenu.appendChild(colorPopup);
		popup.appendChild(colorMenu);
		if (node.code) {
			let slot = this.pinSlot(this.qda.pinnedCodes(this.libraryID), node);
			if (slot) {
				add("Unpin", () => this.toggleNodePin(node), { acceltext: `★ ${slot}` });
			}
			else {
				let full = this.qda.pinnedCodes(this.libraryID).length >= this.qda.MAX_PINNED;
				add(full ? `Pin for quick coding (all ${this.qda.MAX_PINNED} slots used)` : "Pin for quick coding",
					() => this.toggleNodePin(node), full ? { disabled: "true" } : {});
			}
		}
		separator();
		if (this.excludedPaths.has(node.path)) {
			add("Stop excluding", () => this.toggleExclude(node.path), { acceltext: "Alt+click" });
		}
		else {
			add("Exclude from query", () => this.toggleExclude(node.path), { acceltext: "Alt+click" });
		}
		separator();
		if (node.sorted.length) {
			add("Expand subcodes", () => {
				for (let [path, n] of this.nodesByPath) {
					if (n.sorted.length && (path == node.path || path.startsWith(node.path + "/"))) {
						this.expanded.add(path);
					}
				}
				this.renderTree();
			});
		}
		add("Expand all", () => this.expandAll());
		add("Collapse all", () => this.collapseAll());
		popup.openPopupAtScreen(screenX, screenY, true);
	},

	// The node and every node below it
	subtreeNodes(node) {
		let separator = this.qda.HIERARCHY_SEPARATOR;
		return [...this.nodesByPath.values()]
			.filter(n => n.path == node.path || n.path.startsWith(node.path + separator));
	},

	// A path typed by the user: without the prefix, "›" read as "/", and no
	// empty levels. Returns "" when nothing is left.
	normalizePath(text) {
		let separator = this.qda.HIERARCHY_SEPARATOR;
		let path = String(text || "").trim();
		let prefix = this.qda.prefix;
		if (path.toLowerCase().startsWith(prefix.toLowerCase())) {
			path = path.slice(prefix.length);
		}
		return path.replace(/\s*›\s*/g, separator)
			.split(separator).map(p => p.trim()).filter(Boolean).join(separator);
	},

	// Creates a code in the codebook (under `parentPath` for a subcode), then
	// picks it in the tree.
	async createCode(parentPath = "") {
		if (!Zotero.Libraries.get(this.libraryID).editable) return;
		let separator = this.qda.HIERARCHY_SEPARATOR;
		let title = parentPath ? "New subcode" : "New code";
		let message = (parentPath
				? `New subcode under “${parentPath.split("/").join(" › ")}”.\n\n`
				: "Name of the new code.\n\n")
			+ `Use “${separator}” for levels (for example “theme${separator}subtheme”). `
			+ "The code is added to the codebook, ready to apply to annotations.";
		let input = { value: parentPath ? parentPath + separator : "" };
		let ok = Services.prompt.prompt(window, title, message, input, null, { value: false });
		if (!ok) return;
		let code = this.qda.makeCode(this.libraryID, this.normalizePath(input.value));
		if (!code) return;
		let existed = this.qda.allCodes(this.libraryID).includes(code);
		if (!existed) {
			this.qda.rememberCodes(this.libraryID, [code]);
		}
		// A new code has no segments yet
		let hideEmpty = this.$("hide-empty");
		let unhid = !existed && hideEmpty.checked;
		if (unhid) hideEmpty.checked = false;
		this.applyActiveDocs({ keepScroll: true });
		let path = this.pathForCode(code);
		if (path) {
			this.selectNode(path, { reveal: true });
		}
		let label = this.qda.codePathLabel(code);
		this.setStatus(existed
			? `The code “${label}” already exists.`
			: `Code “${label}” created.` + (unhid ? " Codes without segments are shown again." : ""));
	},

	// Moves `node` and its subtree to `newPath` on every annotation of the
	// library (a rename; when codes already exist there, a merge). Returns the
	// list of [oldCode, newCode] renames and the existing codes merged into.
	planMove(node, newPath) {
		let separator = this.qda.HIERARCHY_SEPARATOR;
		// Every code in the branch, with its variants in other case or spacing
		let codes = this.subtreeNodes(node).flatMap(n => n.codes);
		let codeSet = new Set(codes);
		// Existing codes, to merge into them (whatever their case or spacing)
		let existing = new Map();
		for (let code of this.qda.allCodes(this.libraryID)) {
			if (!codeSet.has(code)) existing.set(this.qda.codeKey(code), code);
		}
		// The levels below the moved code, taken from each code's own parts
		// (not by slicing its tag name, which may differ in case or spacing)
		let levels = node.depth + 1;
		let targets = new Map(); // codeKey -> new code, so variants end up as one
		let renames = [];
		let merges = [];
		for (let code of codes) {
			let rest = this.qda.codeParts(code).slice(levels);
			let target = this.qda.codeWithPath(code, [newPath, ...rest].join(separator));
			let key = this.qda.codeKey(target);
			let match = existing.get(key);
			if (match) {
				target = match;
				if (!merges.includes(match)) merges.push(match);
			}
			else if (targets.has(key)) {
				target = targets.get(key);
			}
			targets.set(key, target);
			if (target != code) renames.push([code, target]);
		}
		return { renames, merges };
	},

	// Runs the renames of planMove(), keeping the moved branch picked, excluded
	// and open. Returns the number of items left unchanged, or null on error.
	async executeMove(node, newPath, renames, errorLabel) {
		let separator = this.qda.HIERARCHY_SEPARATOR;
		let skipped = 0;
		try {
			skipped = await this.qda.renameCodes(this.libraryID, renames);
		}
		catch (e) {
			Zotero.logError(e);
			await this.reload({ quiet: true });
			this.setStatus(errorLabel + e);
			return null;
		}
		// Tree paths join node names, so slicing them by levels is safe
		let levels = node.depth + 1;
		let inSubtree = path => path == node.path || path.startsWith(node.path + separator);
		let movePath = path => (inSubtree(path)
			? [newPath, ...path.split(separator).slice(levels)].join(separator)
			: path);
		this.selectedPaths = new Set([...this.selectedPaths].map(movePath));
		this.excludedPaths = new Set([...this.excludedPaths].map(movePath));
		this.expanded = new Set([...this.expanded].map(movePath));
		let parts = newPath.split(separator);
		for (let i = 1; i < parts.length; i++) {
			this.expanded.add(parts.slice(0, i).join(separator));
		}
		await this.reload({ quiet: true });
		return skipped;
	},

	// Annotations of the whole library with any of `codes`
	annotationCount(codes) {
		let codeSet = new Set(codes);
		return this.allSegments.filter(s => s.codes.some(c => codeSet.has(c))).length;
	},

	// Renames a code (and its subcodes, which move along with it) on every
	// annotation of the library. A "/" in the new name changes the level.
	async renameNode(node) {
		if (!Zotero.Libraries.get(this.libraryID).editable) return;
		let separator = this.qda.HIERARCHY_SEPARATOR;
		let nodes = this.subtreeNodes(node);
		let codes = nodes.flatMap(n => n.codes);
		if (!codes.length) return;
		let annotations = this.annotationCount(codes);
		let subcodes = nodes.filter(n => n.code && n != node).length;
		let message = `New name for “${this.nodeLabel(node)}”.\n\n`
			+ `Use “${separator}” for levels (for example “theme${separator}subtheme”).`
			+ (subcodes ? ` Its ${subcodes} subcode(s) move along with it.` : "")
			+ `\nThe code is renamed on ${annotations} annotation(s) in the whole library.`;
		let input = { value: node.path };
		let ok = Services.prompt.prompt(window, "Rename code", message, input, null, { value: false });
		if (!ok) return;
		let newPath = this.normalizePath(input.value);
		if (!newPath || newPath == node.path) return;
		if (newPath.toLowerCase().startsWith(node.path.toLowerCase() + separator)) {
			Services.prompt.alert(window, "Rename code", "A code can't be moved inside itself.");
			return;
		}

		let { renames, merges } = this.planMove(node, newPath);
		if (!renames.length) return;
		if (merges.length) {
			let list = merges.map(c => "• " + this.qda.codePathLabel(c)).join("\n");
			let merge = Services.prompt.confirm(window, "Merge codes",
				`These codes already exist, and the renamed ones will be merged into them:\n\n${list}\n\nContinue?`);
			if (!merge) return;
		}

		this.setStatus("Renaming…");
		let skipped = await this.executeMove(node, newPath, renames, "Error renaming the code: ");
		if (skipped === null) return;
		this.setStatus(`Code “${this.nodeLabel(node)}” renamed to “${newPath.split(separator).join(" › ")}”`
			+ ` (${annotations} annotation(s)).`
			+ (skipped ? ` ${skipped} item(s) you can't edit kept the old name.` : ""));
	},

	// Merges a code into another existing code: its annotations get the target
	// code instead, and its subcodes move under the target.
	async mergeNode(node) {
		if (!Zotero.Libraries.get(this.libraryID).editable) return;
		let separator = this.qda.HIERARCHY_SEPARATOR;
		let nodes = this.subtreeNodes(node);
		let codes = nodes.flatMap(n => n.codes);
		if (!codes.length) return;
		let subcodes = nodes.filter(n => n.code && n != node).length;
		let label = this.nodeLabel(node);
		let message = `Merge “${label}” into which existing code?\n\n`
			+ `Type the target code's full path (for example “theme${separator}subtheme”). `
			+ `Annotations coded with “${label}” get the target code instead`
			+ (subcodes ? `, and its ${subcodes} subcode(s) move under the target.` : ".");
		let input = { value: "" };
		let ok = Services.prompt.prompt(window, "Merge code", message, input, null, { value: false });
		if (!ok) return;
		let typed = this.normalizePath(input.value);
		if (!typed) return;
		let key = typed.toLowerCase();
		let targetCode = this.qda.allCodes(this.libraryID).find(c => this.qda.codeKey(c) == key);
		let target = targetCode && this.pathForCode(targetCode);
		if (!target) {
			Services.prompt.alert(window, "Merge code",
				`There is no code “${typed.split(separator).join(" › ")}” in the codebook.`);
			return;
		}
		let lower = target.toLowerCase();
		let source = node.path.toLowerCase();
		if (lower == source || lower.startsWith(source + separator)) {
			Services.prompt.alert(window, "Merge code",
				"A code can't be merged into itself or into one of its subcodes.");
			return;
		}

		let { renames } = this.planMove(node, target);
		if (!renames.length) return;
		let annotations = this.annotationCount(codes);
		let targetLabel = target.split(separator).join(" › ");
		let confirmed = Services.prompt.confirm(window, "Merge code",
			`Merge “${label}” into “${targetLabel}”?\n\n`
			+ `${annotations} annotation(s) in the whole library will be coded with “${targetLabel}”`
			+ (subcodes ? `, and the ${subcodes} subcode(s) of “${label}” will move under it` : "")
			+ `. “${label}” will no longer exist.\n\nThis can't be undone.`);
		if (!confirmed) return;

		this.setStatus("Merging…");
		let skipped = await this.executeMove(node, target, renames, "Error merging the code: ");
		if (skipped === null) return;
		let path = this.canonicalPath(target);
		if (path) this.selectNode(path, { reveal: true });
		this.setStatus(`Code “${label}” merged into “${targetLabel}” (${annotations} annotation(s)).`
			+ (skipped ? ` ${skipped} item(s) you can't edit kept the old code.` : ""));
	},

	// Deletes a code and its subcodes from every annotation of the library and
	// from the codebook. The annotations themselves stay.
	async deleteNode(node) {
		if (!Zotero.Libraries.get(this.libraryID).editable) return;
		let separator = this.qda.HIERARCHY_SEPARATOR;
		let nodes = this.subtreeNodes(node);
		let codes = nodes.flatMap(n => n.codes);
		if (!codes.length) return;
		let annotations = this.annotationCount(codes);
		let subcodes = nodes.filter(n => n.code && n != node).length;
		let label = this.nodeLabel(node);
		let message = `Delete the code “${label}”?`
			+ (subcodes ? `\n\nIts ${subcodes} subcode(s) will also be deleted.` : "")
			+ `\n\n${subcodes ? "These codes" : "The code"} will be removed from ${annotations} annotation(s)`
			+ " in the whole library and from the codebook. The annotations themselves are kept."
			+ "\n\nThis can't be undone.";
		let prompt = Services.prompt;
		let flags = prompt.BUTTON_POS_0 * prompt.BUTTON_TITLE_IS_STRING
			+ prompt.BUTTON_POS_1 * prompt.BUTTON_TITLE_CANCEL
			+ prompt.BUTTON_POS_1_DEFAULT;
		let button = prompt.confirmEx(window, "Delete code", message, flags, "Delete", null, null, null, {});
		if (button != 0) return;

		this.setStatus("Deleting…");
		let skipped = 0;
		try {
			skipped = await this.qda.deleteCodes(this.libraryID, codes);
		}
		catch (e) {
			Zotero.logError(e);
			await this.reload({ quiet: true });
			this.setStatus("Error deleting the code: " + e);
			return;
		}
		let inSubtree = path => path == node.path || path.startsWith(node.path + separator);
		let keep = paths => new Set([...paths].filter(path => !inSubtree(path)));
		this.selectedPaths = keep(this.selectedPaths);
		this.excludedPaths = keep(this.excludedPaths);
		this.expanded = keep(this.expanded);
		await this.reload({ quiet: true });
		this.setStatus(`Code “${label}”` + (subcodes ? ` and its ${subcodes} subcode(s)` : "")
			+ ` deleted (${annotations} annotation(s)).`
			+ (skipped ? ` ${skipped} item(s) you can't edit kept the code.` : ""));
	},

	// ---------- Code memos and colors ----------

	codeDot(color) {
		return h("span", { className: "code-dot", style: `background-color: ${color}` });
	},

	// A round swatch for XUL menu items
	swatchImage(color) {
		return "data:image/svg+xml," + encodeURIComponent(
			`<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><circle cx="8" cy="8" r="6" fill="${color}"/></svg>`);
	},

	memoPreview(memo, max = 160) {
		let text = String(memo || "").replace(/\s+/g, " ").trim();
		return text.length > max ? text.slice(0, max) + "…" : text;
	},

	// Called by QDACodes when memos, colors or the codebook change (here, on
	// another computer through the sync note, or in another panel)
	onCodeMetaChanged(libraryID) {
		if (libraryID != this.libraryID || !this.tree) return;
		this.applyActiveDocs({ keepScroll: true });
		if (this.metaEdit) this.renderMetaSwatches();
	},

	setNodeColor(node, color) {
		if (!node.code) return;
		try {
			this.qda.setCodeMeta(this.libraryID, node.code, { color });
		}
		catch (e) {
			Zotero.logError(e);
			this.setStatus("Error setting the color: " + e);
			return;
		}
		this.setStatus(color
			? `Color of “${this.nodeLabel(node)}” set to ${this.qda.colorName(color).toLowerCase()}.`
			: `Color removed from “${this.nodeLabel(node)}”.`);
	},

	// Gives every code below `node` the color of `node`
	applyColorToSubcodes(node) {
		if (!node.code || !Zotero.Libraries.get(this.libraryID).editable) return;
		let color = this.qda.getCodeMeta(this.libraryID, node.code).color;
		if (!color) return;
		let codes = this.subtreeNodes(node).filter(n => n.code && n != node).map(n => n.code);
		if (!codes.length) return;
		let changed;
		try {
			changed = this.qda.setCodesColor(this.libraryID, codes, color);
		}
		catch (e) {
			Zotero.logError(e);
			this.setStatus("Error setting the color: " + e);
			return;
		}
		let colorName = this.qda.colorName(color).toLowerCase();
		this.setStatus(changed
			? `Color ${colorName} applied to ${changed} subcode(s) of “${this.nodeLabel(node)}”.`
			: `Every subcode of “${this.nodeLabel(node)}” is already ${colorName}.`);
	},

	// ---------- Pinned codes ----------

	// The quick-code slot (1–9) of a node's code among `pinned`, or 0
	pinSlot(pinned, node) {
		if (!node.code) return 0;
		let key = this.qda.codeKey(node.code);
		return pinned.findIndex(c => this.qda.codeKey(c) == key) + 1;
	},

	toggleNodePin(node) {
		if (!node.code) return;
		let pinnedNow;
		try {
			pinnedNow = this.qda.togglePin(this.libraryID, node.code);
		}
		catch (e) {
			this.setStatus(e.message || String(e));
			return;
		}
		if (pinnedNow) {
			let slot = this.pinSlot(this.qda.pinnedCodes(this.libraryID), node);
			this.setStatus(`“${this.nodeLabel(node)}” pinned in slot ${slot}: `
				+ `${this.qda.quickShortcutLabel(slot)} applies it in the reader, Alt+${slot} in the code picker.`);
		}
		else {
			this.setStatus(`“${this.nodeLabel(node)}” unpinned.`);
		}
	},

	// Called by QDACodes when the pinned codes change
	onPinsChanged(libraryID) {
		if (libraryID != this.libraryID || !this.tree) return;
		this.renderTree();
	},

	// The bar under the title with the memo of the one picked code
	renderMemoBar() {
		let bar = this.$("code-memo-bar");
		bar.replaceChildren();
		let nodes = this.selectedNodes();
		let node = !this.uncodedMode && nodes.length == 1 && !this.excludedPaths.size ? nodes[0] : null;
		let editable = Zotero.Libraries.get(this.libraryID).editable;
		let meta = node && node.code ? this.qda.getCodeMeta(this.libraryID, node.code) : null;
		if (!meta || (!meta.memo && !editable)) {
			bar.hidden = true;
			return;
		}
		bar.hidden = false;
		bar.classList.toggle("empty", !meta.memo);
		if (meta.memo) {
			bar.append(
				meta.color ? this.codeDot(meta.color) : h("span", { className: "memo-bar-icon", text: "✎" }),
				h("div", { className: "memo-bar-text", text: meta.memo, title: meta.memo })
			);
			let edit = h("button", { className: "link-button", text: editable ? "Edit" : "View", title: "Edit this code's memo and color" });
			edit.addEventListener("click", () => this.openMetaEditor(node));
			bar.append(edit);
		}
		else {
			let add = h("button", { className: "link-button", text: "+ Add memo", title: "Write a definition or notes for this code" });
			add.addEventListener("click", () => this.openMetaEditor(node));
			bar.append(add);
		}
	},

	openMetaEditor(node) {
		if (!node || !node.code) return;
		let editable = Zotero.Libraries.get(this.libraryID).editable;
		let meta = this.qda.getCodeMeta(this.libraryID, node.code);
		this.metaEdit = { code: node.code, label: this.nodeLabel(node), color: meta.color };
		this.$("meta-editor-code").textContent = this.metaEdit.label;
		let memo = this.$("meta-editor-memo");
		memo.value = meta.memo;
		memo.readOnly = !editable;
		this.$("meta-editor-save").hidden = !editable;
		this.$("meta-editor-cancel").textContent = editable ? "Cancel" : "Close";
		this.$("meta-editor-hint").textContent = editable ? "Ctrl+Enter saves · Esc cancels" : "This library is read-only.";
		this.renderMetaSwatches();
		this.$("meta-editor").hidden = false;
		memo.focus();
		memo.setSelectionRange(memo.value.length, memo.value.length);
	},

	renderMetaSwatches() {
		let container = this.$("meta-editor-colors");
		container.replaceChildren();
		let editable = Zotero.Libraries.get(this.libraryID).editable;
		for (let { value, name } of [{ value: null, name: "No color" }, ...this.qda.CODE_COLORS]) {
			let active = value == this.metaEdit.color;
			let swatch = h("button", {
				className: "meta-swatch" + (value ? "" : " none") + (active ? " active" : ""),
				title: name,
				style: value ? `background-color: ${value}` : ""
			});
			swatch.disabled = !editable;
			swatch.addEventListener("click", () => {
				this.metaEdit.color = value;
				this.renderMetaSwatches();
			});
			container.append(swatch);
		}
	},

	closeMetaEditor() {
		this.metaEdit = null;
		this.$("meta-editor").hidden = true;
		this.$("code-tree").focus({ preventScroll: true });
	},

	saveMetaEditor() {
		let edit = this.metaEdit;
		if (!edit) return;
		if (!Zotero.Libraries.get(this.libraryID).editable) {
			this.closeMetaEditor();
			return;
		}
		try {
			this.qda.setCodeMeta(this.libraryID, edit.code, { color: edit.color, memo: this.$("meta-editor-memo").value });
		}
		catch (e) {
			Zotero.logError(e);
			this.setStatus("Error saving the memo: " + e);
			return;
		}
		this.closeMetaEditor();
		this.setStatus(`Memo and color of “${edit.label}” saved.`);
	},

	pathForCode(code) {
		return this.codeToPath.get(code) || null;
	},

	// The tree path matching `path` regardless of case, or null
	canonicalPath(path) {
		return this.nodesByPath.has(path) ? path : this.pathsByKey.get(path.toLowerCase()) || null;
	},

	selectedNodes() {
		return this.nodesForPaths(this.selectedPaths);
	},

	excludedNodes() {
		return this.nodesForPaths(this.excludedPaths);
	},

	nodesForPaths(paths) {
		return [...paths]
			.map(path => this.nodesByPath.get(path))
			.filter(Boolean)
			.sort((a, b) => this.collator.compare(a.path, b.path));
	},

	nodeLabel(node) {
		return node.path.split("/").join(" › ");
	},

	codesLabel(nodes, separator = " + ") {
		return nodes.map(node => this.nodeLabel(node)).join(separator);
	},

	// The code query in words: "A + B" (OR), "A AND B", then "NOT C" for each
	// excluded code. Empty without a query.
	queryLabel(separator = " + ") {
		if (this.uncodedMode) return "Uncoded annotations";
		let nodes = this.selectedNodes();
		let excluded = this.excludedNodes();
		let label = nodes.length
			? this.codesLabel(nodes, this.matchMode == "and" ? " AND " : separator)
			: excluded.length ? "All coded segments" : "";
		for (let node of excluded) {
			label += " NOT " + this.nodeLabel(node);
		}
		return label;
	},

	hasCodeQuery() {
		return this.uncodedMode || this.selectedPaths.size > 0 || this.excludedPaths.size > 0;
	},

	// ---------- Segments ----------

	// Segments of the code query: those of the picked codes, combined with OR
	// (any of them) or AND (all of them), minus those of the excluded codes.
	// With only excluded codes, every coded segment shown minus theirs.
	selectedSegments() {
		let key = this.$("include-children").checked ? "total" : "direct";
		let nodes = this.selectedNodes();
		let excluded = this.excludedNodes();
		let ids;
		if (nodes.length) {
			if (this.matchMode == "and") {
				ids = new Set(nodes[0][key]);
				for (let node of nodes.slice(1)) {
					for (let id of [...ids]) {
						if (!node[key].has(id)) ids.delete(id);
					}
				}
			}
			else {
				ids = new Set();
				for (let node of nodes) {
					for (let id of node[key]) ids.add(id);
				}
			}
		}
		else if (excluded.length) {
			ids = new Set(this.segments.map(s => s.id));
		}
		else {
			ids = new Set();
		}
		for (let node of excluded) {
			for (let id of node[key]) ids.delete(id);
		}
		return [...ids].map(id => this.segmentsByID.get(id)).filter(Boolean);
	},

	// Zotero's annotation colors, in the order of its color picker
	COLORS: [
		["#ffd400", "Yellow"], ["#ff6666", "Red"], ["#5fb236", "Green"], ["#2ea8e5", "Blue"],
		["#a28ae5", "Purple"], ["#e56eee", "Magenta"], ["#f19837", "Orange"], ["#aaaaaa", "Gray"]
	],

	colorRank(color) {
		let index = this.COLORS.findIndex(([value]) => value == color);
		return index == -1 ? this.COLORS.length : index;
	},

	colorName(color) {
		let entry = this.COLORS.find(([value]) => value == color);
		return entry ? entry[1] : color;
	},

	compareColors(a, b) {
		return this.colorRank(a) - this.colorRank(b) || (a < b ? -1 : a > b ? 1 : 0);
	},

	sortSegments(segments) {
		let byDocument = (a, b) => {
			if (a.topID != b.topID) {
				return this.collator.compare(this.docs.get(a.topID).title, this.docs.get(b.topID).title);
			}
			if (a.attachmentID != b.attachmentID) return a.attachmentID - b.attachmentID;
			return a.sortIndex < b.sortIndex ? -1 : a.sortIndex > b.sortIndex ? 1 : 0;
		};
		// dateAdded is an SQL date ("YYYY-MM-DD hh:mm:ss"), so it sorts as text
		let byDate = (a, b) => (a.dateAdded < b.dateAdded ? -1 : a.dateAdded > b.dateAdded ? 1 : 0);
		switch (this.sortMode) {
			case "newest":
				return segments.sort((a, b) => byDate(b, a) || byDocument(a, b));
			case "oldest":
				return segments.sort((a, b) => byDate(a, b) || byDocument(a, b));
			case "color":
				return segments.sort((a, b) => this.compareColors(a.color, b.color) || byDocument(a, b));
			default:
				return segments.sort(byDocument);
		}
	},

	// Type and color filters
	matchesFilters(segment) {
		if (this.typeFilter != "all" && segment.type != this.typeFilter) return false;
		if (this.colorFilter && segment.color != this.colorFilter) return false;
		return true;
	},

	filtersActive() {
		return this.typeFilter != "all" || !!this.colorFilter;
	},

	// One button per color among `segments`: click shows only that color,
	// another click shows them all again
	renderColorFilter(segments) {
		let container = this.$("color-filter");
		container.replaceChildren();
		let colors = [...new Set(segments.map(s => s.color))];
		if (this.colorFilter && !colors.includes(this.colorFilter)) {
			colors.push(this.colorFilter);
		}
		colors.sort((a, b) => this.compareColors(a, b));
		container.hidden = colors.length < 2 && !this.colorFilter;
		container.classList.toggle("filtering", !!this.colorFilter);
		for (let color of colors) {
			let active = color == this.colorFilter;
			let swatch = h("button", {
				className: "color-swatch" + (active ? " active" : ""),
				style: `background-color: ${color}`,
				title: active
					? `Showing only ${this.colorName(color)} annotations. Click to show all colors`
					: `Show only ${this.colorName(color)} annotations`
			});
			swatch.addEventListener("click", () => {
				this.colorFilter = active ? null : color;
				this.renderSegments();
			});
			container.append(swatch);
		}
	},

	searchText(segment) {
		if (!segment._searchText) {
			segment._searchText = fold([
				segment.text,
				segment.comment,
				segment.codes.map(c => this.qda.codePathLabel(c)).join("\n"),
				this.docs.get(segment.topID).title,
				segment.page ? "p. " + segment.page : ""
			].join("\n"));
		}
		return segment._searchText;
	},

	matchesSearch(segment) {
		if (!this.search) return true;
		let text = this.searchText(segment);
		return this.search.clauses.some(clause =>
			clause.include.every(term => text.includes(term))
			&& !clause.exclude.some(term => text.includes(term)));
	},

	// Name of what is listed, for the title, the copied text and the note
	listName(separator = " + ") {
		let nodes = this.selectedNodes();
		let hasQuery = this.hasCodeQuery();
		let parts = [];
		if (this.uncodedMode || !nodes.length) {
			if (hasQuery) parts.push(this.queryLabel(separator));
		}
		else {
			let single = nodes.length == 1 && !this.excludedPaths.size;
			parts.push((single ? "Code: " : "Codes: ") + this.queryLabel(separator));
		}
		let query = this.$("segment-search").value.trim();
		if (this.search) {
			parts.push(hasQuery ? `search “${query}”` : `Search: “${query}”`);
		}
		if (this.typeFilter != "all") {
			parts.push(`${this.typeFilter} annotations`);
		}
		if (this.colorFilter) {
			parts.push(`${this.colorName(this.colorFilter).toLowerCase()} only`);
		}
		if (this.activeDocs.size) {
			parts.push(`${this.activeDocs.size} active document(s)`);
		}
		return parts.join(" · ");
	},

	// Segments the actions apply to: the picked ones, or all listed ones
	actionSegments() {
		let picked = this.listedSegments.filter(s => this.selectedSegmentIDs.has(s.id));
		return picked.length ? picked : this.listedSegments;
	},

	// The OR/AND toggle and the Clear button
	updateQueryUI() {
		let picked = this.selectedPaths.size;
		for (let button of document.querySelectorAll("#match-mode button")) {
			button.classList.toggle("active", button.dataset.mode == this.matchMode);
		}
		let toggle = this.$("match-mode");
		toggle.classList.toggle("dim", picked < 2);
		toggle.title = picked < 2
			? "How several picked codes combine (Ctrl+click a code to pick more)"
			: this.matchMode == "and"
			? "Listing segments with all of the picked codes"
			: "Listing segments with any of the picked codes";
		this.$("query-clear").hidden = !this.hasCodeQuery();
	},

	renderSegments({ keepScroll = false } = {}) {
		// While a matrix is shown, the list isn't built: the matrix is redrawn instead
		if (this.viewMode != "segments") {
			this.renderMatrixSoon();
			return;
		}
		let container = this.$("segments");
		let scrollTop = container.scrollTop;
		container.replaceChildren();
		let nodes = this.selectedNodes();
		let excluded = this.excludedNodes();
		let hasQuery = this.hasCodeQuery();
		let title = this.$("segments-title");
		let searchInfo = this.$("search-info");
		this.listedSegments = [];
		searchInfo.textContent = "";
		this.updateQueryUI();
		this.renderMemoBar();
		// An inline comment editor that had the focus gets it back after the redraw
		let active = document.activeElement;
		let editorFocus = active && active.classList && active.classList.contains("comment-editor-input")
			? { start: active.selectionStart, end: active.selectionEnd }
			: null;

		let clearList = (titleText, emptyText) => {
			title.textContent = titleText;
			title.title = "";
			this.selectedSegmentIDs = new Set();
			this.updateSelectionUI();
			this.renderColorFilter([]);
			container.append(h("div", { className: "empty-state", text: emptyText }));
		};
		if (!hasQuery && !this.search && this.typeFilter == "all") {
			// No list, so no color filter to carry over to the next one
			this.colorFilter = null;
			clearList("Pick a code on the left",
				"Click a code to see the segments coded with it (Ctrl+click adds more codes, "
				+ "Alt+click excludes one), or type in the search box to search every coded segment.");
			return;
		}
		if (this.uncodedMode && !this.uncodedScope) {
			clearList("Uncoded annotations", "Loading uncoded annotations…");
			return;
		}

		// Without a code query, the search goes through every segment shown
		let base = this.uncodedMode ? this.uncodedInView()
			: hasQuery ? this.selectedSegments()
			: this.segments;
		this.renderColorFilter(base);
		let segments = this.sortSegments(base.filter(s => this.matchesFilters(s) && this.matchesSearch(s)));
		this.listedSegments = segments;
		if (this.search || this.filtersActive()) {
			searchInfo.textContent = `${segments.length} of ${base.length} segment(s) match`;
		}
		let listedIDs = new Set(segments.map(s => s.id));
		for (let id of [...this.selectedSegmentIDs]) {
			if (!listedIDs.has(id)) this.selectedSegmentIDs.delete(id);
		}
		if (this.commentEdit && !listedIDs.has(this.commentEdit.id)) {
			this.commentEdit = null;
		}

		let docCount = new Set(segments.map(s => s.topID)).size;
		title.textContent = (hasQuery ? this.queryLabel() : "All coded segments")
			+ ` — ${segments.length} segment(s) in ${docCount} document(s)`
			+ (this.activeDocs.size ? " · active documents only" : "");
		title.title = title.textContent;
		this.updateSelectionUI();

		if (!segments.length) {
			let scopeName = this.activeDocs.size ? "the active documents" : "the current scope";
			let includeChildren = this.$("include-children").checked;
			let text;
			if (base.length) {
				text = "No segments match the search or the filters.";
			}
			else if (this.uncodedMode) {
				text = `No uncoded annotations in ${scopeName}: every annotation has a code.`;
			}
			else if (!nodes.length) {
				text = `No segments left in ${scopeName} once the excluded codes are left out.`;
			}
			else if (nodes.length > 1 && this.matchMode == "and") {
				text = `No segment in ${scopeName} has all of these codes`
					+ (excluded.length ? " without the excluded ones." : ".");
			}
			else if (excluded.length) {
				text = `No segments left in ${scopeName} once the excluded codes are left out.`;
			}
			else if (nodes.length == 1 && !includeChildren && nodes[0].total.size) {
				text = "No segments with this exact code. Check “Include subcodes” to see those of its subcodes.";
			}
			else {
				text = nodes.length == 1
					? `No segments with this code in ${scopeName}.`
					: `No segments with these codes in ${scopeName}.`;
			}
			container.append(h("div", { className: "empty-state", text }));
			return;
		}

		if (this.sortMode == "doc" || this.sortMode == "color") {
			// Grouped by document, or by color (whose cards then name their document)
			let byColor = this.sortMode == "color";
			let groupKey = s => (byColor ? s.color : s.topID);
			let counts = new Map();
			for (let segment of segments) {
				let key = groupKey(segment);
				counts.set(key, (counts.get(key) || 0) + 1);
			}
			let group = null;
			let lastKey = null;
			for (let segment of segments) {
				let key = groupKey(segment);
				if (key !== lastKey) {
					lastKey = key;
					let header = byColor
						? h("div", { className: "doc-header" },
							h("span", { className: "color-dot", style: `background-color: ${segment.color}` }),
							h("span", { className: "doc-title", text: this.colorName(segment.color) }),
							h("span", { className: "doc-count", text: `${counts.get(key)} segment(s)` }))
						: h("div", { className: "doc-header" },
							h("span", { className: "doc-title", text: this.docs.get(segment.topID).title }),
							h("span", { className: "doc-count", text: `${counts.get(key)} segment(s)` }));
					group = h("div", { className: "doc-group" }, header);
					container.append(group);
				}
				group.append(this.segmentCard(segment, nodes, { showDoc: byColor }));
			}
		}
		else {
			// By date: one flat list, each card naming its document
			let list = h("div", { className: "flat-list" });
			for (let segment of segments) {
				list.append(this.segmentCard(segment, nodes, { showDoc: true, showDate: true }));
			}
			container.append(list);
		}
		container.scrollTop = keepScroll ? scrollTop : 0;
		if (editorFocus) {
			let input = container.querySelector(".comment-editor-input");
			if (input) {
				input.focus({ preventScroll: true });
				input.setSelectionRange(editorFocus.start, editorFocus.end);
			}
		}
	},

	// `showDoc`: name the document on the card (when the list isn't grouped by
	// document); `showDate`: show when the annotation was added
	segmentCard(segment, nodes, { showDoc = false, showDate = false } = {}) {
		let typeLabel = { highlight: "", underline: "underline", note: "note", text: "text", image: "image", ink: "ink" }[segment.type] || "";
		let date = "";
		if (showDate && segment.dateAdded) {
			try {
				date = Zotero.Date.sqlToDate(segment.dateAdded, true).toLocaleString();
			}
			catch (e) {
				date = segment.dateAdded;
			}
		}
		let docTitle = showDoc ? this.docs.get(segment.topID).title : "";
		let editing = !!this.commentEdit && this.commentEdit.id == segment.id;
		let commentAction = null;
		if (!editing && this.canEditSegment(segment)) {
			commentAction = h("button", {
				className: "comment-action",
				text: segment.comment ? "Edit comment" : "+ Comment",
				title: segment.comment ? "Edit this annotation's comment" : "Add a comment (analytical memo) to this annotation"
			});
			commentAction.addEventListener("click", (event) => {
				event.stopPropagation();
				this.startCommentEdit(segment);
			});
			for (let type of ["mousedown", "dblclick"]) {
				commentAction.addEventListener(type, event => event.stopPropagation());
			}
		}
		let meta = h("div", { className: "segment-meta" },
			docTitle ? h("span", { className: "segment-doc", text: docTitle, title: docTitle }) : null,
			segment.page ? h("span", { text: "p. " + segment.page }) : null,
			typeLabel ? h("span", { text: typeLabel }) : null,
			date ? h("span", { className: "spacer" }) : null,
			date ? h("span", { className: "segment-date", text: date, title: "Date added" }) : null,
			commentAction
		);

		let terms = this.search && this.search.terms;
		let text = segment.type == "image"
			? this.segmentImage(segment)
			: segment.text
			? h("div", { className: "segment-text" }, ...highlightTerms(segment.text, terms))
			: h("div", {
				className: "segment-text placeholder",
				text: segment.type == "image" ? "[image area]" : segment.type == "ink" ? "[ink]" : "[no text]"
			});

		let chips = h("div", { className: "segment-codes" });
		for (let code of segment.codes) {
			let nodePath = this.pathForCode(code);
			let isCurrent = nodes.some(node => node.codes.includes(code)
				|| (nodePath && nodePath.startsWith(node.path + "/")));
			let chipColor = this.qda.getCodeMeta(this.libraryID, code).color;
			let chip = h("span", {
					className: "chip" + (isCurrent ? " current" : ""),
					title: "Show segments for this code (Ctrl+click adds it to the picked codes)"
				},
				chipColor ? this.codeDot(chipColor) : null,
				this.qda.codeLabel(code)
			);
			chip.addEventListener("click", (event) => {
				event.stopPropagation();
				if (nodePath) {
					this.selectNode(nodePath, { reveal: true, toggle: event.ctrlKey || event.metaKey });
				}
			});
			chips.append(chip);
		}

		let card = h("div", {
				className: "segment" + (this.selectedSegmentIDs.has(segment.id) ? " selected" : ""),
				style: `--seg-color: ${segment.color}`,
				title: "Click: open in the document · Double-click: also bring Zotero to the front\n"
					+ "Ctrl+click / Shift+click: select several · Right-click: add or remove codes"
			},
			meta,
			text,
			editing ? this.commentEditor(segment)
				: segment.comment ? h("div", { className: "segment-comment" }, ...highlightTerms(segment.comment, terms))
				: null,
			chips
		);
		card.dataset.id = segment.id;
		// To redraw only this card (e.g. when its comment editor opens or closes)
		card.qdaRender = () => this.segmentCard(segment, nodes, { showDoc, showDate });

		// Ctrl/Shift+click select cards, so they must not start a text selection
		card.addEventListener("mousedown", (event) => {
			if (event.button == 0 && (event.shiftKey || event.ctrlKey || event.metaKey)) {
				event.preventDefault();
			}
		});
		card.addEventListener("click", (event) => this.onSegmentClick(event, segment));
		card.addEventListener("dblclick", (event) => {
			if (event.shiftKey || event.ctrlKey || event.metaKey) return;
			this.openSegment(segment, { focus: true });
		});
		card.addEventListener("contextmenu", (event) => {
			event.preventDefault();
			if (!this.selectedSegmentIDs.has(segment.id)) {
				this.setSegmentSelection([segment.id], segment.id);
			}
			this.showSegmentMenu(event.screenX, event.screenY);
		});
		return card;
	},

	// Image annotations show the picture Zotero keeps in its cache (made when
	// the document is opened in the reader), or a placeholder without it.
	segmentImage(segment) {
		let box = h("div", { className: "segment-text" });
		let showPlaceholder = () => {
			box.className = "segment-text placeholder";
			box.replaceChildren("[image area]");
		};
		let src = null;
		try {
			let path = Zotero.Annotations.getCacheImagePath(segment.item);
			if (path) src = PathUtils.toFileURI(path);
		}
		catch (e) {
			Zotero.logError(e);
		}
		if (!src) {
			showPlaceholder();
			return box;
		}
		let img = h("img", { className: "segment-image", alt: "Image area", draggable: "false" });
		img.addEventListener("error", showPlaceholder, { once: true });
		img.src = src;
		box.append(img);
		return box;
	},

	onSegmentClick(event, segment) {
		if (event.button != 0) return;
		this.$("segments").focus({ preventScroll: true });
		if (event.shiftKey && this.anchorSegmentID != null) {
			let ids = this.listedSegments.map(s => s.id);
			let from = ids.indexOf(this.anchorSegmentID);
			let to = ids.indexOf(segment.id);
			if (from != -1 && to != -1) {
				let range = ids.slice(Math.min(from, to), Math.max(from, to) + 1);
				let keep = event.ctrlKey || event.metaKey ? [...this.selectedSegmentIDs] : [];
				this.setSegmentSelection([...keep, ...range], this.anchorSegmentID);
				return;
			}
		}
		if (event.ctrlKey || event.metaKey || event.shiftKey) {
			let ids = new Set(this.selectedSegmentIDs);
			if (ids.has(segment.id)) ids.delete(segment.id);
			else ids.add(segment.id);
			this.setSegmentSelection(ids, segment.id);
			return;
		}
		// The user was selecting text to copy: don't jump to the document
		let selection = window.getSelection();
		if (selection && !selection.isCollapsed && event.currentTarget.contains(selection.anchorNode)) {
			return;
		}
		this.setSegmentSelection([segment.id], segment.id);
		this.openSegment(segment);
	},

	// Keys in the segment list (when the list itself has the focus):
	// ↑↓ select the next/previous segment and show it in the reader,
	// Enter opens it and brings Zotero to the front, C opens the code
	// picker for the selected segments, E edits the selected one's comment
	onSegmentsKey(event) {
		let container = this.$("segments");
		if (event.target !== container || this.viewMode != "segments") return;
		if (!this.$("meta-editor").hidden || this.commentEdit) return;
		if (event.ctrlKey || event.metaKey || event.altKey) return;
		let key = event.key;
		let segments = this.listedSegments;
		if (!segments.length) return;
		let current = this.currentSegment();
		if (key == "ArrowDown" || key == "ArrowUp") {
			if (event.shiftKey) return;
			event.preventDefault();
			let index = current ? segments.indexOf(current) : -1;
			let next = index == -1
				? (key == "ArrowDown" ? 0 : segments.length - 1)
				: Math.max(0, Math.min(segments.length - 1, index + (key == "ArrowDown" ? 1 : -1)));
			if (next == index) return;
			let segment = segments[next];
			this.setSegmentSelection([segment.id], segment.id);
			this.segmentCardElement(segment.id)?.scrollIntoView({ block: "nearest" });
			this.openSegmentSoon(segment);
		}
		else if (key == "Enter") {
			if (!current) return;
			event.preventDefault();
			this.openSegment(current, { focus: true });
		}
		else if (event.shiftKey) {
			return;
		}
		else if (key == "c" || key == "C") {
			let picked = this.pickedSegments();
			if (!picked.length || !Zotero.Libraries.get(this.libraryID).editable) return;
			event.preventDefault();
			let card = this.segmentCardElement((current || picked[0]).id);
			let rect = card ? card.getBoundingClientRect() : container.getBoundingClientRect();
			this.openPicker(picked.map(s => s.item),
				window.mozInnerScreenX + rect.left + 20,
				window.mozInnerScreenY + Math.min(rect.bottom, container.getBoundingClientRect().bottom - 40));
		}
		else if (key == "e" || key == "E") {
			let picked = this.pickedSegments();
			if (picked.length != 1 || !this.canEditSegment(picked[0])) return;
			event.preventDefault();
			this.startCommentEdit(picked[0]);
		}
	},

	// The segment the keys act on: the anchor of the selection, else the
	// first selected segment
	currentSegment() {
		let picked = this.pickedSegments();
		if (!picked.length) return null;
		return picked.find(s => s.id == this.anchorSegmentID) || picked[0];
	},

	segmentCardElement(segmentID) {
		return [...document.querySelectorAll("#segments .segment")]
			.find(el => el.dataset.id == String(segmentID)) || null;
	},

	// Opens the segment in the reader shortly after the last arrow key, so
	// holding the key doesn't open every segment on the way
	openSegmentSoon(segment) {
		if (this._openSegmentTimer) clearTimeout(this._openSegmentTimer);
		this._openSegmentTimer = setTimeout(() => {
			this._openSegmentTimer = null;
			if (this.listedSegments.includes(segment)) this.openSegment(segment);
		}, 120);
	},

	setSegmentSelection(ids, anchorID = null) {
		this.selectedSegmentIDs = new Set(ids);
		this.anchorSegmentID = anchorID;
		this.updateSelectionUI();
	},

	selectAllSegments() {
		this.setSegmentSelection(this.listedSegments.map(s => s.id));
	},

	// Updates the highlighted cards and the action buttons without re-rendering
	updateSelectionUI() {
		for (let card of document.querySelectorAll("#segments .segment")) {
			card.classList.toggle("selected", this.selectedSegmentIDs.has(parseInt(card.dataset.id)));
		}
		let picked = this.selectedSegmentIDs.size;
		let any = this.listedSegments.length > 0;
		let copyButton = this.$("copy-button");
		let noteButton = this.$("note-button");
		copyButton.textContent = picked ? `Copy ${picked} selected` : "Copy segments";
		noteButton.textContent = picked ? `Create note from ${picked} selected` : "Create note from segments";
		copyButton.disabled = !any;
		noteButton.disabled = !any || !Zotero.Libraries.get(this.libraryID).editable;
		this.$("selection-info").textContent = picked
			? `${picked} selected · right-click to add or remove codes · Esc clears`
			: "";
	},

	// Opens the segment's annotation in Zotero's reader. Without `focus` the
	// panel stays in front, so several segments can be browsed in a row.
	openSegment(segment, { focus = false } = {}) {
		let win = Zotero.getMainWindow();
		if (!win) return;
		win.ZoteroPane.viewAttachment(segment.attachmentID, null, false, {
			location: { annotationID: segment.key }
		});
		if (focus) {
			win.focus();
		}
		else {
			// Opening a tab may raise the main window; take the focus back
			setTimeout(() => window.focus(), 150);
		}
	},

	// ---------- Inline comment editing ----------

	canEditSegment(segment) {
		let library = Zotero.Libraries.get(this.libraryID);
		return !!(library && library.editable && segment.item && segment.item.isEditable());
	},

	// Redraws one card, keeping the list as it is
	refreshCard(segmentID) {
		let card = [...document.querySelectorAll("#segments .segment")]
			.find(el => el.dataset.id == String(segmentID));
		if (!card || !card.qdaRender) return null;
		let fresh = card.qdaRender();
		card.replaceWith(fresh);
		return fresh;
	},

	startCommentEdit(segment) {
		if (!this.canEditSegment(segment)) return;
		let previous = this.commentEdit;
		if (previous && previous.id == segment.id) {
			this.focusCommentEditor(segment.id);
			return;
		}
		this.commentEdit = { id: segment.id, draft: segment.comment || "", saving: false };
		if (previous) this.refreshCard(previous.id);
		let card = this.refreshCard(segment.id);
		card?.scrollIntoView({ block: "nearest" });
		this.focusCommentEditor(segment.id);
	},

	focusCommentEditor(segmentID) {
		let card = [...document.querySelectorAll("#segments .segment")]
			.find(el => el.dataset.id == String(segmentID));
		let input = card && card.querySelector(".comment-editor-input");
		if (!input) return;
		input.focus();
		input.setSelectionRange(input.value.length, input.value.length);
	},

	cancelCommentEdit() {
		let edit = this.commentEdit;
		if (!edit || edit.saving) return;
		this.commentEdit = null;
		this.refreshCard(edit.id);
		this.$("segments").focus({ preventScroll: true });
	},

	commentEditor(segment) {
		let edit = this.commentEdit;
		let input = h("textarea", {
			className: "comment-editor-input",
			rows: "3",
			placeholder: "Comment on this segment (analytical memo)…"
		});
		input.value = edit.draft;
		input.addEventListener("input", () => {
			edit.draft = input.value;
		});
		let save = h("button", { className: "primary", text: "Save", title: "Save the comment (Ctrl+Enter)" });
		let cancel = h("button", { text: "Cancel", title: "Discard the changes (Esc)" });
		save.disabled = cancel.disabled = input.disabled = !!edit.saving;
		save.addEventListener("click", () => this.saveComment(segment));
		cancel.addEventListener("click", () => this.cancelCommentEdit());
		let box = h("div", { className: "comment-editor", title: "" },
			input,
			h("div", { className: "editor-buttons" },
				h("span", { className: "editor-hint", text: "Ctrl+Enter saves · Esc cancels" }),
				cancel,
				save
			)
		);
		// Typing and clicking in the editor must not open or select the segment
		for (let type of ["click", "mousedown", "dblclick", "contextmenu"]) {
			box.addEventListener(type, event => event.stopPropagation());
		}
		box.addEventListener("keydown", (event) => {
			event.stopPropagation();
			if (event.key == "Escape") {
				event.preventDefault();
				this.cancelCommentEdit();
			}
			else if (event.key == "Enter" && (event.ctrlKey || event.metaKey)) {
				event.preventDefault();
				this.saveComment(segment);
			}
		});
		return box;
	},

	async saveComment(segment) {
		let edit = this.commentEdit;
		if (!edit || edit.id != segment.id || edit.saving) return;
		let item = segment.item;
		if (!this.canEditSegment(segment)) {
			this.setStatus("This annotation can't be edited.");
			return;
		}
		let value = edit.draft.trim();
		if (value == (item.annotationComment || "").trim()) {
			this.cancelCommentEdit();
			return;
		}
		edit.saving = true;
		this.refreshCard(segment.id);
		try {
			item.annotationComment = value;
			await item.saveTx();
		}
		catch (e) {
			Zotero.logError(e);
			edit.saving = false;
			this.refreshCard(segment.id);
			this.focusCommentEditor(segment.id);
			this.setStatus("Error saving the comment: " + e);
			return;
		}
		segment.comment = value;
		segment._searchText = null;
		if (this.commentEdit == edit) this.commentEdit = null;
		this.refreshCard(segment.id);
		this.setStatus(value ? "Comment saved." : "Comment removed.");
	},

	// ---------- Right-click menu on segments ----------

	pickedSegments() {
		return this.listedSegments.filter(s => this.selectedSegmentIDs.has(s.id));
	},

	showSegmentMenu(screenX, screenY) {
		let segments = this.pickedSegments();
		if (!segments.length) return;
		let items = segments.map(s => s.item);
		let editable = Zotero.Libraries.get(this.libraryID).editable;
		let popup = this.$("segment-menu");
		popup.replaceChildren();

		let add = (label, onCommand, attrs = {}) => {
			let menuitem = document.createXULElement("menuitem");
			menuitem.setAttribute("label", label);
			for (let [key, value] of Object.entries(attrs)) menuitem.setAttribute(key, value);
			if (onCommand) menuitem.addEventListener("command", onCommand);
			popup.appendChild(menuitem);
			return menuitem;
		};
		let separator = () => popup.appendChild(document.createXULElement("menuseparator"));

		let n = segments.length;
		add(n == 1 ? "Add or remove codes…" : `Add or remove codes on ${n} segments…`,
			() => this.openPicker(items, screenX, screenY),
			editable ? {} : { disabled: "true" });

		// The codes already on the picked segments: a checked code is on all of
		// them (click removes it); a partial one is on some (click adds it to all).
		let codes = new Set();
		for (let segment of segments) {
			for (let code of segment.codes) codes.add(code);
		}
		if (codes.size) {
			separator();
			add(n == 1 ? "Codes on this segment" : "Codes on the selected segments", null, { disabled: "true" });
			let sorted = [...codes].sort((a, b) => this.collator.compare(
				this.qda.codePathLabel(a), this.qda.codePathLabel(b)));
			for (let code of sorted) {
				let withTag = segments.filter(s => s.codes.includes(code)).length;
				let all = withTag == n;
				let label = this.qda.codePathLabel(code) + (all ? "" : `  (on ${withTag} of ${n} — click adds to all)`);
				let attrs = { type: "checkbox" };
				if (all) attrs.checked = "true";
				if (!editable) attrs.disabled = "true";
				add(label, () => this.toggleCode(items, code, all), attrs);
			}
		}

		separator();
		if (n == 1) {
			add("Edit comment…", () => setTimeout(() => this.startCommentEdit(segments[0]), 0),
				this.canEditSegment(segments[0]) ? {} : { disabled: "true" });
		}
		add("Open in document", () => this.openSegment(segments[0], { focus: true }));
		add("Select all segments", () => this.selectAllSegments(), { acceltext: "Ctrl+A" });

		popup.openPopupAtScreen(screenX, screenY, true);
	},

	async toggleCode(items, code, remove) {
		let n = items.length;
		await this.qda.toggleCode(items, code, remove);
		let label = this.qda.codePathLabel(code);
		this.setStatus(remove
			? `Code “${label}” removed from ${n} segment(s).`
			: `Code “${label}” applied to ${n} segment(s).`);
	},

	// Opens the same code picker used in the reader, for the picked segments
	openPicker(items, screenX, screenY) {
		// Let the context menu close first
		setTimeout(() => {
			this.qda.openPalette(null, items, { x: screenX, y: screenY }, { win: window, fromPanel: true });
		}, 0);
	},

	// ---------- View tabs ----------

	setViewMode(mode) {
		if (!["segments", "doc-matrix", "cooccurrence"].includes(mode)) mode = "segments";
		if (mode == this.viewMode) return;
		this.viewMode = mode;
		this.updateViewUI();
		if (mode == "segments") {
			this.matrixModel = null;
			this.$("matrix").replaceChildren();
			this.renderSegments();
		}
		else {
			this.renderMatrix({ resetScroll: true });
		}
	},

	// Shows the controls of the current view: the search, query and segment
	// actions belong to the list, the matrix toolbar to the matrices
	updateViewUI() {
		let matrix = this.viewMode != "segments";
		for (let tab of document.querySelectorAll("#view-tabs .view-tab")) {
			let active = tab.dataset.view == this.viewMode;
			tab.classList.toggle("active", active);
			tab.setAttribute("aria-selected", active ? "true" : "false");
		}
		for (let id of ["search-row", "match-mode", "copy-button", "note-button", "selection-info", "segments"]) {
			this.$(id).hidden = matrix;
		}
		this.$("matrix-toolbar").hidden = !matrix;
		this.$("matrix").hidden = !matrix;
		if (matrix) {
			this.$("query-clear").hidden = true;
			this.$("code-memo-bar").hidden = true;
		}
	},

	// ---------- Matrices ----------

	// Redraws the matrix once, after everything that changed in this turn
	renderMatrixSoon() {
		if (this._matrixPending) return;
		this._matrixPending = true;
		Promise.resolve().then(() => {
			if (!this._matrixPending) return;
			this._matrixPending = false;
			if (this.viewMode != "segments") this.renderMatrix();
		});
	},

	countKey() {
		return this.$("include-children").checked ? "total" : "direct";
	},

	// Collections the "By collection" columns come from: the subcollections of
	// the scope's collection (or the collection itself without any), else the
	// library's top-level collections
	matrixCollections() {
		let live = list => list.filter(c => c && !c.deleted);
		if (this.scope.startsWith("collection:")) {
			let collection = Zotero.Collections.get(parseInt(this.scope.slice(11)));
			if (!collection) return [];
			let children = live(collection.getChildCollections());
			return children.length ? children : [collection];
		}
		return live(Zotero.Collections.getByLibrary(this.libraryID) || []);
	},

	// One column per document with segments shown (scope and active documents)
	documentColumns() {
		let columns = new Map();
		for (let segment of this.segments) {
			let column = columns.get(segment.topID);
			if (!column) {
				let title = this.docs.get(segment.topID).title;
				column = { kind: "doc", topID: segment.topID, name: title, ids: new Set() };
				columns.set(segment.topID, column);
			}
			column.ids.add(segment.id);
		}
		let list = [...columns.values()].sort((a, b) => this.collator.compare(a.name, b.name));
		for (let column of list) {
			column.tooltip = `${column.name}\n${column.ids.size} coded segment(s)`;
		}
		return list;
	},

	// One column per collection (with its subcollections), plus the segments
	// in none of them. A segment counts in every collection it belongs to.
	collectionColumns(collections) {
		let columns = [];
		let filed = new Set();
		for (let collection of collections) {
			let itemIDs = this.collectionItemIDs(collection);
			let ids = new Set();
			for (let segment of this.segments) {
				if (itemIDs.has(segment.topID) || itemIDs.has(segment.attachmentID)) {
					ids.add(segment.id);
					filed.add(segment.id);
				}
			}
			if (!ids.size) continue;
			columns.push({
				kind: "collection",
				collectionID: collection.id,
				name: collection.name,
				ids,
				tooltip: `Collection: ${collection.name} (with subcollections)\n${ids.size} coded segment(s)`
			});
		}
		columns.sort((a, b) => this.collator.compare(a.name, b.name));
		let unfiled = this.segments.filter(s => !filed.has(s.id));
		if (unfiled.length) {
			let name = this.scope.startsWith("collection:") ? "Not in a subcollection" : "Unfiled";
			columns.push({
				kind: "unfiled",
				name,
				ids: new Set(unfiled.map(s => s.id)),
				topIDs: [...new Set(unfiled.map(s => s.topID))],
				tooltip: `${name}: documents in none of these collections\n${unfiled.length} coded segment(s)`
			});
		}
		return columns;
	},

	// Code × Document (or × Collection): rows are the codes shown in the tree,
	// cells the segments with that code in that column
	docMatrixModel(key) {
		let collections = this.matrixColumns == "collection" ? this.matrixCollections() : [];
		let byCollection = collections.length > 0;
		let columns = byCollection ? this.collectionColumns(collections) : this.documentColumns();
		let columnsBySegment = new Map();
		columns.forEach((column, index) => {
			for (let id of column.ids) {
				if (!columnsBySegment.has(id)) columnsBySegment.set(id, []);
				columnsBySegment.get(id).push(index);
			}
		});
		let rows = this.visibleNodes();
		let max = 0;
		let cells = rows.map((node) => {
			let counts = new Array(columns.length).fill(0);
			for (let id of node[key]) {
				for (let index of columnsBySegment.get(id) || []) counts[index]++;
			}
			for (let count of counts) max = Math.max(max, count);
			return counts;
		});
		return {
			kind: byCollection ? "collection" : "doc",
			rows,
			columns,
			cells,
			totals: rows.map(node => node[key].size),
			max
		};
	},

	// Segments in both sets
	intersectionSize(a, b) {
		if (a.size > b.size) [a, b] = [b, a];
		let count = 0;
		for (let id of a) {
			if (b.has(id)) count++;
		}
		return count;
	},

	// Code co-occurrence: codes on both axes, cells the segments with both
	// codes. The diagonal (a code with itself) stays out of the color scale.
	coocModel(key) {
		let selectedOnly = this.coocAxis == "selected" && this.selectedPaths.size >= 2;
		let rows = selectedOnly
			? this.allNodesInOrder().filter(node => this.selectedPaths.has(node.path))
			: this.visibleNodes().filter(node => node[key].size > 0);
		let max = 0;
		let cells = rows.map(() => new Array(rows.length).fill(0));
		for (let i = 0; i < rows.length; i++) {
			cells[i][i] = rows[i][key].size;
			for (let j = i + 1; j < rows.length; j++) {
				let count = this.intersectionSize(rows[i][key], rows[j][key]);
				cells[i][j] = cells[j][i] = count;
				max = Math.max(max, count);
			}
		}
		let columns = rows.map(node => ({
			kind: "code",
			node,
			name: this.nodeLabel(node),
			label: node.name,
			tooltip: `${this.nodeLabel(node)}\n${node[key].size} segment(s)`
		}));
		return { kind: "cooccurrence", rows, columns, cells, totals: null, max, selectedOnly };
	},

	buildMatrixModel() {
		let key = this.countKey();
		return this.viewMode == "cooccurrence" ? this.coocModel(key) : this.docMatrixModel(key);
	},

	codeColor(node) {
		return node.code ? this.qda.getCodeMeta(this.libraryID, node.code).color : null;
	},

	updateMatrixToolbar(model) {
		let cooc = this.viewMode == "cooccurrence";
		let columns = this.$("matrix-columns");
		columns.hidden = cooc;
		if (!cooc) {
			let hasCollections = this.matrixCollections().length > 0;
			let effective = model ? (model.kind == "collection" ? "collection" : "doc") : this.matrixColumns;
			for (let button of columns.querySelectorAll("button")) {
				button.classList.toggle("active", button.dataset.columns == effective);
				if (button.dataset.columns == "collection") {
					button.disabled = !hasCollections;
					button.title = hasCollections
						? "One column per collection (with its subcollections)"
						: "There are no collections in this library";
				}
			}
		}
		let axis = this.$("cooc-axis");
		axis.hidden = !cooc || this.selectedPaths.size < 2;
		let selectedOnly = !!(model && model.selectedOnly);
		for (let button of axis.querySelectorAll("button")) {
			button.classList.toggle("active", (button.dataset.axis == "selected") == selectedOnly);
		}
		for (let button of document.querySelectorAll("#matrix-display button")) {
			button.classList.toggle("active", button.dataset.display == this.matrixDisplay);
		}
		this.$("matrix-copy").disabled = !model || !model.rows.length || !model.columns.length;
	},

	renderMatrix({ resetScroll = false } = {}) {
		this._matrixPending = false;
		let container = this.$("matrix");
		let scrollTop = resetScroll ? 0 : container.scrollTop;
		let scrollLeft = resetScroll ? 0 : container.scrollLeft;
		container.replaceChildren();
		this._hoverColumn = -1;
		let model = null;
		try {
			model = this.buildMatrixModel();
		}
		catch (e) {
			Zotero.logError(e);
			this.setStatus("Error building the matrix: " + e);
		}
		this.matrixModel = model;
		this.updateMatrixToolbar(model);
		let title = this.$("segments-title");
		let info = this.$("matrix-info");
		info.textContent = "";
		if (!model) return;

		let cooc = model.kind == "cooccurrence";
		let columnWord = { doc: "document(s)", collection: "column(s)", cooccurrence: "code(s)" }[model.kind];
		title.textContent = cooc
			? `Code co-occurrence — ${model.rows.length} code(s)` + (model.selectedOnly ? " (selected)" : "")
			: (model.kind == "collection" ? "Code × Collection" : "Code × Document")
				+ ` — ${model.rows.length} code(s) × ${model.columns.length} ${columnWord}`;
		if (this.activeDocs.size) title.textContent += " · active documents only";
		title.title = title.textContent;

		if (!model.rows.length || !model.columns.length) {
			let text;
			if (!this.segments.length) {
				text = "No coded segments in the current scope.";
			}
			else if (cooc && model.selectedOnly) {
				text = "None of the selected codes is in the tree.";
			}
			else if (this.filterText) {
				text = "No code matches the code filter.";
			}
			else {
				text = cooc ? "No codes with segments to compare." : "No codes to show.";
			}
			container.append(h("div", { className: "empty-state", text }));
			return;
		}
		info.textContent = model.max
			? `Max ${model.max} · click a cell to list its segments`
			: cooc ? "No two codes share a segment" : "";

		let bubbles = this.matrixDisplay == "bubbles";
		let table = h("table", { className: "matrix-table" + (bubbles ? " bubbles" : " heatmap") + (cooc ? " cooc" : "") });
		let headRow = h("tr", {},
			h("th", { className: "corner", text: cooc ? "Code × Code" : "Code" }));
		for (let column of model.columns) {
			let color = column.node ? this.codeColor(column.node) : null;
			headRow.append(h("th", { className: "col-head" + (column.kind == "unfiled" ? " unfiled" : ""), title: column.tooltip },
				h("div", { className: "col-label" },
					color ? this.codeDot(color) : null,
					column.label || column.name)));
		}
		if (model.totals) {
			headRow.append(h("th", { className: "col-head total-head", title: "Segments with the code in all columns, each counted once" },
				h("div", { className: "col-label" }, "Total")));
		}
		let body = h("tbody");
		model.rows.forEach((node, r) => {
			let color = this.codeColor(node);
			let hasChildren = node.sorted.length > 0;
			let open = this.nodeOpen(node);
			let rowHead = h("th", {
					className: "row-head" + (node.code ? "" : " virtual") + (node[this.countKey()].size ? "" : " empty"),
					title: this.nodeLabel(node),
					"data-path": node.path,
					style: cooc ? "" : `padding-left: ${node.depth * 14 + 4}px`
				},
				cooc ? null : h("span", {
					className: "twisty" + (hasChildren ? " clickable" : ""),
					text: hasChildren ? (open ? "▾" : "▸") : "",
					title: hasChildren ? (open ? "Collapse" : "Expand") : ""
				}),
				color ? this.codeDot(color) : null,
				h("span", { className: "row-name", text: cooc ? this.nodeLabel(node) : node.name })
			);
			let tr = h("tr", {}, rowHead);
			model.cells[r].forEach((count, c) => {
				tr.append(this.matrixCell(model, node, r, c, count, color, bubbles));
			});
			if (model.totals) {
				tr.append(h("td", { className: "total", text: String(model.totals[r]) }));
			}
			body.append(tr);
		});
		table.append(h("thead", {}, headRow), body);
		container.append(table);
		container.scrollTop = scrollTop;
		container.scrollLeft = scrollLeft;
	},

	matrixCell(model, node, r, c, count, color, bubbles) {
		let column = model.columns[c];
		let diagonal = model.kind == "cooccurrence" && r == c;
		let rowLabel = this.nodeLabel(node);
		let cell = h("td", { className: "cell" });
		if (diagonal) {
			cell.classList.add("diagonal");
			cell.textContent = count ? String(count) : "—";
			cell.title = `${rowLabel}: ${count} segment(s) with this code\n(the diagonal is the code itself, not a co-occurrence)`;
			return cell;
		}
		if (!count) {
			cell.classList.add("zero");
			cell.append(h("span", { className: "zero-dot" }));
			return cell;
		}
		let ratio = model.max ? count / model.max : 0;
		cell.classList.add("clickable");
		cell.dataset.row = r;
		cell.dataset.col = c;
		cell.title = model.kind == "cooccurrence"
			? `${rowLabel} AND ${column.name}: ${count} segment(s)\nClick to list them`
			: `${rowLabel} in “${column.name}”: ${count} segment(s)\nClick to list them`;
		if (bubbles) {
			// Area proportional to the count
			let size = Math.round(6 + 16 * Math.sqrt(ratio));
			cell.append(h("span", {
				className: "bubble",
				style: `width: ${size}px; height: ${size}px;` + (color ? ` background-color: ${color};` : "")
			}));
		}
		else {
			let percent = Math.round(10 + 70 * ratio);
			cell.textContent = String(count);
			cell.style.backgroundColor = `color-mix(in srgb, var(--accent) ${percent}%, transparent)`;
			if (percent >= 50) cell.classList.add("strong");
		}
		return cell;
	},

	onMatrixClick(event) {
		let twisty = event.target.closest(".row-head .twisty.clickable");
		if (twisty) {
			let path = twisty.closest(".row-head").dataset.path;
			if (this.expanded.has(path)) this.expanded.delete(path);
			else this.expanded.add(path);
			this.renderTree();
			return;
		}
		let cell = event.target.closest("td.clickable");
		let model = this.matrixModel;
		if (!cell || !model) return;
		let node = model.rows[parseInt(cell.dataset.row)];
		let column = model.columns[parseInt(cell.dataset.col)];
		if (!node || !column) return;
		if (column.kind == "code") {
			if (column.node == node) return;
			this.drillDown({
				paths: [node.path, column.node.path],
				and: true,
				status: `Segments with both “${this.nodeLabel(node)}” and “${column.name}”.`
			});
		}
		else if (column.kind == "doc") {
			this.drillDown({
				paths: [node.path],
				topIDs: [column.topID],
				status: `Segments of “${this.nodeLabel(node)}” in the activated document “${column.name}”.`
			});
		}
		else if (column.kind == "collection") {
			this.drillDown({
				paths: [node.path],
				collectionID: column.collectionID,
				status: `Segments of “${this.nodeLabel(node)}” in the collection “${column.name}”.`
			});
		}
		else {
			this.drillDown({
				paths: [node.path],
				topIDs: column.topIDs,
				status: `Segments of “${this.nodeLabel(node)}” in ${column.topIDs.length} activated document(s) (${column.name.toLowerCase()}).`
			});
		}
	},

	// From a matrix cell to the Segments tab with exactly that cell's segments:
	// its code(s) picked (AND for a pair), its document activated or its
	// collection as the scope, and the list's search and filters cleared.
	drillDown({ paths, and = false, topIDs = null, collectionID = null, status = "" }) {
		this.uncodedMode = false;
		this.selectedPaths = new Set(paths);
		this.excludedPaths = new Set();
		if (and) this.matchMode = "and";
		this.search = null;
		this.$("segment-search").value = "";
		this.typeFilter = "all";
		this.$("type-filter").value = "all";
		this.colorFilter = null;
		this.selectedSegmentIDs = new Set();
		for (let path of paths) {
			let parts = path.split("/");
			for (let i = 1; i < parts.length; i++) {
				this.expanded.add(parts.slice(0, i).join("/"));
			}
		}
		this.viewMode = "segments";
		this.matrixModel = null;
		this.$("matrix").replaceChildren();
		this.updateViewUI();
		if (collectionID) {
			this.scope = "collection:" + collectionID;
			this.fillScopeMenu();
			this.applyScope();
		}
		else if (topIDs) {
			this.setActiveDocs(topIDs);
		}
		else {
			this.renderTree();
			this.renderSegments();
		}
		let row = [...document.querySelectorAll("#code-tree .node-row.selected")]
			.find(el => el.dataset.path == paths[0]);
		row?.scrollIntoView({ block: "nearest" });
		this.setStatus(status);
	},

	// Column hover: rows are highlighted in CSS, columns need this
	highlightMatrixColumn(cell) {
		let index = cell && cell.cellIndex > 0 ? cell.cellIndex : -1;
		if (index == this._hoverColumn) return;
		let table = this.$("matrix").querySelector("table");
		if (table) {
			for (let row of table.rows) {
				if (this._hoverColumn > 0) row.cells[this._hoverColumn]?.classList.remove("col-hover");
				if (index > 0) row.cells[index]?.classList.add("col-hover");
			}
		}
		this._hoverColumn = index;
	},

	// The matrix shown, as tab-separated values for spreadsheets and R
	copyMatrix() {
		let model = this.buildMatrixModel();
		if (!model.rows.length || !model.columns.length) return;
		let clean = value => String(value).replace(/[\t\r\n]+/g, " ").trim();
		let header = ["Code", ...model.columns.map(c => c.name)];
		if (model.totals) header.push("Total");
		let lines = [header.map(clean).join("\t")];
		model.rows.forEach((node, r) => {
			let values = [this.nodeLabel(node), ...model.cells[r]];
			if (model.totals) values.push(model.totals[r]);
			lines.push(values.map(clean).join("\t"));
		});
		Zotero.Utilities.Internal.copyTextToClipboard(lines.join("\n") + "\n");
		this.setStatus(`Table copied as TSV (${model.rows.length} row(s) × ${model.columns.length} column(s)): paste it into a spreadsheet or R.`);
	},

	// ---------- Actions ----------

	copySegments() {
		let segments = this.actionSegments();
		if (!segments.length) return;
		let lines = [`${this.listName("; ")} (${segments.length} segment(s))`, ""];
		let lastTopID = null;
		for (let segment of segments) {
			if (segment.topID != lastTopID) {
				lastTopID = segment.topID;
				lines.push(`== ${this.docs.get(segment.topID).title} ==`);
			}
			let page = segment.page ? `[p. ${segment.page}] ` : "";
			lines.push(`${page}“${segment.text || "(no text)"}”`);
			if (segment.comment) {
				lines.push(`    Comment: ${segment.comment}`);
			}
			if (segment.codes.length > 0) {
				lines.push(`    Codes: ${segment.codes.map(c => this.qda.codeLabel(c)).join("; ")}`);
			}
			lines.push("");
		}
		Zotero.Utilities.Internal.copyTextToClipboard(lines.join("\n"));
		this.setStatus(`${segments.length} segment(s) copied to the clipboard.`);
	},

	async createNote() {
		let segments = this.actionSegments();
		if (!segments.length) return;
		let noteButton = this.$("note-button");
		noteButton.disabled = true;
		this.setStatus("Creating note…");
		try {
			let collectionID = this.scope.startsWith("collection:")
				? parseInt(this.scope.slice(11))
				: undefined;
			let note = await Zotero.EditorInstance.createNoteFromAnnotations(
				segments.map(s => s.item),
				{ collectionID, noHeader: true }
			);
			let name = this.listName("; ");
			let heading = `<h1>${escapeHTML(name)}</h1>\n`
				+ `<p>${segments.length} segment(s) · ${escapeHTML(this.scopeLabel())} · `
				+ `${escapeHTML(new Date().toLocaleString())}</p>\n`;
			let html = note.getNote().replace(/^(<div[^>]*>)/, "$1" + heading);
			note.setNote(html);
			await note.saveTx();

			let where = collectionID ? `in the collection “${this.scopeLabel()}”` : "at the library root";
			this.setStatus(`Note “${name}” created ${where}.`);
			let pane = Zotero.getActiveZoteroPane();
			if (pane) {
				await pane.selectItem(note.id);
			}
		}
		catch (e) {
			Zotero.logError(e);
			this.setStatus("Error creating the note: " + e);
		}
		finally {
			this.updateSelectionUI();
		}
	},

	// ---------- Export and import ----------

	// Enables the Export menu's items for what can be exported right now
	updateExportMenu() {
		let library = Zotero.Libraries.get(this.libraryID);
		let editable = !!(library && library.editable);
		let listed = this.viewMode == "segments" ? this.listedSegments.length : 0;
		let picked = listed ? this.pickedSegments().length : 0;
		let hasSegments = this.segments.length > 0;
		let hasCodes = !!(this.tree && this.tree.sorted.length);
		let set = (id, enabled) => {
			if (enabled) this.$(id).removeAttribute("disabled");
			else this.$(id).setAttribute("disabled", "true");
		};
		this.$("export-segments-caption").setAttribute("label", !listed
			? (this.viewMode == "segments" ? "Segments (none listed)" : "Segments (only in the Segments tab)")
			: picked ? `Segments (${picked} selected)` : `Segments (${listed} listed)`);
		set("export-segments-csv", listed > 0);
		set("export-segments-md", listed > 0);
		let byCollection = this.matrixColumns == "collection" && this.matrixCollections().length > 0;
		this.$("export-docmatrix-csv").setAttribute("label",
			`Export Code × ${byCollection ? "Collection" : "Document"} matrix as CSV…`);
		set("export-docmatrix-csv", hasSegments);
		set("export-cooc-csv", hasSegments);
		this.$("export-codebook-caption").setAttribute("label",
			`Codebook (${library ? library.name : "library"}, ${this.qda.prefix})`);
		set("export-codebook-md", hasCodes);
		set("export-codebook-json", hasCodes);
		set("export-codebook-qdc", hasCodes);
		for (let id of ["import-codebook-json", "import-codebook-qdc"]) {
			set(id, editable);
			this.$(id).setAttribute("tooltiptext", editable ? "" : "This library is read-only.");
		}
	},

	// Runs one export or import at a time, reporting errors in the status line
	async runFileAction(action) {
		if (this._fileBusy) return;
		this._fileBusy = true;
		try {
			await action();
		}
		catch (e) {
			Zotero.logError(e);
			this.setStatus("Error: " + (e && e.message ? e.message : e));
		}
		finally {
			this._fileBusy = false;
		}
	},

	// Zotero's file picker. `mode` is "save" or "open"; `filters` a list of
	// [label, pattern]. Returns the chosen path, or null when cancelled.
	async pickFile({ mode, title, defaultName = "", filters = [] }) {
		let { FilePicker } = ChromeUtils.importESModule("chrome://zotero/content/modules/filePicker.mjs");
		let fp = new FilePicker();
		fp.init(window, title, mode == "save" ? fp.modeSave : fp.modeOpen);
		for (let [label, pattern] of filters) {
			fp.appendFilter(label, pattern);
		}
		fp.appendFilters(fp.filterAll);
		if (defaultName) fp.defaultString = defaultName;
		let result = await fp.show();
		if (result != fp.returnOK && result != fp.returnReplace) return null;
		let file = fp.file;
		let path = typeof file == "string" ? file : file && file.path;
		return path || null;
	},

	// Asks where to save, then writes `content` as UTF-8. Returns the file
	// name, or null when cancelled.
	async saveTextFile({ title, defaultName, filterLabel, extension, content }) {
		let path = await this.pickFile({
			mode: "save",
			title,
			defaultName,
			filters: [[filterLabel, "*" + extension]]
		});
		if (!path) return null;
		// No extension typed: add the format's own
		if (!/\.[^\\/.]+$/.test(path)) path += extension;
		await IOUtils.writeUTF8(path, content);
		return PathUtils.filename(path);
	},

	// Asks for a file and reads it as text. Returns { name, text } or null.
	async openTextFile({ title, filterLabel, pattern }) {
		let path = await this.pickFile({ mode: "open", title, filters: [[filterLabel, pattern]] });
		if (!path) return null;
		let text = await IOUtils.readUTF8(path);
		return { name: PathUtils.filename(path), text: text.replace(/^\uFEFF/, "") };
	},

	libraryName() {
		let library = Zotero.Libraries.get(this.libraryID);
		return library ? library.name : "";
	},

	// The scope in words, with the active documents
	scopeDescription() {
		return this.scopeLabel() + (this.activeDocs.size ? ` · ${this.activeDocs.size} active document(s)` : "");
	},

	// ----- Segment data -----

	// Author(s), year, title and collections of a segment's work, cached in
	// `cache` (a Map) for one export
	workInfo(segment, cache) {
		let info = cache.get(segment.topID);
		if (info) return info;
		let top = Zotero.Items.get(segment.topID);
		info = { title: "", author: "", year: "", collections: "" };
		if (top) {
			info.title = top.getDisplayTitle();
			if (top.isRegularItem()) {
				info.author = this.creatorNames(top);
				let year = (top.getField("date", true, true) || "").slice(0, 4);
				info.year = year && year != "0000" ? year : "";
			}
			info.collections = Zotero.Collections.get(top.getCollections())
				.filter(c => c && !c.deleted)
				.map(c => c.name)
				.sort(this.collator.compare)
				.join("; ");
		}
		cache.set(segment.topID, info);
		return info;
	},

	// "Last, First; Last2, First2" for the item's main creators (authors, or
	// whatever its type's primary creator type is)
	creatorNames(item) {
		let creators = item.getCreators();
		let primary = Zotero.CreatorTypes.getPrimaryIDForType(item.itemTypeID);
		let main = creators.filter(c => c.creatorTypeID == primary);
		return (main.length ? main : creators)
			.map(c => (c.fieldMode == 1 || !c.firstName ? c.lastName : `${c.lastName}, ${c.firstName}`))
			.filter(Boolean)
			.join("; ");
	},

	// "library" or "groups/<groupID>", for zotero:// links
	libraryURIBase() {
		let library = Zotero.Libraries.get(this.libraryID);
		if (library && library.libraryType == "group") {
			return "groups/" + Zotero.Groups.getGroupIDFromLibraryID(this.libraryID);
		}
		return "library";
	},

	// The page number (1-based) of a PDF annotation, from its position
	annotationPageNumber(item) {
		try {
			let position = JSON.parse(item.annotationPosition);
			if (position && Number.isInteger(position.pageIndex)) return position.pageIndex + 1;
		}
		catch (e) {}
		return null;
	},

	// A zotero:// link that opens the segment's annotation in the reader (in
	// PDFs), or selects its attachment (in EPUBs and snapshots)
	segmentLink(segment) {
		let attachment = Zotero.Items.get(segment.attachmentID);
		if (!attachment) return "";
		let base = this.libraryURIBase();
		if (attachment.attachmentContentType != "application/pdf") {
			return `zotero://select/${base}/items/${attachment.key}`;
		}
		let params = [];
		let page = this.annotationPageNumber(segment.item);
		if (page) params.push("page=" + page);
		params.push("annotation=" + encodeURIComponent(segment.key));
		return `zotero://open-pdf/${base}/items/${attachment.key}?` + params.join("&");
	},

	// Codes of a segment as paths ("theme/subtheme")
	segmentCodePaths(segment) {
		return segment.codes.map(c => this.qda.codeLabel(c));
	},

	segmentPlaceholder(segment) {
		return segment.type == "image" ? "[image area]" : segment.type == "ink" ? "[ink]" : "[no text]";
	},

	// ----- Segment exports -----

	async exportSegmentsCSV() {
		let segments = this.viewMode == "segments" ? this.actionSegments() : [];
		if (!segments.length) return;
		let cache = new Map();
		let rows = [["Document", "Author", "Year", "Collection", "Page", "Type", "Color", "DateAdded",
			"Text", "Comment", "Codes", "ZoteroLink"]];
		for (let segment of segments) {
			let work = this.workInfo(segment, cache);
			rows.push([
				work.title,
				work.author,
				work.year,
				work.collections,
				segment.page,
				segment.type,
				segment.color,
				segment.dateAdded,
				segment.text,
				segment.comment,
				this.segmentCodePaths(segment).join("; "),
				this.segmentLink(segment)
			]);
		}
		let name = await this.saveTextFile({
			title: "Export segments as CSV",
			defaultName: `qda-segments-${isoDate()}.csv`,
			filterLabel: "CSV (comma-separated values)",
			extension: ".csv",
			content: csvText(rows)
		});
		if (name) this.setStatus(`Exported ${segments.length} segment(s) to ${name}.`);
	},

	async exportSegmentsMarkdown() {
		let segments = this.viewMode == "segments" ? this.actionSegments() : [];
		if (!segments.length) return;
		let picked = this.pickedSegments().length > 0;
		let chronological = this.sortMode == "newest" || this.sortMode == "oldest";
		let docCount = new Set(segments.map(s => s.topID)).size;
		let lines = [
			`# ${this.listName("; ") || "Coded segments"}`,
			"",
			`- **Exported:** ${new Date().toLocaleString()}`,
			`- **Library:** ${this.libraryName()}`,
			`- **Scope:** ${this.scopeDescription()}`,
			`- **Segments:** ${segments.length}${picked ? " (selected)" : ""} in ${docCount} document(s)`,
			""
		];
		if (chronological) {
			// One list in date order, each segment naming its document
			for (let segment of segments) {
				lines.push("---", "", ...this.segmentMarkdown(segment, { showDoc: true, showDate: true }));
			}
		}
		else {
			// Grouped by document, in the order the documents first appear
			let groups = new Map();
			for (let segment of segments) {
				if (!groups.has(segment.topID)) groups.set(segment.topID, []);
				groups.get(segment.topID).push(segment);
			}
			for (let [topID, list] of groups) {
				lines.push(`## ${this.docs.get(topID).title}`, "", `*${list.length} segment(s)*`, "");
				list.forEach((segment, index) => {
					if (index) lines.push("---", "");
					lines.push(...this.segmentMarkdown(segment));
				});
			}
		}
		let name = await this.saveTextFile({
			title: "Export segments as Markdown",
			defaultName: `qda-segments-${isoDate()}.md`,
			filterLabel: "Markdown",
			extension: ".md",
			content: lines.join("\n").replace(/\n{3,}/g, "\n\n").trim() + "\n"
		});
		if (name) this.setStatus(`Exported ${segments.length} segment(s) to ${name}.`);
	},

	// The lines of one segment in the Markdown export
	segmentMarkdown(segment, { showDoc = false, showDate = false } = {}) {
		let info = [];
		if (showDoc) info.push(`**${this.docs.get(segment.topID).title}**`);
		info.push(segment.page ? `**p. ${segment.page}**` : "**no page**");
		if (segment.type != "highlight") info.push(segment.type);
		if (showDate && segment.dateAdded) {
			try {
				info.push(Zotero.Date.sqlToDate(segment.dateAdded, true).toLocaleString());
			}
			catch (e) {
				info.push(segment.dateAdded);
			}
		}
		let link = this.segmentLink(segment);
		if (link) info.push(`[Open in Zotero](${link})`);
		let lines = [info.join(" · "), ""];
		let text = segment.text ? segment.text.replace(/\r\n?/g, "\n").trim() : "";
		if (text) {
			lines.push(...text.split("\n").map(line => (line.trim() ? "> " + line : ">")));
		}
		else {
			lines.push(`> *${this.segmentPlaceholder(segment)}*`);
		}
		lines.push("");
		if (segment.comment) {
			let comment = segment.comment.replace(/\r\n?/g, "\n").trim().split("\n").join("  \n");
			lines.push(`**Comment:** ${comment}`, "");
		}
		let codes = this.segmentCodePaths(segment);
		if (codes.length) {
			lines.push(`**Codes:** ${codes.map(c => "`" + c.replace(/`/g, "'") + "`").join(", ")}`, "");
		}
		return lines;
	},

	// ----- Matrix exports -----

	// `kind` is "doc-matrix" or "cooccurrence", with the settings of its tab
	// (columns or axes, Include subcodes) and the rows of the code tree
	async exportMatrixCSV(kind) {
		if (!this.segments.length) return;
		let key = this.countKey();
		let model = kind == "cooccurrence" ? this.coocModel(key) : this.docMatrixModel(key);
		if (!model.rows.length || !model.columns.length) {
			this.setStatus(kind == "cooccurrence"
				? "The co-occurrence matrix is empty: no codes with segments to compare."
				: "The matrix is empty: no codes are shown in the code tree.");
			return;
		}
		let header = ["Code", ...model.columns.map(c => (c.node ? c.node.path : c.name))];
		if (model.totals) header.push("Total");
		let rows = [header];
		model.rows.forEach((node, r) => {
			let values = [node.path, ...model.cells[r]];
			if (model.totals) values.push(model.totals[r]);
			rows.push(values);
		});
		let fileKind = { doc: "code-document", collection: "code-collection", cooccurrence: "cooccurrence" }[model.kind];
		let title = { doc: "Code × Document", collection: "Code × Collection", cooccurrence: "Co-occurrence" }[model.kind];
		let name = await this.saveTextFile({
			title: `Export ${title} matrix as CSV`,
			defaultName: `qda-${fileKind}-matrix-${isoDate()}.csv`,
			filterLabel: "CSV (comma-separated values)",
			extension: ".csv",
			content: csvText(rows)
		});
		if (name) {
			this.setStatus(`Exported the ${title} matrix (${model.rows.length} code(s) × ${model.columns.length} column(s)`
				+ `${key == "total" ? ", including subcodes" : ""}) to ${name}.`);
		}
	},

	// ----- Codebook exports -----

	// Every code with a color or memo: { key: { color, memo, updatedAt } }
	codebookMeta() {
		let result = {};
		for (let node of this.allNodesInOrder()) {
			if (!node.code) continue;
			let meta = this.qda.getCodeMeta(this.libraryID, node.code);
			if (!meta.color && !meta.memo) continue;
			let record = { updatedAt: meta.updatedAt };
			if (meta.color) record.color = meta.color;
			if (meta.memo) record.memo = meta.memo;
			result[this.qda.codeKey(node.code)] = record;
		}
		return result;
	},

	async exportCodebookMarkdown() {
		let nodes = this.allNodesInOrder();
		if (!nodes.length) return;
		let codes = nodes.filter(n => n.code);
		let withMemo = codes.filter(n => this.qda.getCodeMeta(this.libraryID, n.code).memo).length;
		let lines = [
			`# Codebook — ${this.libraryName()}`,
			"",
			`- **Library:** ${this.libraryName()}`,
			`- **Code prefix:** \`${this.qda.prefix}\``,
			`- **Exported:** ${new Date().toLocaleString()}`,
			`- **Codes:** ${codes.length} (${withMemo} with a memo)`,
			`- **Segment counts from:** ${this.scopeDescription()}`,
			"",
			"## Overview",
			"",
			"| Code | Segments | With subcodes | Color | Memo |",
			"| --- | ---: | ---: | --- | :---: |"
		];
		for (let node of nodes) {
			let meta = node.code ? this.qda.getCodeMeta(this.libraryID, node.code) : null;
			let indent = "&nbsp;&nbsp;&nbsp;&nbsp;".repeat(node.depth);
			let name = markdownCell(node.name) + (node.code ? "" : " *(group)*");
			lines.push(`| ${indent}${node.depth ? "↳ " : ""}${name} `
				+ `| ${node.code ? node.direct.size : ""} `
				+ `| ${node.sorted.length ? node.total.size : ""} `
				+ `| ${meta && meta.color ? markdownCell(this.qda.colorName(meta.color)) : ""} `
				+ `| ${meta && meta.memo ? "✓" : ""} |`);
		}
		lines.push("", "## Code definitions", "");
		for (let node of codes) {
			let meta = this.qda.getCodeMeta(this.libraryID, node.code);
			let facts = [`Segments: ${node.direct.size}`];
			if (node.sorted.length) facts.push(`with subcodes: ${node.total.size}`);
			if (meta.color) facts.push(`color: ${this.qda.colorName(meta.color)}`);
			lines.push(`### ${this.nodeLabel(node)}`, "", `*${facts.join(" · ")}*`, "");
			lines.push(meta.memo ? meta.memo.replace(/\r\n?/g, "\n").trim() : "*No memo.*", "");
		}
		let name = await this.saveTextFile({
			title: "Export codebook as Markdown",
			defaultName: `qda-codebook-${isoDate()}.md`,
			filterLabel: "Markdown",
			extension: ".md",
			content: lines.join("\n").trim() + "\n"
		});
		if (name) this.setStatus(`Exported the codebook (${codes.length} code(s)) to ${name}.`);
	},

	async exportCodebookJSON() {
		let codes = this.qda.allCodes(this.libraryID)
			.sort((a, b) => this.collator.compare(this.qda.codeLabel(a), this.qda.codeLabel(b)));
		if (!codes.length) return;
		let data = {
			qdaCodesExport: 1,
			prefix: this.qda.prefix,
			exportedAt: new Date().toISOString(),
			library: this.libraryName(),
			codes,
			meta: this.codebookMeta(),
			pinned: this.qda.pinnedCodes(this.libraryID)
		};
		let name = await this.saveTextFile({
			title: "Export codebook as JSON",
			defaultName: `qda-codebook-${isoDate()}.json`,
			filterLabel: "JSON",
			extension: ".json",
			content: JSON.stringify(data, null, "\t") + "\n"
		});
		if (name) this.setStatus(`Exported the codebook (${codes.length} code(s)) to ${name}.`);
	},

	// REFI-QDA Codebook (urn:QDA-XML:codebook:1.0), readable by MAXQDA, NVivo,
	// ATLAS.ti and other QDA software. Levels without a code of their own are
	// exported as non-codable codes.
	codebookQDC() {
		let lines = [
			'<?xml version="1.0" encoding="utf-8"?>',
			'<CodeBook xmlns="urn:QDA-XML:codebook:1.0" origin="QDA Codes for Zotero">',
			"\t<Codes>"
		];
		let count = 0;
		let emit = (node, depth) => {
			let indent = "\t".repeat(depth);
			let meta = node.code ? this.qda.getCodeMeta(this.libraryID, node.code) : { color: null, memo: "" };
			let attrs = `guid="${newGUID()}" name="${escapeXML(node.name)}" isCodable="${node.code ? "true" : "false"}"`;
			if (meta.color) attrs += ` color="${escapeXML(meta.color.toUpperCase())}"`;
			if (node.code) count++;
			if (!meta.memo && !node.sorted.length) {
				lines.push(`${indent}<Code ${attrs}/>`);
				return;
			}
			lines.push(`${indent}<Code ${attrs}>`);
			if (meta.memo) {
				lines.push(`${indent}\t<Description>${escapeXML(meta.memo)}</Description>`);
			}
			for (let child of node.sorted) emit(child, depth + 1);
			lines.push(`${indent}</Code>`);
		};
		for (let node of (this.tree ? this.tree.sorted : [])) emit(node, 2);
		lines.push("\t</Codes>", "</CodeBook>");
		return { xml: lines.join("\r\n") + "\r\n", count };
	},

	async exportCodebookQDC() {
		if (!this.tree || !this.tree.sorted.length) return;
		let { xml, count } = this.codebookQDC();
		let name = await this.saveTextFile({
			title: "Export codebook as REFI-QDA",
			defaultName: `qda-codebook-${isoDate()}.qdc`,
			filterLabel: "REFI-QDA Codebook (*.qdc)",
			extension: ".qdc",
			content: xml
		});
		if (name) this.setStatus(`Exported the codebook (${count} code(s)) as REFI-QDA to ${name}.`);
	},

	// ----- Codebook imports -----

	canImport() {
		let library = Zotero.Libraries.get(this.libraryID);
		if (library && library.editable) return true;
		Services.prompt.alert(window, "Import codebook", "This library is read-only.");
		return false;
	},

	async importCodebookJSON() {
		if (!this.canImport()) return;
		let file = await this.openTextFile({
			title: "Import codebook from JSON",
			filterLabel: "QDA Codes codebook (*.json)",
			pattern: "*.json"
		});
		if (!file) return;
		let data;
		try {
			data = JSON.parse(file.text);
		}
		catch (e) {
			Services.prompt.alert(window, "Import codebook", `“${file.name}” isn't a valid JSON file.\n\n${e.message || e}`);
			return;
		}
		if (!data || typeof data != "object" || data.qdaCodesExport != 1 || !Array.isArray(data.codes)) {
			Services.prompt.alert(window, "Import codebook",
				`“${file.name}” isn't a codebook exported by QDA Codes (Export codebook as JSON…).`);
			return;
		}
		// Codes lose the file's prefix and get this library's (in makeCode)
		let filePrefix = typeof data.prefix == "string" ? data.prefix : "";
		let pathOf = (code) => {
			let path = String(code || "").trim();
			if (filePrefix && path.toLowerCase().startsWith(filePrefix.toLowerCase())) {
				path = path.slice(filePrefix.length);
			}
			return path;
		};
		let meta = data.meta && typeof data.meta == "object" ? data.meta : {};
		let entries = [];
		for (let code of data.codes) {
			if (typeof code != "string") continue;
			let path = pathOf(code);
			let record = meta[this.qda.metaKey(path)];
			let live = record && typeof record == "object" && !record.removed;
			entries.push({
				path,
				color: live ? record.color : null,
				memo: live && typeof record.memo == "string" ? record.memo : ""
			});
		}
		let pinned = Array.isArray(data.pinned)
			? data.pinned.filter(c => typeof c == "string").map(pathOf)
			: [];
		await this.importCodebookEntries(entries, { fileName: file.name, pinned });
	},

	async importCodebookQDC() {
		if (!this.canImport()) return;
		let file = await this.openTextFile({
			title: "Import codebook from REFI-QDA",
			filterLabel: "REFI-QDA Codebook (*.qdc)",
			pattern: "*.qdc"
		});
		if (!file) return;
		let entries;
		try {
			entries = this.parseQDC(file.text);
		}
		catch (e) {
			Services.prompt.alert(window, "Import codebook", `“${file.name}” can't be read as a REFI-QDA codebook.\n\n${e.message || e}`);
			return;
		}
		await this.importCodebookEntries(entries, { fileName: file.name });
	},

	// The codes of a REFI-QDA codebook as [{ path, color, memo }]. Nested
	// <Code> elements become levels ("parent/child"); a "/" inside a name
	// becomes "-". Codes marked isCodable="false" are only imported when they
	// have no subcodes (otherwise their subcodes create the level).
	parseQDC(xml) {
		let doc = new DOMParser().parseFromString(xml, "application/xml");
		let root = doc.documentElement;
		if (!root || root.localName == "parsererror" || doc.getElementsByTagName("parsererror").length) {
			let error = doc.getElementsByTagName("parsererror")[0];
			throw new Error("The file isn't valid XML."
				+ (error ? "\n" + error.textContent.split("\n")[0] : ""));
		}
		let codesElement = [...doc.getElementsByTagNameNS("*", "Codes")][0];
		if (!codesElement) {
			throw new Error("The file has no <Codes> element.");
		}
		let childrenNamed = (el, name) => [...el.children].filter(c => c.localName == name);
		let entries = [];
		let walk = (el, parents) => {
			for (let codeEl of childrenNamed(el, "Code")) {
				let name = (codeEl.getAttribute("name") || "").replace(/\s+/g, " ").trim()
					.replace(/\s*\/\s*/g, "-");
				if (!name) continue;
				let path = [...parents, name];
				let subcodes = childrenNamed(codeEl, "Code");
				let codable = codeEl.getAttribute("isCodable") != "false";
				if (codable || !subcodes.length) {
					let description = childrenNamed(codeEl, "Description")[0];
					entries.push({
						path: path.join(this.qda.HIERARCHY_SEPARATOR),
						color: this.qda.normalizeColor(codeEl.getAttribute("color")),
						memo: description ? description.textContent : ""
					});
				}
				walk(codeEl, path);
			}
		};
		walk(codesElement, []);
		if (!entries.length) {
			throw new Error("The file has no codes.");
		}
		return entries;
	},

	// Shows what importing `entries` would change, asks, then merges them into
	// the codebook. Nothing is deleted; colors and memos that differ from the
	// library's are only replaced when the user chooses so.
	async importCodebookEntries(entries, { fileName, pinned = null }) {
		let plan = this.qda.planCodebookImport(this.libraryID, entries);
		let library = this.libraryName();
		let conflicts = plan.colorConflicts + plan.memoConflicts;
		let restorePins = pinned && pinned.length && !this.qda.pinnedCodes(this.libraryID).length;
		if (!plan.newCodes && !plan.colorsAdded && !plan.memosAdded && !conflicts && !restorePins) {
			Services.prompt.alert(window, "Import codebook",
				`Nothing to import: the ${plan.items.length} code(s) in “${fileName}” are already in the codebook `
				+ "of this library, with the same colors and memos.");
			return;
		}
		let lines = [
			`• ${plan.items.length} code(s) in the file`,
			`• ${plan.newCodes} new code(s) will be added to the codebook`,
			`• ${plan.colorsAdded} color(s) and ${plan.memosAdded} memo(s) will be added to codes that have none`
		];
		if (restorePins) {
			lines.push(`• the file's pinned codes will fill the quick-code slots (none are pinned here)`);
		}
		if (conflicts) {
			lines.push(`• ${plan.colorConflicts} color(s) and ${plan.memoConflicts} memo(s) in the file `
				+ "differ from the ones in this library");
		}
		let message = `Import the codebook from “${fileName}” into “${library}” (prefix ${this.qda.prefix})?\n\n`
			+ lines.join("\n")
			+ "\n\nExisting codes are never deleted or renamed, and no annotation is changed."
			+ (conflicts
				? "\n\nKeep mine: keep this library's colors and memos where they differ.\n"
					+ "Use the file's: replace them with the ones in the file."
				: "");
		let prompt = Services.prompt;
		// Cancel is the second button: the default, and what Esc and closing give
		let flags = prompt.BUTTON_POS_0 * prompt.BUTTON_TITLE_IS_STRING
			+ prompt.BUTTON_POS_1 * prompt.BUTTON_TITLE_CANCEL
			+ prompt.BUTTON_POS_1_DEFAULT;
		if (conflicts) flags += prompt.BUTTON_POS_2 * prompt.BUTTON_TITLE_IS_STRING;
		let button = prompt.confirmEx(window, "Import codebook", message, flags,
			conflicts ? "Import, keep mine" : "Import", null, conflicts ? "Import, use the file's" : null, null, {});
		if (button != 0 && button != 2) return;
		let replace = button == 2;

		let stats = this.qda.applyCodebookImport(plan, { replace, pinned: restorePins ? pinned : null });
		let parts = [`${stats.codes} new code(s)`, `${stats.colors} color(s)`, `${stats.memos} memo(s)`];
		if (stats.pinned) parts.push(`${stats.pinned} pinned code(s)`);
		let hidden = stats.codes && this.$("hide-empty").checked ? " New codes have no segments yet: uncheck “Hide codes without segments” to see them." : "";
		this.setStatus(`Imported from ${fileName}: ${parts.join(", ")}.${hidden}`);
	}
};

window.QDAPanel = QDAPanel;

window.addEventListener("load", () => {
	QDAPanel.init().catch((e) => {
		Zotero.logError(e);
		QDAPanel.setStatus("Error opening the panel: " + e);
	});
});
window.addEventListener("unload", () => QDAPanel.destroy());
