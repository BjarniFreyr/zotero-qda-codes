/* global Zotero, Services */
"use strict";

// Assigned (without `var`) to the variable declared in bootstrap.js.
QDACodes = {
	PREF_PREFIX: "extensions.qdacodes.prefix",
	PREF_CODEBOOK: "extensions.qdacodes.codebook",
	PREF_RECENT: "extensions.qdacodes.recent",
	PREF_PINNED: "extensions.qdacodes.pinned",
	PREF_REPEAT_KEY: "extensions.qdacodes.repeatKey",
	PREF_PALETTE_KEY: "extensions.qdacodes.paletteKey",
	PREF_CODE_META: "extensions.qdacodes.codeMeta",
	PREF_SYNC_NOTE: "extensions.qdacodes.syncCodebookNote",
	DEFAULT_PREFIX: "cod:",
	DEFAULT_REPEAT_KEY: "D",
	DEFAULT_PALETTE_KEY: "E",
	HIERARCHY_SEPARATOR: "/",
	MAX_RECENT: 8,
	RECENT_IN_MENU: 5,
	MAX_PINNED: 9,
	// Longest annotation text (after normalizing spaces) offered for in-vivo coding
	IN_VIVO_MAX: 60,
	PANEL_URL: "chrome://qdacodes/content/panel.xhtml",
	PANEL_WINDOW_TYPE: "qdacodes:panel",
	MENU_ID: "qdacodes-tools-open-panel",
	// Tag of the note that stores the codebook, so it syncs (not a code: no prefix)
	SYNC_NOTE_TAG: "_qda-codes-codebook",
	SYNC_NOTE_DELAY: 1500,
	MEMO_SEPARATOR: "\n\n---\n\n",
	// Code colors: mid-tone, so they read on light and dark backgrounds
	CODE_COLORS: [
		{ value: "#e5484d", name: "Red" },
		{ value: "#f76b15", name: "Orange" },
		{ value: "#e8a317", name: "Amber" },
		{ value: "#30a46c", name: "Green" },
		{ value: "#12a594", name: "Teal" },
		{ value: "#3b82f6", name: "Blue" },
		{ value: "#6366f1", name: "Indigo" },
		{ value: "#a855f7", name: "Purple" },
		{ value: "#ec4899", name: "Pink" },
		{ value: "#64748b", name: "Slate" },
		{ value: "#9a6b4b", name: "Brown" }
	],

	id: null,
	prefix: "cod:",
	// libraryID -> Set of codes (full tag name, with prefix) used by at least one item
	used: new Map(),
	// libraryID -> Set of remembered codes (codebook), even when unused
	codebook: new Map(),
	// libraryID -> most recently applied codes (first one is the latest)
	recent: new Map(),
	// libraryID -> pinned codes, in slot order (slot 1 first), for quick coding
	pinned: new Map(),
	// libraryID -> Map of codeKey -> { color, memo, updatedAt } (plus `removed`
	// for deleted codes, so the deletion wins over older copies when syncing)
	codeMeta: new Map(),
	_syncTimers: new Map(), // libraryID -> pending sync note save
	_syncBusy: new Set(), // libraries whose sync note is being saved
	_syncNoteSeen: new Map(), // sync note itemID -> HTML last written or merged
	_syncNoteIDs: new Set(),
	_savingSyncNote: 0,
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
		this.loadPinned();
		this.loadCodeMeta();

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

		this._syncPrefObserver = Zotero.Prefs.registerObserver(
			this.PREF_SYNC_NOTE,
			() => this.onSyncPrefChanged(),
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
			["item-tag", "tag", "item"],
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
		if (this._syncPrefObserver) {
			Zotero.Prefs.unregisterObserver(this._syncPrefObserver);
		}
		this.clearSyncTimers();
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

	quickShortcutLabel(slot) {
		return (Zotero.isMac ? "⌘⇧" : "Ctrl+Shift+") + slot;
	},

	// Ctrl+Shift+D: reapply the last code; Ctrl+Shift+E: open the code picker;
	// Ctrl+Shift+1…9: toggle the pinned code in that slot.
	onKeyDown(event) {
		let mod = Zotero.isMac ? event.metaKey : event.ctrlKey;
		if (!mod || !event.shiftKey || event.altKey) return;
		let code = event.code || "";
		let action = null;
		let slot = 0;
		if (code == "Key" + this.shortcutKey(this.PREF_REPEAT_KEY, this.DEFAULT_REPEAT_KEY)) {
			action = "repeat";
		}
		else if (code == "Key" + this.shortcutKey(this.PREF_PALETTE_KEY, this.DEFAULT_PALETTE_KEY)) {
			action = "palette";
		}
		else if (/^Digit[1-9]$/.test(code)) {
			action = "quick";
			slot = parseInt(code.slice(5));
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
		else if (action == "quick") {
			this.quickCode(win, libraryID, items, slot);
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

	// Toggles the quick code in `slot` (1–9) on the annotations: removed when
	// all of them have it, else applied to all
	async quickCode(win, libraryID, items, slot) {
		let { codes, pinned } = this.quickCodes(libraryID);
		let code = codes[slot - 1];
		if (!code) {
			this.toast(win, pinned || !codes.length
				? `No pinned code in slot ${slot}.`
				: `No pinned code in slot ${slot}, and no recent code to fall back on.`);
			return;
		}
		let remove = this.codeState(code, items) == "all";
		await this.toggleCode(items, code, remove);
		let label = this.codePathLabel(code);
		this.toast(win, (remove ? "Code removed: " : "Code applied: ") + label);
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
		defaults.setBoolPref(this.PREF_SYNC_NOTE, true);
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
		this.loadPinned();
		this.loadCodeMeta();
		// Merge the sync notes again, for the new prefix's part of them
		this._syncNoteSeen = new Map();
		this.clearSyncTimers();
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
		let meta = this.libraryMeta(libraryID);
		let changed = false;
		let metaChanged = false;
		for (let code of codes) {
			if (!book.has(code)) {
				book.add(code);
				changed = true;
			}
			// A code that exists again is no longer deleted
			let key = this.codeKey(code);
			let record = meta.get(key);
			if (record && record.removed) {
				meta.set(key, { color: null, memo: "", updatedAt: this.metaTime(record) });
				metaChanged = true;
			}
		}
		if (changed) {
			this.saveCodebook();
		}
		if (metaChanged) {
			this.saveCodeMeta();
		}
		if (changed || metaChanged) {
			this.scheduleSyncNote(libraryID);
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

	// ---------- Pinned codes (quick-code slots 1–9) ----------

	loadPinned() {
		this.pinned = new Map();
		try {
			let json = Zotero.Prefs.get(this.PREF_PINNED, true);
			let data = json ? JSON.parse(json) : {};
			for (let [libraryID, codes] of Object.entries(data)) {
				this.pinned.set(parseInt(libraryID),
					(codes || []).filter(c => this.isCode(c)).slice(0, this.MAX_PINNED));
			}
		}
		catch (e) {
			Zotero.logError(e);
		}
	},

	savePinned() {
		let data = this.storedForOtherPrefixes(this.PREF_PINNED);
		for (let [id, codes] of this.pinned) {
			if (codes.length) {
				data[id] = [...codes, ...(data[id] || [])];
			}
		}
		Zotero.Prefs.set(this.PREF_PINNED, JSON.stringify(data), true);
	},

	// Pinned codes that still exist (in the codebook or in use), in slot order
	pinnedCodes(libraryID) {
		let existing = new Set(this.allCodes(libraryID));
		return (this.pinned.get(libraryID) || []).filter(c => existing.has(c));
	},

	// Whether `code` (or a variant of it differing only in case or spacing) is pinned
	isPinned(libraryID, code) {
		return this.pinSlot(libraryID, code) > 0;
	},

	// The slot (1–9) of a pinned code, or 0
	pinSlot(libraryID, code) {
		if (!code) return 0;
		let key = this.codeKey(code);
		return this.pinnedCodes(libraryID).findIndex(c => this.codeKey(c) == key) + 1;
	},

	// Pins `code` in the next free slot, or unpins it. Returns true when the
	// code is pinned afterwards; throws when every slot is taken.
	togglePin(libraryID, code) {
		if (!code) return false;
		let key = this.codeKey(code);
		// Pins of codes that no longer exist free their slot
		let list = this.pinnedCodes(libraryID);
		let pinned;
		if (list.some(c => this.codeKey(c) == key)) {
			list = list.filter(c => this.codeKey(c) != key);
			pinned = false;
		}
		else {
			if (list.length >= this.MAX_PINNED) {
				throw new Error(`All ${this.MAX_PINNED} quick-code slots are taken. Unpin a code first.`);
			}
			this.keepParentCodes(libraryID, [key]);
			list.push(code);
			pinned = true;
		}
		this.pinned.set(libraryID, list);
		this.savePinned();
		this.notifyPinsChanged(libraryID);
		return pinned;
	},

	// The codes behind the quick-code keys 1–9: the pinned codes or, when
	// none is pinned, the recent ones. Returns { codes, pinned }.
	quickCodes(libraryID) {
		let pinned = this.pinnedCodes(libraryID);
		if (pinned.length) return { codes: pinned, pinned: true };
		return { codes: this.recentCodes(libraryID).slice(0, this.MAX_PINNED), pinned: false };
	},

	notifyPinsChanged(libraryID) {
		for (let win of Services.wm.getEnumerator(this.PANEL_WINDOW_TYPE)) {
			try {
				win.QDAPanel?.onPinsChanged(libraryID);
			}
			catch (e) {
				Zotero.logError(e);
			}
		}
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
			// Pinned codes keep their slot; a merge leaves one pin for the target
			let pinned = this.pinned.get(libraryID);
			if (pinned && pinned.length) {
				this.pinned.set(libraryID, [...new Set(pinned.map(c => map.get(c) || c))]);
				this.savePinned();
				this.notifyPinsChanged(libraryID);
			}
			this.moveCodeMeta(libraryID, renames);
			this.scheduleSyncNote(libraryID);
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
			let pinned = this.pinned.get(libraryID);
			if (pinned && pinned.some(c => deleted.has(c))) {
				this.pinned.set(libraryID, pinned.filter(c => !deleted.has(c)));
				this.savePinned();
				this.notifyPinsChanged(libraryID);
			}
			// Their memos and colors go too (unless another variant of the code,
			// differing only in case or spacing, is left)
			let remaining = this.remainingKeys(libraryID, deleted);
			this.markMetaRemoved(libraryID, codes.map(c => this.codeKey(c)).filter(k => !remaining.has(k)));
			this.scheduleSyncNote(libraryID);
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
		try {
			await this.readSyncNotes(libraryID);
		}
		catch (e) {
			Zotero.logError(e);
		}
		// Parent codes that have a color or memo (from another computer, for example)
		this.keepParentCodes(libraryID, [...this.libraryMeta(libraryID)]
			.filter(([, record]) => record.color || record.memo)
			.map(([key]) => key));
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
		if (type == "item") {
			this.onItemNotify(event, ids, extraData);
			return;
		}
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

	// The codes that are stored somewhere: in the codebook or on some item
	storedCodes(libraryID) {
		let codes = new Set(this.codebook.get(libraryID) || []);
		for (let code of this.used.get(libraryID) || []) {
			codes.add(code);
		}
		return [...codes];
	},

	// Every code of the library: the stored ones and all their parents
	// ("cod:theme" when only "cod:theme/sub" is stored). Parents are derived
	// here and not saved, so they go away with their last subcode, unless the
	// user gave them a color, a memo or a pin (keepParentCodes).
	allCodes(libraryID) {
		return this.withParentCodes(this.storedCodes(libraryID));
	},

	// `codes` followed by the parents missing from it. A parent that is in
	// `codes` with another case or spacing isn't added again.
	withParentCodes(codes) {
		let result = [...codes];
		let keys = new Set(result.map(c => this.codeKey(c)));
		let head = this.newCodeHead(result);
		for (let code of codes) {
			let parts = this.codeParts(code);
			for (let i = 1; i < parts.length; i++) {
				let path = parts.slice(0, i).join(this.HIERARCHY_SEPARATOR);
				let key = path.toLowerCase();
				if (keys.has(key)) continue;
				keys.add(key);
				result.push(head + path);
			}
		}
		return result;
	},

	// Saves in the codebook the codes with these keys that so far only exist as
	// parents of other codes, so they stay when their subcodes move or go away
	keepParentCodes(libraryID, keys) {
		let wanted = new Set(keys);
		if (!wanted.size) return;
		let stored = this.storedCodes(libraryID);
		let parents = this.withParentCodes(stored).slice(stored.length)
			.filter(c => wanted.has(this.codeKey(c)));
		if (parents.length) {
			this.rememberCodes(libraryID, parents);
		}
	},

	// The keys of the codes left (with their parents) once `gone` (a Set of
	// codes) are renamed or deleted, while `used` may still list them
	remainingKeys(libraryID, gone) {
		let left = this.storedCodes(libraryID).filter(c => !gone.has(c));
		return new Set(this.withParentCodes(left).map(c => this.codeKey(c)));
	},

	// Codebook codes on no item. Parents of a code in use are left out: they
	// exist as long as their subcodes do.
	unusedCodes(libraryID) {
		let used = this.used.get(libraryID) || new Set();
		let parentKeys = new Set(this.withParentCodes([...used]).slice(used.size)
			.map(c => this.codeKey(c)));
		return [...(this.codebook.get(libraryID) || [])]
			.filter(c => !used.has(c) && !parentKeys.has(this.codeKey(c)));
	},

	// What new tag names start with: the prefix, plus a space when most of
	// `codes` have one ("cod: theme" or "cod:theme")
	newCodeHead(codes) {
		let withSpace = codes.filter(c => c.charAt(this.prefix.length) == " ").length;
		return this.prefix + (codes.length && withSpace > codes.length / 2 ? " " : "");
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

		let key = name.toLowerCase();
		let existing = this.allCodes(libraryID).find(c => this.codeKey(c) == key);
		return existing || this.newCodeHead(this.storedCodes(libraryID)) + name;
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

		// Pinned codes (★, with their quick-code shortcut), then the recent codes
		// that aren't pinned: one click applies/removes
		let pinned = this.pinnedCodes(libraryID);
		let pinnedItems = pinned.map((code, index) => {
			let label = `★ ${this.codePathLabel(code)}   ${this.quickShortcutLabel(index + 1)}`;
			return this.codeMenuItem(label, code, items);
		});
		let pinnedKeys = new Set(pinned.map(c => this.codeKey(c)));
		// With many pins, fewer recent codes, so the menu stays short
		let recentCount = Math.max(2, this.RECENT_IN_MENU - pinned.length);
		let recentItems = this.recentCodes(libraryID)
			.filter(code => !pinnedKeys.has(this.codeKey(code)))
			.slice(0, recentCount)
			.map(code => this.codeMenuItem(this.codePathLabel(code), code, items));
		if (pinnedItems.length || recentItems.length) {
			append(...pinnedItems, ...recentItems);
		}

		// In-vivo coding: the annotation's own (short) text becomes the code
		let inVivo = items.length == 1 ? this.inVivoCode(libraryID, items[0]) : null;
		if (inVivo) {
			append(this.codeMenuItem(`Code in-vivo: “${inVivo.text}”`, inVivo.code, items));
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

	// The in-vivo code for an annotation: its highlighted text, with spaces
	// normalized and "/" turned into "-" so it stays a single-level code.
	// Reuses an existing code with the same name. Returns { text, code } or
	// null when the text is empty or too long.
	inVivoCode(libraryID, item) {
		let text = String(item.annotationText || "").replace(/\s+/g, " ").trim();
		if (!text || text.length > this.IN_VIVO_MAX) return null;
		text = text.split(this.HIERARCHY_SEPARATOR).join("-");
		let code = this.makeCode(libraryID, text);
		if (!code || !this.isCode(code)) return null;
		return { text, code };
	},

	// Builds the code tree ("cod:theme/subtheme" becomes "theme" > "subtheme").
	// Levels are matched regardless of case, so "Theme" and "theme" are one
	// node: `children` is keyed by `node.key` (lower case), while `node.name`
	// is the casing to show, that of the node's code. `node.code` is the node's
	// code; `node.codes` also holds the variants that differ only in case or
	// spacing. `codes` must include every parent, as allCodes() does, so that
	// every node has a code.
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
		if (items.every(item => item.hasTag(node.code))) n++;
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
		let remaining = new Set(this.allCodes(libraryID).map(c => this.codeKey(c)));
		this.markMetaRemoved(libraryID, unused.map(c => this.codeKey(c)).filter(k => !remaining.has(k)));
		this.scheduleSyncNote(libraryID);
	},

	// ---------- Code metadata: colors and memos ----------

	// Metadata lives apart from the tags, which are never changed: it is keyed
	// by codeKey(), so it is shared by the variants of a code that only differ
	// in case or spacing. The pref holds { "<prefix>": { "<libraryID>": { key:
	// record } } }, so the metadata of other prefixes is kept.

	prefixKey() {
		return this.prefix.toLowerCase();
	},

	// The metadata key of a code (its tag name) or of a path ("theme/sub")
	metaKey(codeOrKey) {
		let value = String(codeOrKey || "");
		if (this.isCode(value)) return this.codeKey(value);
		return value.split(this.HIERARCHY_SEPARATOR).map(p => p.trim()).filter(Boolean)
			.join("/").toLowerCase();
	},

	normalizeColor(color) {
		return typeof color == "string" && /^#[0-9a-f]{6}$/i.test(color) ? color.toLowerCase() : null;
	},

	colorName(color) {
		let entry = this.CODE_COLORS.find(c => c.value == color);
		return entry ? entry.name : color;
	},

	normalizeMeta(record) {
		if (!record || typeof record != "object") return null;
		let result = {
			color: this.normalizeColor(record.color),
			memo: typeof record.memo == "string" ? record.memo : "",
			updatedAt: Number(record.updatedAt) || 0
		};
		if (record.removed) {
			result.color = null;
			result.memo = "";
			result.removed = true;
		}
		return result;
	},

	serializeMeta(record) {
		let data = {};
		if (record.color) data.color = record.color;
		if (record.memo) data.memo = record.memo;
		data.updatedAt = record.updatedAt;
		if (record.removed) data.removed = true;
		return data;
	},

	// A timestamp newer than `record`'s, so the latest change always wins
	metaTime(record) {
		return Math.max(Date.now(), ((record && record.updatedAt) || 0) + 1);
	},

	libraryMeta(libraryID) {
		if (!this.codeMeta.has(libraryID)) {
			this.codeMeta.set(libraryID, new Map());
		}
		return this.codeMeta.get(libraryID);
	},

	readMetaPref() {
		try {
			let json = Zotero.Prefs.get(this.PREF_CODE_META, true);
			let data = json ? JSON.parse(json) : {};
			return data && typeof data == "object" ? data : {};
		}
		catch (e) {
			Zotero.logError(e);
			return {};
		}
	},

	loadCodeMeta() {
		this.codeMeta = new Map();
		let section = this.readMetaPref()[this.prefixKey()] || {};
		for (let [libraryID, entries] of Object.entries(section)) {
			let map = new Map();
			for (let [key, value] of Object.entries(entries || {})) {
				let record = this.normalizeMeta(value);
				if (record && key) map.set(key, record);
			}
			this.codeMeta.set(parseInt(libraryID), map);
		}
	},

	saveCodeMeta() {
		let data = this.readMetaPref();
		let section = {};
		for (let [libraryID, map] of this.codeMeta) {
			if (!map.size) continue;
			section[libraryID] = {};
			for (let [key, record] of map) {
				section[libraryID][key] = this.serializeMeta(record);
			}
		}
		if (Object.keys(section).length) {
			data[this.prefixKey()] = section;
		}
		else {
			delete data[this.prefixKey()];
		}
		Zotero.Prefs.set(this.PREF_CODE_META, JSON.stringify(data), true);
	},

	// { color, memo, updatedAt } of a code, or the defaults when it has none
	getCodeMeta(libraryID, codeOrKey) {
		let record = this.codeMeta.get(libraryID)?.get(this.metaKey(codeOrKey));
		if (!record || record.removed) {
			return { color: null, memo: "", updatedAt: 0 };
		}
		return { color: record.color, memo: record.memo, updatedAt: record.updatedAt };
	},

	// Changes a code's color and/or memo (leave one undefined to keep it)
	setCodeMeta(libraryID, codeOrKey, { color, memo } = {}) {
		let key = this.metaKey(codeOrKey);
		if (!key) return null;
		let library = Zotero.Libraries.get(libraryID);
		if (!library || !library.editable) {
			throw new Error("This library is read-only.");
		}
		let current = this.getCodeMeta(libraryID, key);
		let next = {
			color: color === undefined ? current.color : this.normalizeColor(color),
			memo: memo === undefined ? current.memo : String(memo || "").replace(/\r\n?/g, "\n").trim()
		};
		if (next.color == current.color && next.memo == current.memo) {
			return current;
		}
		let meta = this.libraryMeta(libraryID);
		next.updatedAt = this.metaTime(meta.get(key));
		meta.set(key, next);
		this.saveCodeMeta();
		if (next.color || next.memo) {
			this.keepParentCodes(libraryID, [key]);
		}
		this.scheduleSyncNote(libraryID);
		this.notifyCodeMetaChanged(libraryID);
		return { ...next };
	},

	// Sets the same color on several codes in one step (one save, one sync
	// note update, one panel refresh). Returns how many codes changed.
	setCodesColor(libraryID, codes, color) {
		let library = Zotero.Libraries.get(libraryID);
		if (!library || !library.editable) {
			throw new Error("This library is read-only.");
		}
		color = this.normalizeColor(color);
		let meta = this.libraryMeta(libraryID);
		let keys = [...new Set(codes.map(c => this.metaKey(c)).filter(Boolean))];
		let changed = 0;
		for (let key of keys) {
			let current = this.getCodeMeta(libraryID, key);
			if (current.color == color) continue;
			meta.set(key, { color, memo: current.memo, updatedAt: this.metaTime(meta.get(key)) });
			changed++;
		}
		if (changed) {
			this.saveCodeMeta();
			if (color) {
				this.keepParentCodes(libraryID, keys);
			}
			this.scheduleSyncNote(libraryID);
			this.notifyCodeMetaChanged(libraryID);
		}
		return changed;
	},

	// Marks the metadata of deleted codes as removed. The record stays (empty),
	// so the deletion also reaches other computers through the sync note.
	markMetaRemoved(libraryID, keys) {
		keys = [...new Set(keys)].filter(Boolean);
		if (!keys.length) return;
		let meta = this.libraryMeta(libraryID);
		for (let key of keys) {
			meta.set(key, { color: null, memo: "", updatedAt: this.metaTime(meta.get(key)), removed: true });
		}
		this.saveCodeMeta();
	},

	// The metadata of a code merged into another one: the target's color wins
	// (else the source's), and both memos are kept
	mergeMetaRecords(target, source) {
		if (!source || (!source.color && !source.memo)) return target;
		if (!target) return { color: source.color, memo: source.memo };
		let memo = target.memo && source.memo && target.memo != source.memo
			? target.memo + this.MEMO_SEPARATOR + source.memo
			: target.memo || source.memo;
		return { color: target.color || source.color, memo };
	},

	// Moves the metadata along with renamed (or merged) codes. Computed from a
	// snapshot, so chained renames ("a/b" -> "a" while "a/b/b" -> "a/b") don't
	// mix up the records.
	moveCodeMeta(libraryID, renames) {
		let meta = this.libraryMeta(libraryID);
		let sources = new Map(); // old key -> new key
		for (let [oldCode, newCode] of renames) {
			let oldKey = this.codeKey(oldCode);
			let newKey = this.codeKey(newCode);
			if (oldKey != newKey && !sources.has(oldKey)) sources.set(oldKey, newKey);
		}
		if (!sources.size) return;
		let live = (key) => {
			let record = meta.get(key);
			return record && !record.removed ? record : null;
		};
		let results = new Map();
		for (let [oldKey, newKey] of sources) {
			let target = results.has(newKey) ? results.get(newKey)
				: sources.has(newKey) ? null // moved away itself: its old metadata went with it
				: live(newKey);
			results.set(newKey, this.mergeMetaRecords(target, live(oldKey)));
		}
		let remaining = this.remainingKeys(libraryID, new Set(renames.map(([oldCode]) => oldCode)));
		for (let oldKey of sources.keys()) {
			if (!results.has(oldKey) && !remaining.has(oldKey)) {
				meta.set(oldKey, { color: null, memo: "", updatedAt: this.metaTime(meta.get(oldKey)), removed: true });
			}
		}
		for (let [newKey, record] of results) {
			meta.set(newKey, {
				color: (record && record.color) || null,
				memo: (record && record.memo) || "",
				updatedAt: this.metaTime(meta.get(newKey))
			});
		}
		this.saveCodeMeta();
	},

	notifyCodeMetaChanged(libraryID) {
		for (let win of Services.wm.getEnumerator(this.PANEL_WINDOW_TYPE)) {
			try {
				win.QDAPanel?.onCodeMetaChanged(libraryID);
			}
			catch (e) {
				Zotero.logError(e);
			}
		}
	},

	// ---------- Codebook import ----------

	// What importing `entries` ([{ path, color, memo }], levels joined by "/")
	// into a library's codebook would change. Codes get the library's prefix
	// and spacing (makeCode), and match existing codes regardless of case and
	// spacing. For each code, `colorAction` / `memoAction` is "add" (the code
	// has none yet), "conflict" (it has a different one) or null (nothing to do).
	planCodebookImport(libraryID, entries) {
		let byKey = new Map();
		for (let entry of entries) {
			let code = this.makeCode(libraryID, entry.path);
			if (!code) continue;
			let key = this.codeKey(code);
			let color = this.normalizeColor(entry.color);
			let memo = String(entry.memo || "").replace(/\r\n?/g, "\n").trim();
			let item = byKey.get(key);
			if (item) {
				// The same code twice in the file: the first color and memo win
				item.color = item.color || color;
				item.memo = item.memo || memo;
				continue;
			}
			byKey.set(key, { code, key, color, memo });
		}
		let existing = new Set(this.allCodes(libraryID).map(c => this.codeKey(c)));
		let plan = {
			libraryID,
			items: [...byKey.values()],
			newCodes: 0,
			colorsAdded: 0,
			colorConflicts: 0,
			memosAdded: 0,
			memoConflicts: 0
		};
		for (let item of plan.items) {
			item.isNew = !existing.has(item.key);
			let current = this.getCodeMeta(libraryID, item.key);
			item.colorAction = !item.color || item.color == current.color ? null
				: current.color ? "conflict" : "add";
			item.memoAction = !item.memo || item.memo == current.memo.trim() ? null
				: current.memo ? "conflict" : "add";
			if (item.isNew) plan.newCodes++;
			if (item.colorAction == "add") plan.colorsAdded++;
			if (item.colorAction == "conflict") plan.colorConflicts++;
			if (item.memoAction == "add") plan.memosAdded++;
			if (item.memoAction == "conflict") plan.memoConflicts++;
		}
		return plan;
	},

	// Applies a plan from planCodebookImport(): adds the new codes to the
	// codebook and the colors and memos to codes without them, and with
	// `replace` also overwrites differing ones. Existing codes are never
	// removed and annotations are not touched. `pinned` (paths) restores the
	// quick-code slots, only when the library has none pinned. Everything is
	// saved once, with one sync note update and one panel refresh. Returns
	// { codes, colors, memos, pinned }: how many of each changed.
	applyCodebookImport(plan, { replace = false, pinned = null } = {}) {
		let libraryID = plan.libraryID;
		let library = Zotero.Libraries.get(libraryID);
		if (!library || !library.editable) {
			throw new Error("This library is read-only.");
		}
		let stats = { codes: 0, colors: 0, memos: 0, pinned: 0 };
		let known = new Set(this.allCodes(libraryID).map(c => this.codeKey(c)));
		let newCodes = plan.items.filter(i => i.isNew && !known.has(i.key)).map(i => i.code);
		if (newCodes.length) {
			this.rememberCodes(libraryID, newCodes);
			stats.codes = newCodes.length;
		}
		let meta = this.libraryMeta(libraryID);
		for (let item of plan.items) {
			let setColor = item.colorAction == "add" || (replace && item.colorAction == "conflict");
			let setMemo = item.memoAction == "add" || (replace && item.memoAction == "conflict");
			if (!setColor && !setMemo) continue;
			let current = this.getCodeMeta(libraryID, item.key);
			meta.set(item.key, {
				color: setColor ? item.color : current.color,
				memo: setMemo ? item.memo : current.memo,
				updatedAt: this.metaTime(meta.get(item.key))
			});
			if (setColor) stats.colors++;
			if (setMemo) stats.memos++;
		}
		if (stats.colors || stats.memos) {
			this.saveCodeMeta();
			this.keepParentCodes(libraryID, plan.items.filter(i => i.color || i.memo).map(i => i.key));
		}
		if (pinned && pinned.length && !this.pinnedCodes(libraryID).length) {
			let existing = this.allCodes(libraryID);
			let codes = [];
			for (let path of pinned) {
				let key = this.metaKey(path);
				let code = existing.find(c => this.codeKey(c) == key);
				if (code && !codes.includes(code)) codes.push(code);
			}
			codes = codes.slice(0, this.MAX_PINNED);
			if (codes.length) {
				this.keepParentCodes(libraryID, codes.map(c => this.codeKey(c)));
				this.pinned.set(libraryID, codes);
				this.savePinned();
				this.notifyPinsChanged(libraryID);
				stats.pinned = codes.length;
			}
		}
		if (stats.codes || stats.colors || stats.memos) {
			this.scheduleSyncNote(libraryID);
			this.notifyCodeMetaChanged(libraryID);
		}
		return stats;
	},

	// ---------- Codebook sync note ----------

	// The codebook (with unused codes) and the code metadata of each editable
	// library are also kept in a standalone note tagged SYNC_NOTE_TAG, so they
	// travel with Zotero Sync. The note is written (debounced) only after a
	// change, and merged back whenever its content changes: codes are united,
	// and for each metadata record the newer one wins.

	syncEnabled() {
		return Zotero.Prefs.get(this.PREF_SYNC_NOTE, true) !== false;
	},

	onSyncPrefChanged() {
		this.clearSyncTimers();
		if (this.syncEnabled()) {
			this._syncNoteSeen = new Map();
			this.refreshAll().catch(e => Zotero.logError(e));
		}
	},

	clearSyncTimers() {
		for (let timer of this._syncTimers.values()) {
			clearTimeout(timer);
		}
		this._syncTimers.clear();
	},

	scheduleSyncNote(libraryID) {
		if (!this.syncEnabled()) return;
		let library = Zotero.Libraries.get(libraryID);
		if (!library || !library.editable) return;
		if (this._syncTimers.has(libraryID)) {
			clearTimeout(this._syncTimers.get(libraryID));
		}
		this._syncTimers.set(libraryID, setTimeout(() => {
			this._syncTimers.delete(libraryID);
			this.saveSyncNote(libraryID).catch(e => Zotero.logError(e));
		}, this.SYNC_NOTE_DELAY));
	},

	isSyncNote(item) {
		try {
			return item.isNote() && item.hasTag(this.SYNC_NOTE_TAG);
		}
		catch (e) {
			return false;
		}
	},

	// The library's sync notes (normally one), oldest first
	async findSyncNotes(libraryID) {
		let tagID = Zotero.Tags.getID(this.SYNC_NOTE_TAG);
		if (!tagID) return [];
		let ids = Array.from(await Zotero.Tags.getTagItems(libraryID, tagID) || []);
		if (!ids.length) return [];
		let items = await Zotero.Items.getAsync(ids);
		let notes = items.filter(item => item && item.isNote() && !item.deleted);
		if (notes.length) {
			await Zotero.Items.loadDataTypes(notes, ["note"]);
		}
		notes.sort((a, b) => (a.dateAdded < b.dateAdded ? -1 : a.dateAdded > b.dateAdded ? 1 : a.id - b.id));
		for (let note of notes) {
			this._syncNoteIDs.add(note.id);
		}
		return notes;
	},

	escapeHTML(str) {
		return String(str)
			.replace(/&/g, "&amp;")
			.replace(/</g, "&lt;")
			.replace(/>/g, "&gt;")
			.replace(/"/g, "&quot;");
	},

	unescapeHTML(str) {
		let named = { lt: "<", gt: ">", amp: "&", quot: "\"", apos: "'", nbsp: "\u00a0" };
		return String(str)
			.replace(/<br\s*\/?>/gi, "\n")
			.replace(/<[^>]*>/g, "")
			.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (match, entity) => {
				if (entity[0] == "#") {
					let code = entity[1] == "x" || entity[1] == "X"
						? parseInt(entity.slice(2), 16)
						: parseInt(entity.slice(1), 10);
					return Number.isFinite(code) ? String.fromCodePoint(code) : match;
				}
				return named[entity.toLowerCase()] ?? match;
			});
	},

	// The data stored in a sync note, or null. Looks first for the marked
	// <pre>, then (if the note editor dropped the attribute) for any <pre>
	// holding our JSON.
	parseSyncNote(html) {
		let blocks = [];
		let marked = /<pre\b[^>]*data-qdacodes-store[^>]*>([\s\S]*?)<\/pre>/i.exec(html || "");
		if (marked) blocks.push(marked[1]);
		let re = /<pre\b[^>]*>([\s\S]*?)<\/pre>/gi;
		let match;
		while ((match = re.exec(html || ""))) {
			blocks.push(match[1]);
		}
		for (let block of blocks) {
			try {
				let data = JSON.parse(this.unescapeHTML(block).trim());
				if (data && typeof data == "object" && data.qdaCodesCodebook) {
					if (!data.prefixes || typeof data.prefixes != "object") data.prefixes = {};
					return data;
				}
			}
			catch (e) {}
		}
		return null;
	},

	// The active prefix's part of a sync note, built from this computer's data.
	// Only stored codes: derived parents would be saved in every codebook that
	// merges the note.
	localSection(libraryID) {
		let meta = {};
		let entries = [...(this.codeMeta.get(libraryID) || new Map())]
			.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
		for (let [key, record] of entries) {
			meta[key] = this.serializeMeta(record);
		}
		return { codes: this.storedCodes(libraryID).sort(), meta };
	},

	// A section in a fixed form, to compare two of them
	sectionJSON(section) {
		section = section || {};
		let codes = [...new Set((Array.isArray(section.codes) ? section.codes : [])
			.filter(c => this.isCode(c)))].sort();
		let meta = {};
		for (let key of Object.keys(section.meta || {}).sort()) {
			let record = this.normalizeMeta(section.meta[key]);
			if (record) meta[key] = this.serializeMeta(record);
		}
		return JSON.stringify({ codes, meta });
	},

	// Merges a section read from a sync note into this computer's data.
	// Returns true when something changed here.
	mergeSyncSection(libraryID, section) {
		let meta = this.libraryMeta(libraryID);
		let metaChanged = false;
		for (let [key, value] of Object.entries(section.meta || {})) {
			let record = this.normalizeMeta(value);
			if (!record || !key) continue;
			let current = meta.get(key);
			if (!current || record.updatedAt > current.updatedAt) {
				meta.set(key, record);
				metaChanged = true;
			}
		}
		if (!this.codebook.has(libraryID)) {
			this.codebook.set(libraryID, new Set());
		}
		let book = this.codebook.get(libraryID);
		let used = this.used.get(libraryID) || new Set();
		let removed = code => !!meta.get(this.codeKey(code))?.removed;
		let bookChanged = false;
		for (let code of Array.isArray(section.codes) ? section.codes : []) {
			if (typeof code != "string" || !this.isCode(code) || book.has(code) || removed(code)) continue;
			book.add(code);
			bookChanged = true;
		}
		// Codes deleted on another computer (unless an annotation here still has them)
		for (let code of [...book]) {
			if (!used.has(code) && removed(code)) {
				book.delete(code);
				bookChanged = true;
			}
		}
		if (metaChanged) this.saveCodeMeta();
		if (bookChanged) this.saveCodebook();
		return metaChanged || bookChanged;
	},

	// Merges the notes whose content changed since they were last written or
	// read here (a sync brought them). Returns { notes, merged, changed }.
	async mergeSyncNotes(libraryID) {
		let notes = await this.findSyncNotes(libraryID);
		let merged = false;
		let changed = false;
		for (let note of notes) {
			let html;
			try {
				html = note.getNote();
			}
			catch (e) {
				Zotero.logError(e);
				continue;
			}
			if (this._syncNoteSeen.get(note.id) === html) continue;
			this._syncNoteSeen.set(note.id, html);
			merged = true;
			let section = this.parseSyncNote(html)?.prefixes[this.prefixKey()];
			if (section && this.mergeSyncSection(libraryID, section)) {
				changed = true;
			}
		}
		return { notes, merged, changed };
	},

	async readSyncNotes(libraryID) {
		if (!this.syncEnabled()) return;
		let { notes, merged, changed } = await this.mergeSyncNotes(libraryID);
		if (changed) {
			this.notifyCodeMetaChanged(libraryID);
		}
		if (!merged || !notes.length) return;
		// The note lacks what only this computer has (or there are several
		// notes): write the merged data back
		let section = this.parseSyncNote(notes[0].getNote())?.prefixes[this.prefixKey()];
		if (notes.length > 1 || this.sectionJSON(section) != this.sectionJSON(this.localSection(libraryID))) {
			this.scheduleSyncNote(libraryID);
		}
	},

	syncNoteHTML(libraryID, payload) {
		let esc = s => this.escapeHTML(s);
		let byKey = new Map();
		for (let code of this.allCodes(libraryID)) {
			let key = this.codeKey(code);
			if (!byKey.has(key)) byKey.set(key, code);
		}
		let codes = [...byKey.values()]
			.sort((a, b) => this.collator.compare(this.codePathLabel(a), this.codePathLabel(b)));
		let rows = codes.map((code) => {
			let meta = this.getCodeMeta(libraryID, code);
			let color = meta.color ? ` <em>(${esc(this.colorName(meta.color))})</em>` : "";
			let memo = meta.memo ? "<br/>" + esc(meta.memo).replace(/\n/g, "<br/>") : "";
			return `<li><strong>${esc(this.codePathLabel(code))}</strong>${color}${memo}</li>`;
		});
		return "<h1>QDA Codes — Codebook (do not delete)</h1>\n"
			+ "<p>This note is kept up to date by the QDA Codes plugin. It stores the codebook (including codes "
			+ "no annotation uses yet), code colors and code memos, so they sync to your other computers and "
			+ "group members. Edit codes in the Codes panel: changes made here are overwritten.</p>\n"
			+ `<h2>Codes with the prefix “${esc(this.prefix)}” (${codes.length})</h2>\n`
			+ (rows.length ? `<ul>\n${rows.join("\n")}\n</ul>\n` : "<p><em>No codes yet.</em></p>\n")
			+ "<p>Data used by the plugin:</p>\n"
			+ `<pre data-qdacodes-store="1">${esc(JSON.stringify(payload))}</pre>`;
	},

	async saveSyncNote(libraryID) {
		if (!this.syncEnabled()) return;
		let library = Zotero.Libraries.get(libraryID);
		if (!library || !library.editable) return;
		if (this._syncBusy.has(libraryID)) {
			this.scheduleSyncNote(libraryID);
			return;
		}
		this._syncBusy.add(libraryID);
		try {
			// Changes that came from other computers go in first
			let { notes, changed } = await this.mergeSyncNotes(libraryID);
			if (changed) {
				this.notifyCodeMetaChanged(libraryID);
			}
			let note = notes[0] || null;
			if (note && !note.isEditable()) return;
			let section = this.localSection(libraryID);
			if (!note && !section.codes.length && !Object.keys(section.meta).length) return;
			// Sections of other prefixes are kept
			let stored = note ? this.parseSyncNote(note.getNote()) : null;
			let payload = {
				qdaCodesCodebook: 1,
				prefixes: Object.assign({}, stored ? stored.prefixes : {}, { [this.prefixKey()]: section })
			};
			let html = this.syncNoteHTML(libraryID, payload);
			if (note && note.getNote() == html) return;
			this._savingSyncNote++;
			try {
				if (!note) {
					note = new Zotero.Item("note");
					note.libraryID = libraryID;
					note.addTag(this.SYNC_NOTE_TAG, 0);
				}
				note.setNote(html);
				await note.saveTx();
				this._syncNoteIDs.add(note.id);
				this._syncNoteSeen.set(note.id, note.getNote());
			}
			finally {
				this._savingSyncNote--;
			}
		}
		finally {
			this._syncBusy.delete(libraryID);
		}
	},

	// Item changes matter only for sync notes (edited by a sync, for example)
	onItemNotify(event, ids, extraData) {
		if (this._savingSyncNote || !this.syncEnabled()) return;
		let libraries = new Set();
		for (let id of ids) {
			if (event == "delete") {
				if (this._syncNoteIDs.delete(id)) this._syncNoteSeen.delete(id);
				continue;
			}
			let item = Zotero.Items.get(id);
			if (!item || !item.isNote()) continue;
			if (this._syncNoteIDs.has(id) || this.isSyncNote(item)) {
				libraries.add(item.libraryID);
			}
		}
		if (!libraries.size) return;
		for (let libraryID of libraries) {
			this.pendingLibraries.add(libraryID);
		}
		if (this._batchDepth) return;
		this.scheduleRefresh();
	}
};
