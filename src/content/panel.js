/* global ChromeUtils, window, document */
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

// The panel's stylesheet is loaded here, with the plugin version in its URL:
// Firefox caches chrome:// stylesheets by URL until Zotero restarts, and a
// fixed URL would keep an updated plugin on its old styles.
(function loadStyleSheet() {
	let args = window.arguments && window.arguments[0];
	args = args && (args.wrappedJSObject || args);
	let url = "chrome://qdacodes/content/panel.css";
	url = args && args.qda && args.qda.styleSheetURL ? args.qda.styleSheetURL(url) : url;
	window.windowUtils.loadSheetUsingURIString(url, window.windowUtils.AUTHOR_SHEET);
})();

var QDAPanel = {
	qda: null,
	libraryID: null,
	scope: "library", // "library" | "collection:<id>" | "doc:<attachmentID>"
	allSegments: [], // every coded segment in the library
	segments: [], // segments within the current scope
	segmentsByID: new Map(),
	docs: new Map(), // topItemID -> { title, label }
	tree: null,
	nodesByPath: new Map(),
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
		let args = window.arguments && window.arguments[0];
		args = args && (args.wrappedJSObject || args);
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
			this.filterText = event.target.value.trim().toLowerCase();
			this.renderTree();
		});
		this.$("hide-empty").addEventListener("change", () => this.renderTree());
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

		let segmentsByCode = new Map();
		for (let segment of this.segments) {
			for (let code of segment.codes) {
				if (!segmentsByCode.has(code)) segmentsByCode.set(code, new Set());
				segmentsByCode.get(code).add(segment.id);
			}
		}

		let walk = (node, parentPath, depth) => {
			node.path = parentPath === null ? "" : (parentPath ? parentPath + "/" : "") + node.name;
			node.depth = depth;
			node.direct = node.code ? (segmentsByCode.get(node.code) || new Set()) : new Set();
			node.total = new Set(node.direct);
			node.sorted = this.qda.sortedChildren(node);
			for (let child of node.sorted) {
				walk(child, node.path, depth + 1);
				for (let id of child.total) node.total.add(id);
			}
			if (parentPath !== null) {
				this.nodesByPath.set(node.path, node);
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
		this.segments = this.segmentsInScope();
		this.buildTree();
		for (let path of [...this.selectedPaths]) {
			if (!this.nodesByPath.has(path)) this.selectedPaths.delete(path);
		}
		let docCount = new Set(this.segments.map(s => s.topID)).size;
		this.$("summary").textContent =
			`${this.segments.length} coded segment(s) in ${docCount} document(s)`;
		this.renderTree();
		this.renderSegments({ keepScroll });
	},

	onNotify(event, type, ids, extraData) {
		let relevant = false;
		if (type == "collection") {
			this.fillScopeMenu();
			relevant = this.scope.startsWith("collection:");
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
		if (node.path.toLowerCase().includes(this.filterText)) return true;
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

	pathForCode(code) {
		for (let [path, node] of this.nodesByPath) {
			if (node.code == code) return path;
		}
		return null;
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
		segments.sort((a, b) => {
			if (a.topID != b.topID) {
				return this.collator.compare(this.docs.get(a.topID).title, this.docs.get(b.topID).title);
			}
			if (a.attachmentID != b.attachmentID) return a.attachmentID - b.attachmentID;
			return a.sortIndex < b.sortIndex ? -1 : a.sortIndex > b.sortIndex ? 1 : 0;
		});
		return segments;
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
		this.listedSegments = [];

		if (!nodes.length) {
			title.textContent = "Pick a code on the left";
			this.selectedSegmentIDs = new Set();
			this.updateSelectionUI();
			container.append(h("div", {
				className: "empty-state",
				text: "Click a code to see the segments coded with it. Ctrl+click adds more codes."
			}));
			return;
		}

		let segments = this.selectedSegments();
		this.listedSegments = segments;
		let listedIDs = new Set(segments.map(s => s.id));
		for (let id of [...this.selectedSegmentIDs]) {
			if (!listedIDs.has(id)) this.selectedSegmentIDs.delete(id);
		}

		let docCount = new Set(segments.map(s => s.topID)).size;
		title.textContent = this.codesLabel(nodes)
			+ ` — ${segments.length} segment(s) in ${docCount} document(s)`;
		title.title = title.textContent;
		this.updateSelectionUI();

		if (!segments.length) {
			let node = nodes[0];
			container.append(h("div", {
				className: "empty-state",
				text: nodes.length == 1 && (node.direct.size || node.total.size)
					? "No segments with this exact code. Check “Include subcodes” to see those of its subcodes."
					: nodes.length == 1
						? "No segments with this code in the current scope."
						: "No segments with these codes in the current scope."
			}));
			return;
		}

		let group = null;
		let lastTopID = null;
		for (let segment of segments) {
			if (segment.topID != lastTopID) {
				lastTopID = segment.topID;
				let count = segments.filter(s => s.topID == segment.topID).length;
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

		let text = segment.text
			? h("div", { className: "segment-text", text: segment.text })
			: h("div", {
				className: "segment-text placeholder",
				text: segment.type == "image" ? "[image area]" : segment.type == "ink" ? "[ink]" : "[no text]"
			});

		let chips = h("div", { className: "segment-codes" });
		for (let code of segment.codes) {
			let nodePath = this.pathForCode(code);
			let isCurrent = nodes.some(node => node.code == code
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
			segment.comment ? h("div", { className: "segment-comment", text: segment.comment }) : null,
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
		let nodes = this.selectedNodes();
		let segments = this.actionSegments();
		if (!nodes.length || !segments.length) return;
		let heading = nodes.length == 1 ? "Code" : "Codes";
		let lines = [`${heading}: ${this.codesLabel(nodes, "; ")} (${segments.length} segment(s))`, ""];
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
		let nodes = this.selectedNodes();
		let segments = this.actionSegments();
		if (!nodes.length || !segments.length) return;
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
			let name = (nodes.length == 1 ? "Code: " : "Codes: ") + this.codesLabel(nodes, "; ");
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
