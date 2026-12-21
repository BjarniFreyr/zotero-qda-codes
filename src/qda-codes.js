/* global Zotero, Services */
"use strict";

// Assigned (without `var`) to the variable declared in bootstrap.js.
QDACodes = {
	PREF_PREFIX: "extensions.qdacodes.prefix",
	PREF_CODEBOOK: "extensions.qdacodes.codebook",
	PREF_RECENT: "extensions.qdacodes.recent",
	PREF_REPEAT_KEY: "extensions.qdacodes.repeatKey",
	PREF_PALETTE_KEY: "extensions.qdacodes.paletteKey",
	DEFAULT_PREFIX: "cod:",
	DEFAULT_REPEAT_KEY: "D",
	DEFAULT_PALETTE_KEY: "E",
	HIERARCHY_SEPARATOR: "/",
	MAX_RECENT: 8,
	RECENT_IN_MENU: 5,
	PANEL_URL: "chrome://qdacodes/content/panel.xhtml",
	PANEL_WINDOW_TYPE: "qdacodes:panel",
	MENU_ID: "qdacodes-tools-open-panel",

	id: null,
	prefix: "cod:",
	// libraryID -> Set of codes (full tag name, with prefix) used by at least one item
	used: new Map(),
	// libraryID -> Set of remembered codes (codebook), even when unused
	codebook: new Map(),
	// libraryID -> most recently applied codes (first one is the latest)
	recent: new Map(),
	READER_WINDOW_TYPE: "zotero:reader",
	notifierID: null,
	refreshTimer: null,
	pendingLibraries: new Set(),
	// While > 0, a batch edit (renameCodes) is running and refreshes wait for it
	_batchDepth: 0,
	// Standalone reader windows that have our keydown listener
	_readerWindows: new Set(),
	collator: new Intl.Collator(undefined, { sensitivity: "base", numeric: true }),

	init({ id, version }) {
		this.id = id;
		this.version = version;
		this.setDefaultPrefs();
		this.prefix = this.readPrefix();
		this.loadCodebook();
		this.loadRecent();

		// The prefix can be changed in Edit → Settings → QDA Codes
		// (debounced, in case the pref is changed several times in a row)
		this._prefixObserver = Zotero.Prefs.registerObserver(
			this.PREF_PREFIX,
			() => {
				if (this._prefixTimer) clearTimeout(this._prefixTimer);
				this._prefixTimer = setTimeout(() => {
					this._prefixTimer = null;
					this.onPrefixChanged();
				}, 1000);
			},
			true
		);

		this._onContextMenu = (event) => {
			try {
				this.onAnnotationContextMenu(event);
			}
			catch (e) {
				Zotero.logError(e);
			}
		};
		Zotero.Reader.registerEventListener(
			"createAnnotationContextMenu", this._onContextMenu, id
		);

		this._onKeyDown = (event) => {
			try {
				this.onKeyDown(event);
			}
			catch (e) {
				Zotero.logError(e);
			}
		};

		this.notifierID = Zotero.Notifier.registerObserver(
			{ notify: (event, type, ids, extraData) => this.onNotify(event, type, ids, extraData) },
			["item-tag", "tag"],
			"qdaCodes"
		);

		this.refreshAll();
		Zotero.debug("QDA Codes: started with prefix " + this.prefix);
	},

	shutdown() {
		for (let win of Services.wm.getEnumerator(this.PANEL_WINDOW_TYPE)) {
			win.close();
		}
		this.closePalettes?.();
		this.removePaletteSheets?.();
		if (this._prefixObserver) {
			Zotero.Prefs.unregisterObserver(this._prefixObserver);
		}
		if (this._prefixTimer) {
			clearTimeout(this._prefixTimer);
		}
		if (this._onContextMenu) {
			Zotero.Reader.unregisterEventListener("createAnnotationContextMenu", this._onContextMenu);
		}
		if (this.notifierID) {
			Zotero.Notifier.unregisterObserver(this.notifierID);
		}
		if (this.refreshTimer) {
			clearTimeout(this.refreshTimer);
		}
	},

	// ---------- Windows: Tools menu and keyboard shortcuts ----------

	addToAllWindows() {
		for (let win of Zotero.getMainWindows()) {
			if (win.ZoteroPane) {
				this.addToWindow(win);
			}
		}
		// Readers opened in their own window (not in a tab of the main window)
		for (let win of Services.wm.getEnumerator(this.READER_WINDOW_TYPE)) {
			this.addToReaderWindow(win);
		}
		if (this._windowListener) return;
		this._windowListener = {
			onOpenWindow: (xulWindow) => {
				let win = xulWindow.docShell.domWindow;
				win.addEventListener("load", () => {
					try {
						if (this.isReaderWindow(win)) {
							this.addToReaderWindow(win);
						}
					}
					catch (e) {
						Zotero.logError(e);
					}
				}, { once: true });
			},
			onCloseWindow: (xulWindow) => {
				let win = xulWindow.docShell.domWindow;
				if (this._readerWindows.has(win)) {
					this.removeFromReaderWindow(win);
				}
			},
			onWindowTitleChange() {}
		};
		Services.wm.addListener(this._windowListener);
	},

	removeFromAllWindows() {
		for (let win of Zotero.getMainWindows()) {
			this.removeFromWindow(win);
		}
		if (this._windowListener) {
			Services.wm.removeListener(this._windowListener);
			this._windowListener = null;
		}
		for (let win of [...this._readerWindows]) {
			this.removeFromReaderWindow(win);
		}
	},

	isReaderWindow(win) {
		return win.document.documentElement.getAttribute("windowtype") == this.READER_WINDOW_TYPE;
	},

	addToReaderWindow(win) {
		if (this._readerWindows.has(win)) return;
		win.addEventListener("keydown", this._onKeyDown, true);
		this._readerWindows.add(win);
	},

	removeFromReaderWindow(win) {
		try {
			win.removeEventListener("keydown", this._onKeyDown, true);
		}
		catch (e) {}
		this._readerWindows.delete(win);
	},

	addToWindow(win) {
		let doc = win.document;
		if (doc.getElementById(this.MENU_ID)) return;
		let toolsPopup = doc.getElementById("menu_ToolsPopup");
		if (!toolsPopup) return;
		let menuitem = doc.createXULElement("menuitem");
		menuitem.id = this.MENU_ID;
		menuitem.setAttribute("label", "QDA Codes Panel");
		menuitem.addEventListener("command", () => this.openPanel());
		toolsPopup.appendChild(menuitem);
		// Keys typed inside the reader (including the PDF/EPUB view, which lives
		// in a nested iframe) pass through the main window in the capture phase.
		win.addEventListener("keydown", this._onKeyDown, true);
	},

	removeFromWindow(win) {
		win.document.getElementById(this.MENU_ID)?.remove();
		win.removeEventListener("keydown", this._onKeyDown, true);
	},

	shortcutKey(pref, fallback) {
		let value = Zotero.Prefs.get(pref, true);
		return (typeof value == "string" && /^[A-Za-z]$/.test(value) ? value : fallback).toUpperCase();
	},

	shortcutLabel(pref, fallback) {
		let mod = Zotero.isMac ? "⌘⇧" : "Ctrl+Shift+";
		return mod + this.shortcutKey(pref, fallback);
	},

	// Ctrl+Shift+D: reapply the last code; Ctrl+Shift+E: open the code picker.
	onKeyDown(event) {
		let mod = Zotero.isMac ? event.metaKey : event.ctrlKey;
		if (!mod || !event.shiftKey || event.altKey) return;
		let code = event.code || "";
		let action = null;
		if (code == "Key" + this.shortcutKey(this.PREF_REPEAT_KEY, this.DEFAULT_REPEAT_KEY)) {
			action = "repeat";
		}
		else if (code == "Key" + this.shortcutKey(this.PREF_PALETTE_KEY, this.DEFAULT_PALETTE_KEY)) {
			action = "palette";
		}
		if (!action) return;

		let win = event.currentTarget;
		let reader = this.getActiveReader(win);
		if (!reader) return; // outside the reader, don't interfere with anything
		event.preventDefault();
		event.stopPropagation();

		let { libraryID, items } = this.getSelectedAnnotations(reader);
		if (!items.length) {
			this.toast(win, "Select an annotation first.");
			return;
		}
		if (action == "repeat") {
			this.repeatLastCode(win, libraryID, items);
		}
		else {
			this.openPalette(reader, items, this.readerCenterPos(reader));
		}
	},

	getActiveReader(win) {
		let readers = Zotero.Reader._readers || [];
		if (!win.Zotero_Tabs) {
			// Standalone reader window: one reader, which lives in this window
			return readers.find(r => r._window === win) || null;
		}
		let tabID = win.Zotero_Tabs.selectedID;
		if (!tabID) return null;
		return readers.find(r => r.tabID == tabID) || null;
	},

	getSelectedAnnotations(reader) {
		let readerItem = reader._item || Zotero.Items.get(reader.itemID);
		let libraryID = readerItem ? readerItem.libraryID : null;
		let keys = [];
		try {
			// The reader state lives in the iframe: copy the keys into an array of our own
			keys = Array.from(reader._internalReader._state.selectedAnnotationIDs || [], k => String(k));
		}
		catch (e) {
			Zotero.logError(e);
		}
		return { libraryID, items: this.annotationItems(libraryID, keys) };
	},

	annotationItems(libraryID, keys) {
		if (!libraryID) return [];
		let library = Zotero.Libraries.get(libraryID);
		if (!library || !library.editable) return [];
		return keys
			.map(key => Zotero.Items.getByLibraryAndKey(libraryID, key))
			.filter(item => item && item.isAnnotation() && item.isEditable());
	},

	async repeatLastCode(win, libraryID, items) {
		let last = this.recentCodes(libraryID)[0];
		if (!last) {
			this.toast(win, "No code has been applied yet.");
			return;
		}
		let missing = items.filter(item => !item.hasTag(last));
		let label = this.codePathLabel(last);
		if (!missing.length) {
			this.toast(win, `Already coded: ${label}`);
			return;
		}
		await this.toggleCode(missing, last, false);
		this.toast(win, `Code applied: ${label}`);
	},

	toast(win, text) {
		try {
			let parent = win && !win.closed ? win : Zotero.getMainWindow();
			let progressWin = new Zotero.ProgressWindow({ window: parent, closeOnClick: true });
			progressWin.changeHeadline("QDA Codes");
			progressWin.addDescription(text);
			progressWin.show();
			progressWin.startCloseTimer(2200);
		}
		catch (e) {
			Zotero.logError(e);
		}
	},

	// Items in the reader's context menu are called from inside the reader's
	// iframe (content). Opening a Zotero window directly from that call stack
	// crashes Zotero, so the action is deferred to a fresh task on the main
	// window, outside the reader's code.
	runInChrome(fn, delay = 50) {
		let win = Zotero.getMainWindow();
		let run = () => {
			try {
				fn();
			}
			catch (e) {
				Zotero.logError(e);
			}
		};
		if (win) {
			win.setTimeout(run, delay);
		}
		else {
			setTimeout(run, delay);
		}
	},

	// Opens (or brings to front) the panel window. `options.attachmentID`
	// sets the initial scope to that document.
	openPanel(options = {}) {
		let existing = Services.wm.getMostRecentWindow(this.PANEL_WINDOW_TYPE);
		if (existing) {
			existing.focus();
			if (options.attachmentID && existing.QDAPanel) {
				existing.QDAPanel.setDocumentScope(options.attachmentID);
			}
			return;
		}
		// From a standalone reader window, the main window may be closed
		let mainWin = Zotero.getMainWindow() || Services.wm.getMostRecentWindow(this.READER_WINDOW_TYPE);
		if (!mainWin) return;
		let args = { qda: this, options };
		args.wrappedJSObject = args;
		mainWin.openDialog(
			this.PANEL_URL,
			"qdacodes-panel",
			"chrome,resizable,centerscreen,dialog=no",
			args
		);
	},

	// ---------- Codes and cache ----------

	// Default values, so the settings pane shows them when the user never set one
	setDefaultPrefs() {
		let defaults = Services.prefs.getDefaultBranch("");
		defaults.setStringPref(this.PREF_PREFIX, this.DEFAULT_PREFIX);
		defaults.setStringPref(this.PREF_REPEAT_KEY, this.DEFAULT_REPEAT_KEY);
		defaults.setStringPref(this.PREF_PALETTE_KEY, this.DEFAULT_PALETTE_KEY);
	},

	readPrefix() {
		let value = Zotero.Prefs.get(this.PREF_PREFIX, true);
		value = typeof value == "string" ? value.trim() : "";
		return value || this.DEFAULT_PREFIX;
	},

	onPrefixChanged() {
		let prefix = this.readPrefix();
		if (prefix == this.prefix) return;
		this.prefix = prefix;
		Zotero.debug("QDA Codes: prefix changed to " + prefix);
		this.closePalettes?.();
		this.used = new Map();
		this.loadCodebook();
		this.loadRecent();
		this.refreshAll().then(() => {
			for (let win of Services.wm.getEnumerator(this.PANEL_WINDOW_TYPE)) {
				win.QDAPanel?.reload();
			}
		}).catch(e => Zotero.logError(e));
	},

	// Lower case without accents, for every search and filter
	fold(str) {
		return String(str || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
	},

	isCode(tagName) {
		return typeof tagName == "string"
			&& tagName.length > this.prefix.length
			&& tagName.toLowerCase().startsWith(this.prefix.toLowerCase());
	},

	// "cod: us/sources" -> "us/sources"
	codeLabel(tagName) {
		return tagName.slice(this.prefix.length).trim();
	},

	codeParts(tagName) {
		let parts = this.codeLabel(tagName).split(this.HIERARCHY_SEPARATOR).map(p => p.trim());
		return parts.some(p => !p) ? [this.codeLabel(tagName)] : parts;
	},

	// "cod: us/sources" -> "us › sources"
	codePathLabel(tagName) {
		return this.codeParts(tagName).join(" › ");
	},

	// Key for comparing codes regardless of case and spacing
	codeKey(tagName) {
		return this.codeParts(tagName).join("/").toLowerCase();
	},

	loadCodebook() {
		this.codebook = new Map();
		try {
			let json = Zotero.Prefs.get(this.PREF_CODEBOOK, true);
			let data = json ? JSON.parse(json) : {};
			for (let [libraryID, codes] of Object.entries(data)) {
				this.codebook.set(parseInt(libraryID), new Set(codes.filter(c => this.isCode(c))));
			}
		}
		catch (e) {
			Zotero.logError(e);
		}
	},

	// Stored data whose entries use a different prefix, kept as-is so that
	// switching the prefix back and forth doesn't lose them.
	storedForOtherPrefixes(pref) {
		let kept = {};
		try {
			let json = Zotero.Prefs.get(pref, true);
			for (let [libraryID, codes] of Object.entries(json ? JSON.parse(json) : {})) {
				let others = (codes || []).filter(c => !this.isCode(c));
				if (others.length) kept[libraryID] = others;
			}
		}
		catch (e) {
			Zotero.logError(e);
		}
		return kept;
	},

	saveCodebook() {
		let data = this.storedForOtherPrefixes(this.PREF_CODEBOOK);
		for (let [libraryID, codes] of this.codebook) {
			if (codes.size) {
				data[libraryID] = [...(data[libraryID] || []), ...codes];
			}
		}
		Zotero.Prefs.set(this.PREF_CODEBOOK, JSON.stringify(data), true);
	},

	rememberCodes(libraryID, codes) {
		if (!this.codebook.has(libraryID)) {
			this.codebook.set(libraryID, new Set());
		}
		let book = this.codebook.get(libraryID);
		let changed = false;
		for (let code of codes) {
			if (!book.has(code)) {
				book.add(code);
				changed = true;
			}
		}
		if (changed) {
			this.saveCodebook();
		}
	},

	loadRecent() {
		this.recent = new Map();
		try {
			let json = Zotero.Prefs.get(this.PREF_RECENT, true);
			let data = json ? JSON.parse(json) : {};
			for (let [libraryID, codes] of Object.entries(data)) {
				this.recent.set(parseInt(libraryID), codes.filter(c => this.isCode(c)));
			}
		}
		catch (e) {
			Zotero.logError(e);
		}
	},

	pushRecent(libraryID, code) {
		let list = (this.recent.get(libraryID) || []).filter(c => c != code);
		list.unshift(code);
		this.recent.set(libraryID, list.slice(0, this.MAX_RECENT));
		this.saveRecent();
	},

	saveRecent() {
		let data = this.storedForOtherPrefixes(this.PREF_RECENT);
		for (let [id, codes] of this.recent) {
			data[id] = [...codes, ...(data[id] || [])];
		}
		Zotero.Prefs.set(this.PREF_RECENT, JSON.stringify(data), true);
	},

	// The tag name of `code` with its path replaced by `path`, keeping the
	// library's spacing after the prefix ("cod: a/b" -> "cod: c/d")
	codeWithPath(code, path) {
		let head = code.slice(0, this.prefix.length);
		if (code.charAt(this.prefix.length) == " ") head += " ";
		return head + path;
	},

	// Renames codes on every annotation of the library, and in the codebook and
	// recent codes. `renames` is a list of [oldCode, newCode]; when newCode
	// already exists, the two codes are merged. Every item is changed in a
	// single transaction, so an error leaves none of them renamed. Returns the
	// number of items left unchanged because they aren't editable.
	async renameCodes(libraryID, renames) {
		let library = Zotero.Libraries.get(libraryID);
		if (!library || !library.editable) {
			throw new Error("This library is read-only.");
		}
		renames = renames.filter(([oldCode, newCode]) => oldCode != newCode);
		let skipped = new Set();
		this._batchDepth++;
		try {
			// Tag colors set in Zotero's tag selector move to the new name, as
			// Zotero.Tags.rename() does
			let colors = [];
			for (let [oldCode, newCode] of renames) {
				let color = Zotero.Tags.getColor(libraryID, oldCode);
				if (color && !Zotero.Tags.getColor(libraryID, newCode)) {
					colors.push([oldCode, newCode, color]);
				}
			}

			// Zotero.Tags.rename() runs its own transaction, and Zotero's
			// transactions don't nest (an inner one waits for the outer one to
			// end, then times out), so the tags are replaced item by item.
			await Zotero.DB.executeTransaction(async () => {
				// Find the items of every rename before changing any of them, so
				// chained renames (moving "a/b" to "a" while "a/b/b" becomes
				// "a/b") can't rename the same item twice.
				let plans = [];
				for (let [oldCode, newCode] of renames) {
					let tagID = Zotero.Tags.getID(oldCode);
					if (!tagID) continue;
					let itemIDs = await Zotero.Tags.getTagItems(libraryID, tagID);
					plans.push({ oldCode, newCode, tagID, itemIDs: Array.from(itemIDs) });
				}
				let oldTagIDs = plans.map(plan => plan.tagID);
				let plansByItem = new Map();
				for (let plan of plans) {
					for (let itemID of plan.itemIDs) {
						if (!plansByItem.has(itemID)) plansByItem.set(itemID, []);
						plansByItem.get(itemID).push(plan);
					}
				}
				if (plansByItem.size) {
					let items = await Zotero.Items.getAsync([...plansByItem.keys()]);
					await Zotero.Items.loadDataTypes(items, ["tags"]);
					for (let item of items) {
						if (!item.isEditable()) {
							skipped.add(item.id);
							continue;
						}
						let itemPlans = plansByItem.get(item.id);
						// Keep each tag's type (manual or automatic), as replaceTag() does
						let types = new Map(item.getTags().map(t => [t.tag, t.type || 0]));
						// Every old code goes first, then the new ones are added: a code
						// that is both renamed and the target of another rename stays
						for (let plan of itemPlans) {
							item.removeTag(plan.oldCode);
						}
						for (let plan of itemPlans) {
							if (!item.hasTag(plan.newCode)) {
								item.addTag(plan.newCode, types.get(plan.oldCode) || 0);
							}
						}
						await item.save();
					}
				}
				// Old tags that no item uses anymore
				if (oldTagIDs.length) {
					await Zotero.Tags.purge(oldTagIDs);
				}
			});

			if (colors.length) {
				await Zotero.DB.executeTransaction(async () => {
					for (let [oldCode, newCode, color] of colors) {
						await Zotero.Tags.setColor(libraryID, oldCode);
						await Zotero.Tags.setColor(libraryID, newCode, color.color, color.position);
					}
				});
			}

			let map = new Map(renames);
			let book = this.codebook.get(libraryID);
			if (book) {
				this.codebook.set(libraryID, new Set([...book].map(c => map.get(c) || c)));
				this.saveCodebook();
			}
			let recent = this.recent.get(libraryID);
			if (recent) {
				this.recent.set(libraryID, [...new Set(recent.map(c => map.get(c) || c))]);
				this.saveRecent();
			}
		}
		finally {
			// One refresh for the whole batch, instead of one per notification
			this._batchDepth--;
			this.pendingLibraries.delete(libraryID);
			try {
				await this.refreshLibrary(libraryID);
			}
			catch (e) {
				Zotero.logError(e);
			}
			if (!this._batchDepth && this.pendingLibraries.size) {
				this.scheduleRefresh();
			}
		}
		return skipped.size;
	},

	// Deletes codes: removes their tags from every item of the library, and
	// forgets them in the codebook and recent codes. Every item is changed in
	// a single transaction. Returns the number of items left unchanged because
	// they aren't editable.
	async deleteCodes(libraryID, codes) {
		let library = Zotero.Libraries.get(libraryID);
		if (!library || !library.editable) {
			throw new Error("This library is read-only.");
		}
		codes = [...new Set(codes)];
		let skipped = new Set();
		this._batchDepth++;
		try {
			let tagIDs = [];
			await Zotero.DB.executeTransaction(async () => {
				let codesByItem = new Map();
				for (let code of codes) {
					let tagID = Zotero.Tags.getID(code);
					if (!tagID) continue;
					tagIDs.push(tagID);
					for (let itemID of await Zotero.Tags.getTagItems(libraryID, tagID)) {
						if (!codesByItem.has(itemID)) codesByItem.set(itemID, []);
						codesByItem.get(itemID).push(code);
					}
				}
				if (codesByItem.size) {
					let items = await Zotero.Items.getAsync([...codesByItem.keys()]);
					await Zotero.Items.loadDataTypes(items, ["tags"]);
					for (let item of items) {
						if (!item.isEditable()) {
							skipped.add(item.id);
							continue;
						}
						for (let code of codesByItem.get(item.id)) {
							item.removeTag(code);
						}
						await item.save();
					}
				}
				// Tags that no item uses anymore
				if (tagIDs.length) {
					await Zotero.Tags.purge(tagIDs);
				}
			});

			// Tag colors set in Zotero's tag selector go too, unless some item
			// still has the tag
			if (!skipped.size) {
				let colored = codes.filter(code => Zotero.Tags.getColor(libraryID, code));
				if (colored.length) {
					await Zotero.DB.executeTransaction(async () => {
						for (let code of colored) {
							await Zotero.Tags.setColor(libraryID, code);
						}
					});
				}
			}

			let deleted = new Set(codes);
			let book = this.codebook.get(libraryID);
			if (book) {
				this.codebook.set(libraryID, new Set([...book].filter(c => !deleted.has(c))));
				this.saveCodebook();
			}
			let recent = this.recent.get(libraryID);
			if (recent) {
				this.recent.set(libraryID, recent.filter(c => !deleted.has(c)));
				this.saveRecent();
			}
		}
		finally {
			// One refresh for the whole batch, instead of one per notification
			this._batchDepth--;
			this.pendingLibraries.delete(libraryID);
			try {
				await this.refreshLibrary(libraryID);
			}
			catch (e) {
				Zotero.logError(e);
			}
			if (!this._batchDepth && this.pendingLibraries.size) {
				this.scheduleRefresh();
			}
		}
		return skipped.size;
	},

	// Recent codes that still exist (in the codebook or in use)
	recentCodes(libraryID) {
		let existing = new Set(this.allCodes(libraryID));
		return (this.recent.get(libraryID) || []).filter(c => existing.has(c));
	},

	async refreshLibrary(libraryID) {
		let tags = await Zotero.Tags.getAll(libraryID);
		let used = new Set(tags.map(t => t.tag).filter(t => this.isCode(t)));
		this.used.set(libraryID, used);
		this.rememberCodes(libraryID, used);
	},

	async refreshAll() {
		for (let library of Zotero.Libraries.getAll()) {
			try {
				await this.refreshLibrary(library.libraryID);
			}
			catch (e) {
				Zotero.logError(e);
			}
		}
	},

	onNotify(event, type, ids, extraData) {
		let libraries = new Set();
		for (let id of ids) {
			let data = extraData && extraData[id];
			if (data && data.libraryID) {
				libraries.add(data.libraryID);
			}
			else {
				libraries.add(null); // unknown library: refresh all
			}
		}
		for (let libraryID of libraries) {
			this.pendingLibraries.add(libraryID);
		}
		// During a batch edit, the libraries are refreshed when it ends
		if (this._batchDepth) return;
		this.scheduleRefresh();
	},

	scheduleRefresh() {
		if (this.refreshTimer) {
			clearTimeout(this.refreshTimer);
		}
		this.refreshTimer = setTimeout(async () => {
			this.refreshTimer = null;
			let pending = [...this.pendingLibraries];
			this.pendingLibraries.clear();
			try {
				if (pending.includes(null)) {
					await this.refreshAll();
				}
				else {
					for (let libraryID of pending) {
						await this.refreshLibrary(libraryID);
					}
				}
			}
			catch (e) {
				Zotero.logError(e);
			}
		}, 300);
	},

	allCodes(libraryID) {
		let codes = new Set(this.codebook.get(libraryID) || []);
		for (let code of this.used.get(libraryID) || []) {
			codes.add(code);
		}
		return [...codes];
	},

	unusedCodes(libraryID) {
		let used = this.used.get(libraryID) || new Set();
		return [...(this.codebook.get(libraryID) || [])].filter(c => !used.has(c));
	},

	// Builds the full tag name for a new code, following the library's
	// convention ("cod: theme" or "cod:theme"). Reuses an existing code that
	// only differs in case or spacing.
	makeCode(libraryID, rawName) {
		let name = (rawName || "").trim();
		if (name.toLowerCase().startsWith(this.prefix.toLowerCase())) {
			name = name.slice(this.prefix.length);
		}
		name = name.split(this.HIERARCHY_SEPARATOR).map(p => p.trim()).filter(Boolean)
			.join(this.HIERARCHY_SEPARATOR);
		if (!name) return null;

		let codes = this.allCodes(libraryID);
		let key = name.toLowerCase();
		let existing = codes.find(c => this.codeKey(c) == key);
		if (existing) return existing;

		let withSpace = codes.filter(c => c.charAt(this.prefix.length) == " ").length;
		let separator = codes.length && withSpace > codes.length / 2 ? " " : "";
		return this.prefix + separator + name;
	},

	// ---------- Context menu ----------

	onAnnotationContextMenu({ reader, params, append }) {
		let readerItem = reader._item || Zotero.Items.get(reader.itemID);
		if (!readerItem) return;
		let libraryID = readerItem.libraryID;

		// `params` comes from the reader's iframe (unprivileged content). Calling
		// params.ids.map() would make the reader's code invoke our function while
		// passing one of its objects, which Firefox blocks ("Permission denied to
		// pass object to privileged code"). So copy the keys into an array of our
		// own before anything else.
		let keys = Array.from(params.ids || [], key => String(key));

		// Annotation IDs in the reader are item keys. Annotations embedded in the
		// PDF file (not imported) are not items and are skipped.
		let items = this.annotationItems(libraryID, keys);
		if (!items.length) return;

		if (!this.used.has(libraryID)) {
			this.refreshLibrary(libraryID).catch(e => Zotero.logError(e));
		}

		// Screen position of the click, to open the picker at the same spot
		let screenPos = this.toScreenPos(reader, Number(params.x) || 0, Number(params.y) || 0);

		// Recent codes: one click applies/removes
		let recentItems = this.recentCodes(libraryID).slice(0, this.RECENT_IN_MENU)
			.map(code => this.codeMenuItem(this.codePathLabel(code), code, items));
		if (recentItems.length) {
			append(...recentItems);
		}

		// The reader's menu is vertical and has no submenus; the full tree lives
		// in the horizontal code picker.
		append(
			{
				label: `Code annotation…   ${this.shortcutLabel(this.PREF_PALETTE_KEY, this.DEFAULT_PALETTE_KEY)}`,
				disabled: false,
				onCommand: () => this.runInChrome(() => this.openPalette(reader, items, screenPos))
			},
			{
				label: "Codes panel…",
				disabled: false,
				onCommand: () => this.runInChrome(() => this.openPanel({ attachmentID: readerItem.id }))
			}
		);
	},

	// Builds the code tree ("cod:theme/subtheme" becomes "theme" > "subtheme").
	// Levels are matched regardless of case, so "Theme" and "theme" are one
	// node: `children` is keyed by `node.key` (lower case), while `node.name`
	// is the casing to show, that of the node's own code when it has one, else
	// the first one met. `node.code` is the node's code; `node.codes` also
	// holds the variants that differ only in case or spacing.
	buildTree(codes) {
		let root = { name: "", key: "", code: null, codes: [], children: new Map() };
		for (let code of codes) {
			let node = root;
			let parts = this.codeParts(code);
			for (let part of parts) {
				let key = part.toLowerCase();
				if (!node.children.has(key)) {
					node.children.set(key, { name: part, key, code: null, codes: [], children: new Map() });
				}
				node = node.children.get(key);
			}
			if (!node.code) {
				node.code = code;
				node.name = parts[parts.length - 1];
			}
			node.codes.push(code);
		}
		return root;
	},

	sortedChildren(node) {
		return [...node.children.values()]
			.sort((a, b) => this.collator.compare(a.name, b.name));
	},

	toScreenPos(reader, x, y) {
		try {
			let rect = reader._iframe.getBoundingClientRect();
			let pos = reader._window.windowUtils.toScreenRectInCSSUnits(rect.x + x, rect.y + y, 0, 0);
			return { x: pos.x, y: pos.y };
		}
		catch (e) {
			Zotero.logError(e);
			return null;
		}
	},

	readerCenterPos(reader) {
		try {
			let rect = reader._iframe.getBoundingClientRect();
			return this.toScreenPos(reader, rect.width / 2 - 300, 120);
		}
		catch (e) {
			return null;
		}
	},

	// How many codes in this subtree are on all selected annotations
	countApplied(node, items) {
		let n = 0;
		if (node.code && items.every(item => item.hasTag(node.code))) n++;
		for (let child of node.children.values()) {
			n += this.countApplied(child, items);
		}
		return n;
	},

	// State of a code on the annotations: "all", "some" or "none"
	codeState(code, items) {
		let withTag = items.filter(item => item.hasTag(code)).length;
		return withTag == 0 ? "none" : withTag == items.length ? "all" : "some";
	},

	codeMenuItem(label, code, items) {
		let withTag = items.filter(item => item.hasTag(code)).length;
		let all = withTag == items.length;
		let some = withTag > 0 && !all;
		let menuItem = {
			label: some ? `${label} (on ${withTag} of ${items.length})` : label,
			disabled: false,
			onCommand: () => this.toggleCode(items, code, all)
		};
		if (all) {
			menuItem.checked = true;
		}
		return menuItem;
	},

	// ---------- Actions ----------

	async toggleCode(items, code, remove) {
		if (!items.length) return;
		let libraryID = items[0].libraryID;
		try {
			await Zotero.DB.executeTransaction(async () => {
				for (let item of items) {
					if (remove) {
						item.removeTag(code);
					}
					else {
						item.addTag(code);
					}
					await item.save();
				}
			});
			this.rememberCodes(libraryID, [code]);
			if (!remove) {
				let used = this.used.get(libraryID) || new Set();
				used.add(code);
				this.used.set(libraryID, used);
				this.pushRecent(libraryID, code);
			}
		}
		catch (e) {
			Zotero.logError(e);
		}
	},

	forgetUnused(win, libraryID) {
		let unused = this.unusedCodes(libraryID);
		if (!unused.length) return;
		let list = unused.map(c => "• " + this.codePathLabel(c)).sort(this.collator.compare).join("\n");
		let ok = Services.prompt.confirm(
			win || Zotero.getMainWindow(),
			"Forget unused codes",
			`These codes are not on any annotation and will be removed from the menus:\n\n${list}`
		);
		if (!ok) return;
		let book = this.codebook.get(libraryID);
		for (let code of unused) {
			book.delete(code);
		}
		this.saveCodebook();
	}
};
