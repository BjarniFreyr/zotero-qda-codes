/* global ChromeUtils, Services, PathUtils, window, document */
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
	listedSegments: [], // segments shown on the right, in display order
	selectedSegmentIDs: new Set(), // segments picked on the right
	anchorSegmentID: null, // start of a Shift+click range
	expanded: new Set(),
	filterText: "",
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
		this.$("code-filter").addEventListener("input", (event) => {
			this.filterText = fold(event.target.value.trim());
			this.renderTree();
		});
		this.$("hide-empty").addEventListener("change", () => this.renderTree());
		this.$("codes-expand").addEventListener("click", () => this.expandAll());
		this.$("codes-collapse").addEventListener("click", () => this.collapseAll());
		this.$("code-tree").addEventListener("keydown", (event) => {
			if (event.key == "F2" && this.selectedPaths.size == 1) {
				event.preventDefault();
				let node = this.nodesByPath.get([...this.selectedPaths][0]);
				if (node) this.renameNode(node);
			}
		});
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
				search.focus();
				search.select();
			}
		});
		this.$("include-children").addEventListener("change", () => this.renderSegments());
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
		});
		// The list of open documents changes when the user opens/closes tabs
		window.addEventListener("focus", () => this.fillScopeMenu());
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
			let item = Zotero.Items.get(annID);
			if (!item || !item.isAnnotation()) continue;
			let attachment = item.parentItem;
			if (!attachment || attachment.deleted) continue;
			let top = attachment.parentItem || attachment;
			if (top.deleted) continue;

			if (!this.docs.has(top.id)) {
				this.docs.set(top.id, { title: this.docTitle(attachment) });
			}
			segments.push({
				id: item.id,
				key: item.key,
				item,
				attachmentID: attachment.id,
				topID: top.id,
				type: item.annotationType,
				text: item.annotationText || "",
				comment: item.annotationComment || "",
				page: item.annotationPageLabel || "",
				color: item.annotationColor || "#ffd400",
				sortIndex: item.annotationSortIndex || "",
				codes: codes.sort(this.collator.compare)
			});
		}
		this.allSegments = segments;
	},

	segmentsInScope() {
		if (this.scope == "library") {
			return this.allSegments;
		}
		if (this.scope.startsWith("doc:")) {
			let attachmentID = parseInt(this.scope.slice(4));
			return this.allSegments.filter(s => s.attachmentID == attachmentID);
		}
		if (this.scope.startsWith("collection:")) {
			let collection = Zotero.Collections.get(parseInt(this.scope.slice(11)));
			if (!collection) return [];
			let ids = new Set();
			let add = (c) => {
				for (let id of c.getChildItems(true)) ids.add(id);
				for (let sub of c.getChildCollections()) add(sub);
			};
			add(collection);
			return this.allSegments.filter(s => ids.has(s.topID) || ids.has(s.attachmentID));
		}
		return this.allSegments;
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
		// Keep the picked codes, the picked segments and the scroll position, so
		// coding from the panel doesn't make the list jump.
		this.applyScope({ keepScroll: true });
		if (!quiet) this.setStatus("");
	},

	applyScope({ keepScroll = false } = {}) {
		this.scopeSegments = this.segmentsInScope();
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

	renderTree() {
		let container = this.$("code-tree");
		let scrollTop = container.scrollTop;
		container.replaceChildren();
		if (!this.tree || !this.tree.sorted.length) {
			container.append(h("div", { className: "empty-state", text: "No codes found." }));
			return;
		}
		let render = (node) => {
			if (!this.nodeVisible(node)) return;
			let hasChildren = node.sorted.length > 0;
			let open = hasChildren && (this.expanded.has(node.path) || !!this.filterText);
			let classes = ["node-row"];
			if (this.selectedPaths.has(node.path)) classes.push("selected");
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
			let row = h("div", {
					className: classes.join(" "),
					title: tooltip + "\nCtrl+click adds this code to the selection",
					"data-path": node.path,
					style: `padding-left: ${node.depth * 16 + 4}px`
				},
				twisty,
				h("span", { className: "node-name", text: node.name }),
				h("span", { className: "node-count", text: String(node.total.size) })
			);
			row.addEventListener("click", (event) => {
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
			if (open) {
				for (let child of node.sorted) render(child);
			}
		};
		for (let node of this.tree.sorted) render(node);
		container.scrollTop = scrollTop;
	},

	// Plain click picks only this code; with `toggle` (Ctrl+click) the code is
	// added to or removed from the picked codes, and their segments are summed.
	selectNode(path, { reveal = false, toggle = false } = {}) {
		if (toggle) {
			if (this.selectedPaths.has(path)) this.selectedPaths.delete(path);
			else this.selectedPaths.add(path);
		}
		else {
			this.selectedPaths = new Set([path]);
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
		let editable = Zotero.Libraries.get(this.libraryID).editable;
		add("Rename code…", () => setTimeout(() => this.renameNode(node), 0),
			Object.assign({ acceltext: "F2" }, editable ? {} : { disabled: "true" }));
		popup.appendChild(document.createXULElement("menuseparator"));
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

	// Renames a code (and its subcodes, which move along with it) on every
	// annotation of the library. A "/" in the new name changes the level.
	async renameNode(node) {
		if (!Zotero.Libraries.get(this.libraryID).editable) return;
		let separator = this.qda.HIERARCHY_SEPARATOR;
		let inSubtree = path => path == node.path || path.startsWith(node.path + separator);
		// Every code in the branch, with its variants in other case or spacing
		let codes = [...this.nodesByPath.values()]
			.filter(n => inSubtree(n.path))
			.flatMap(n => n.codes);
		if (!codes.length) return;
		let codeSet = new Set(codes);
		let annotations = this.allSegments.filter(s => s.codes.some(c => codeSet.has(c))).length;

		let subcodes = [...this.nodesByPath.values()]
			.filter(n => n.code && n != node && inSubtree(n.path)).length;
		let message = `New name for “${this.nodeLabel(node)}”.\n\n`
			+ `Use “${separator}” for levels (for example “theme${separator}subtheme”).`
			+ (subcodes ? ` Its ${subcodes} subcode(s) move along with it.` : "")
			+ `\nThe code is renamed on ${annotations} annotation(s) in the whole library.`;
		let input = { value: node.path };
		let ok = Services.prompt.prompt(window, "Rename code", message, input, null, { value: false });
		if (!ok) return;
		let newPath = input.value.trim();
		let prefix = this.qda.prefix;
		if (newPath.toLowerCase().startsWith(prefix.toLowerCase())) {
			newPath = newPath.slice(prefix.length);
		}
		newPath = newPath.split(separator).map(p => p.trim()).filter(Boolean).join(separator);
		if (!newPath || newPath == node.path) return;
		if (newPath.toLowerCase().startsWith(node.path.toLowerCase() + separator)) {
			Services.prompt.alert(window, "Rename code", "A code can't be moved inside itself.");
			return;
		}

		// Existing codes, to merge into them (whatever their case or spacing)
		let existing = new Map();
		for (let code of this.qda.allCodes(this.libraryID)) {
			if (!codeSet.has(code)) existing.set(this.qda.codeKey(code), code);
		}
		// The levels below the renamed code, taken from each code's own parts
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
		if (!renames.length) return;
		if (merges.length) {
			let list = merges.map(c => "• " + this.qda.codePathLabel(c)).join("\n");
			let merge = Services.prompt.confirm(window, "Merge codes",
				`These codes already exist, and the renamed ones will be merged into them:\n\n${list}\n\nContinue?`);
			if (!merge) return;
		}

		this.setStatus("Renaming…");
		let skipped = 0;
		try {
			skipped = await this.qda.renameCodes(this.libraryID, renames);
		}
		catch (e) {
			Zotero.logError(e);
			await this.reload({ quiet: true });
			this.setStatus("Error renaming the code: " + e);
			return;
		}
		// Keep the renamed branch picked and open (tree paths join node names,
		// so slicing them by levels is safe)
		let movePath = path => (inSubtree(path)
			? [newPath, ...path.split(separator).slice(levels)].join(separator)
			: path);
		this.selectedPaths = new Set([...this.selectedPaths].map(movePath));
		this.expanded = new Set([...this.expanded].map(movePath));
		let parts = newPath.split(separator);
		for (let i = 1; i < parts.length; i++) {
			this.expanded.add(parts.slice(0, i).join(separator));
		}
		await this.reload({ quiet: true });
		this.setStatus(`Code “${this.nodeLabel(node)}” renamed to “${newPath.split(separator).join(" › ")}”`
			+ ` (${annotations} annotation(s)).`
			+ (skipped ? ` ${skipped} item(s) you can't edit kept the old name.` : ""));
	},

	pathForCode(code) {
		return this.codeToPath.get(code) || null;
	},

	// The tree path matching `path` regardless of case, or null
	canonicalPath(path) {
		return this.nodesByPath.has(path) ? path : this.pathsByKey.get(path.toLowerCase()) || null;
	},

	selectedNodes() {
		return [...this.selectedPaths]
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

	// ---------- Segments ----------

	// Segments of all picked codes, each listed once
	selectedSegments() {
		let includeChildren = this.$("include-children").checked;
		let ids = new Set();
		for (let node of this.selectedNodes()) {
			for (let id of (includeChildren ? node.total : node.direct)) ids.add(id);
		}
		let segments = [...ids].map(id => this.segmentsByID.get(id)).filter(Boolean);
		return this.sortSegments(segments);
	},

	sortSegments(segments) {
		return segments.sort((a, b) => {
			if (a.topID != b.topID) {
				return this.collator.compare(this.docs.get(a.topID).title, this.docs.get(b.topID).title);
			}
			if (a.attachmentID != b.attachmentID) return a.attachmentID - b.attachmentID;
			return a.sortIndex < b.sortIndex ? -1 : a.sortIndex > b.sortIndex ? 1 : 0;
		});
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
		let parts = [];
		if (nodes.length) {
			parts.push((nodes.length == 1 ? "Code: " : "Codes: ") + this.codesLabel(nodes, separator));
		}
		let query = this.$("segment-search").value.trim();
		if (this.search) {
			parts.push(nodes.length ? `search “${query}”` : `Search: “${query}”`);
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

	renderSegments({ keepScroll = false } = {}) {
		let container = this.$("segments");
		let scrollTop = container.scrollTop;
		container.replaceChildren();
		let nodes = this.selectedNodes();
		let title = this.$("segments-title");
		let searchInfo = this.$("search-info");
		this.listedSegments = [];
		searchInfo.textContent = "";

		if (!nodes.length && !this.search) {
			title.textContent = "Pick a code on the left";
			this.selectedSegmentIDs = new Set();
			this.updateSelectionUI();
			container.append(h("div", {
				className: "empty-state",
				text: "Click a code to see the segments coded with it (Ctrl+click adds more codes), "
					+ "or type in the search box to search every coded segment."
			}));
			return;
		}

		// Without a picked code, the search goes through every segment shown
		let base = nodes.length ? this.selectedSegments() : this.sortSegments([...this.segments]);
		let segments = base.filter(s => this.matchesSearch(s));
		this.listedSegments = segments;
		if (this.search) {
			searchInfo.textContent = `${segments.length} of ${base.length} segment(s) match`;
		}
		let listedIDs = new Set(segments.map(s => s.id));
		for (let id of [...this.selectedSegmentIDs]) {
			if (!listedIDs.has(id)) this.selectedSegmentIDs.delete(id);
		}

		let docCount = new Set(segments.map(s => s.topID)).size;
		title.textContent = (nodes.length ? this.codesLabel(nodes) : "All coded segments")
			+ ` — ${segments.length} segment(s) in ${docCount} document(s)`
			+ (this.activeDocs.size ? " · active documents only" : "");
		title.title = title.textContent;
		this.updateSelectionUI();

		if (!segments.length) {
			let node = nodes[0];
			let scopeName = this.activeDocs.size ? "the active documents" : "the current scope";
			container.append(h("div", {
				className: "empty-state",
				text: this.search && base.length
					? "No segments match the search."
					: nodes.length == 1 && (node.direct.size || node.total.size)
					? "No segments with this exact code. Check “Include subcodes” to see those of its subcodes."
					: nodes.length == 1
						? `No segments with this code in ${scopeName}.`
						: `No segments with these codes in ${scopeName}.`
			}));
			return;
		}

		let countByDoc = new Map();
		for (let segment of segments) {
			countByDoc.set(segment.topID, (countByDoc.get(segment.topID) || 0) + 1);
		}
		let group = null;
		let lastTopID = null;
		for (let segment of segments) {
			if (segment.topID != lastTopID) {
				lastTopID = segment.topID;
				let count = countByDoc.get(segment.topID);
				group = h("div", { className: "doc-group" },
					h("div", { className: "doc-header" },
						h("span", { className: "doc-title", text: this.docs.get(segment.topID).title }),
						h("span", { className: "doc-count", text: `${count} segment(s)` })
					)
				);
				container.append(group);
			}
			group.append(this.segmentCard(segment, nodes));
		}
		container.scrollTop = keepScroll ? scrollTop : 0;
	},

	segmentCard(segment, nodes) {
		let typeLabel = { highlight: "", underline: "underline", note: "note", text: "text", image: "image", ink: "ink" }[segment.type] || "";
		let meta = h("div", { className: "segment-meta" },
			segment.page ? h("span", { text: "p. " + segment.page }) : null,
			typeLabel ? h("span", { text: typeLabel }) : null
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
			let chip = h("span", {
				className: "chip" + (isCurrent ? " current" : ""),
				title: "Show segments for this code (Ctrl+click adds it to the picked codes)",
				text: this.qda.codeLabel(code)
			});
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
			segment.comment ? h("div", { className: "segment-comment" }, ...highlightTerms(segment.comment, terms)) : null,
			chips
		);
		card.dataset.id = segment.id;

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
			lines.push(`    Codes: ${segment.codes.map(c => this.qda.codeLabel(c)).join("; ")}`);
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
