/* global Zotero, QDACodes */
"use strict";

// Horizontal code picker: a floating panel with side-by-side columns (each
// branch opens its subcodes in the next column), a search box that can also
// create codes, and the recent codes at the top. It stays open so several
// codes can be applied in a row; Esc closes it.
Object.assign(QDACodes, {
	PALETTE_CSS: "chrome://qdacodes/content/palette.css",
	PALETTE_ID: "qdacodes-palette",
	MAX_RESULTS: 60,
	_paletteSheetWindows: new Set(),

	// Firefox caches chrome:// stylesheets by URL until Zotero restarts, so the
	// version in the URL makes an updated plugin load its new styles.
	styleSheetURL(url) {
		return url + "?v=" + encodeURIComponent(this.version || "");
	},

	ensurePaletteSheet(win) {
		if (this._paletteSheetWindows.has(win)) return;
		let utils = win.windowUtils;
		utils.loadSheetUsingURIString(this.styleSheetURL(this.PALETTE_CSS), utils.AUTHOR_SHEET);
		this._paletteSheetWindows.add(win);
		win.addEventListener("unload", () => this._paletteSheetWindows.delete(win), { once: true });
	},

	removePaletteSheets() {
		for (let win of this._paletteSheetWindows) {
			try {
				win.windowUtils.removeSheetUsingURIString(this.styleSheetURL(this.PALETTE_CSS), win.windowUtils.AUTHOR_SHEET);
			}
			catch (e) {}
		}
		this._paletteSheetWindows.clear();
	},

	closePalettes() {
		for (let win of this._paletteSheetWindows) {
			win.document.getElementById(this.PALETTE_ID)?.hidePopup();
		}
	},

	normalizeSearch(text) {
		return this.fold(text).trim();
	},

	// `reader` is null when the picker is opened from the codes panel; then
	// `options.win` is the window to show it in.
	openPalette(reader, items, screenPos, options = {}) {
		try {
			this._openPalette(reader, items, screenPos, options);
		}
		catch (e) {
			Zotero.logError(e);
		}
	},

	_openPalette(reader, items, screenPos, options = {}) {
		if (!items.length) return;
		let win = reader?._window || options.win || Zotero.getMainWindow();
		let doc = win.document;
		this.ensurePaletteSheet(win);
		doc.getElementById(this.PALETTE_ID)?.hidePopup();

		let HTML = "http://www.w3.org/1999/xhtml";
		let h = (tag, className, text) => {
			let el = doc.createElementNS(HTML, tag);
			if (className) el.className = className;
			if (text != null) el.textContent = text;
			return el;
		};

		let state = {
			reader,
			fromPanel: !!options.fromPanel,
			items,
			libraryID: items[0].libraryID,
			openPath: [], // keys of the open nodes, one per column starting from the second
			query: "",
			highlight: 0,
			results: [],
			cursor: null, // keyboard cursor in the columns: { col, row }
			colRows: [],
			h
		};

		let panel = doc.createXULElement("panel");
		panel.id = this.PALETTE_ID;
		panel.className = "qdacodes-palette";
		panel.setAttribute("noautofocus", "false");
		state.panel = panel;

		let root = h("div", "qp-root");
		let top = h("div", "qp-top");
		let input = h("input", "qp-search");
		input.setAttribute("type", "text");
		input.setAttribute("placeholder", "Search or create a code…");
		state.input = input;
		let target = h("span", "qp-target",
			items.length == 1 ? this.annotationExcerpt(items[0]) : `${items.length} annotations selected`);
		top.append(input, target);

		state.recentBox = h("div", "qp-recent");
		state.body = h("div", "qp-body");
		state.footer = h("div", "qp-footer");
		root.append(top, state.recentBox, state.body, state.footer);
		panel.appendChild(root);

		input.addEventListener("input", () => {
			state.query = input.value;
			state.highlight = 0;
			// The column cursor starts over when the search is cleared
			state.cursor = null;
			this.renderPaletteBody(state);
		});
		input.addEventListener("keydown", event => this.onPaletteKey(event, state));

		panel.addEventListener("popupshown", () => input.focus());
		panel.addEventListener("popuphidden", (event) => {
			if (event.target === panel) panel.remove();
		});

		(reader?._popupset || doc.getElementById("mainPopupSet") || doc.documentElement).appendChild(panel);
		this.renderPalette(state);
		if (screenPos || !reader) {
			panel.openPopupAtScreen(screenPos?.x || 0, screenPos?.y || 0, false);
		}
		else {
			panel.openPopup(reader._iframe, "overlap", 60, 60, false);
		}
	},

	annotationExcerpt(item) {
		let text = (item.annotationText || item.annotationComment || "").replace(/\s+/g, " ").trim();
		if (!text) return "1 annotation selected";
		return "“" + (text.length > 70 ? text.slice(0, 70) + "…" : text) + "”";
	},

	renderPalette(state) {
		this.renderRecent(state);
		this.renderPaletteBody(state);
		this.renderFooter(state);
	},

	// The pinned codes (with their slot numbers), then the recent codes that
	// aren't pinned. With nothing pinned, the first recent codes take the slots.
	renderRecent(state) {
		let { h } = state;
		let box = state.recentBox;
		box.replaceChildren();
		let pinned = this.pinnedCodes(state.libraryID);
		let pinnedKeys = new Set(pinned.map(c => this.codeKey(c)));
		let recent = this.recentCodes(state.libraryID).filter(c => !pinnedKeys.has(this.codeKey(c)));
		if (!pinned.length && !recent.length) {
			box.hidden = true;
			return;
		}
		box.hidden = false;
		let chip = (code, slot) => {
			let status = this.codeState(code, state.items);
			let el = h("button", "qp-chip qp-" + status);
			if (slot) {
				el.append(h("span", "qp-slot", String(slot)));
			}
			let dot = this.paletteDot(state, code);
			if (dot) el.append(dot);
			el.append(this.codePathLabel(code));
			el.setAttribute("title", (status == "all" ? "Click to remove" : "Click to apply")
				+ (slot ? ` · Alt+${slot} here, ${this.quickShortcutLabel(slot)} in the reader` : ""));
			el.addEventListener("click", () => this.paletteToggle(state, code));
			return el;
		};
		if (pinned.length) {
			let line = h("div", "qp-chip-line");
			line.append(h("span", "qp-recent-label", "★ Pinned"));
			pinned.forEach((code, index) => line.append(chip(code, index + 1)));
			box.append(line);
		}
		if (recent.length) {
			let line = h("div", "qp-chip-line");
			line.append(h("span", "qp-recent-label", "Recent"));
			recent.forEach((code, index) => {
				let slot = !pinned.length && index < this.MAX_PINNED ? index + 1 : 0;
				line.append(chip(code, slot));
			});
			box.append(line);
		}
	},

	// A dot in the code's color, or null when it has none
	paletteDot(state, code) {
		let color = this.getCodeMeta(state.libraryID, code).color;
		if (!color) return null;
		let dot = state.h("span", "qp-dot");
		dot.style.backgroundColor = color;
		return dot;
	},

	renderPaletteBody(state) {
		if (this.normalizeSearch(state.query)) {
			this.renderResults(state);
		}
		else {
			this.renderColumns(state);
		}
	},

	makeRow(state, { label, code, hasChildren, open, count, onOpen, path }) {
		let { h } = state;
		let status = code ? this.codeState(code, state.items) : "none";
		let row = h("div", "qp-row qp-" + status);
		if (hasChildren) row.classList.add("qp-branch");
		if (open) row.classList.add("qp-open");
		if (!code) row.classList.add("qp-virtual");

		let check = h("span", "qp-check", status == "all" ? "✓" : status == "some" ? "–" : "");
		if (code) {
			check.setAttribute("title", status == "all" ? "Remove code" : "Apply code");
			check.addEventListener("click", (event) => {
				event.stopPropagation();
				this.paletteToggle(state, code);
			});
		}
		row.append(check);
		let dot = code ? this.paletteDot(state, code) : null;
		if (dot) row.append(dot);
		if (path) {
			row.append(h("span", "qp-path", path));
		}
		row.append(h("span", "qp-name", label));
		if (count) {
			row.append(h("span", "qp-count", String(count)));
		}
		if (hasChildren) {
			row.append(h("span", "qp-arrow", "›"));
		}
		row.addEventListener("click", () => {
			if (hasChildren && onOpen) {
				onOpen();
			}
			else if (code) {
				this.paletteToggle(state, code);
			}
		});
		return row;
	},

	renderColumns(state) {
		let { h } = state;
		let body = state.body;
		let scrollLeft = body.querySelector(".qp-columns")?.scrollLeft || 0;
		body.replaceChildren();
		let tree = this.buildTree(this.allCodes(state.libraryID));

		// Revalidate the open path (codes may have changed)
		let nodes = [tree];
		let validPath = [];
		for (let key of state.openPath) {
			let next = nodes[nodes.length - 1].children.get(key);
			if (!next || !next.children.size) break;
			nodes.push(next);
			validPath.push(key);
		}
		state.openPath = validPath;

		let columns = h("div", "qp-columns");
		if (!tree.children.size) {
			columns.append(h("div", "qp-empty", "No codes yet. Type a name above and press Enter to create one."));
		}
		// The rows of each column, for keyboard navigation:
		// { el, code, key, hasChildren, onOpen }
		state.colRows = [];
		nodes.forEach((node, depth) => {
			let col = h("div", "qp-col");
			let rows = [];
			let addRow = (entry, row) => {
				entry.el = row;
				let rowIndex = rows.length;
				// A click also moves the keyboard cursor there
				row.addEventListener("mousedown", () => {
					state.cursor = { col: depth, row: rowIndex };
				});
				rows.push(entry);
				col.append(row);
			};
			if (depth > 0) {
				col.append(h("div", "qp-col-title", node.name));
				if (node.code) {
					addRow({ code: node.code, key: null, hasChildren: false },
						this.makeRow(state, { label: node.name + " (itself)", code: node.code }));
					col.append(h("div", "qp-sep"));
				}
			}
			for (let child of this.sortedChildren(node)) {
				let hasChildren = child.children.size > 0;
				let onOpen = () => {
					state.openPath = state.openPath.slice(0, depth).concat(child.key);
					this.renderColumns(state);
					let cols = state.body.querySelector(".qp-columns");
					cols.scrollLeft = cols.scrollWidth;
				};
				addRow({ code: child.code, key: child.key, hasChildren, onOpen }, this.makeRow(state, {
					label: child.name,
					code: child.code,
					hasChildren,
					open: state.openPath[depth] == child.key,
					count: hasChildren ? this.countApplied(child, state.items) : 0,
					onOpen
				}));
			}
			state.colRows.push(rows);
			columns.append(col);
		});
		body.append(columns);
		columns.scrollLeft = scrollLeft;
		this.showPaletteCursor(state, false);
	},

	// Marks the keyboard cursor's row (state.cursor = { col, row }), after
	// moving it back inside the columns if the codes changed
	showPaletteCursor(state, scroll = true) {
		let cursor = state.cursor;
		let cols = state.colRows || [];
		if (!cursor || !cols.length) return;
		cursor.col = Math.min(cursor.col, cols.length - 1);
		while (cursor.col > 0 && !cols[cursor.col].length) cursor.col--;
		let rows = cols[cursor.col];
		if (!rows.length) {
			state.cursor = null;
			return;
		}
		cursor.row = Math.max(0, Math.min(cursor.row, rows.length - 1));
		for (let el of state.body.querySelectorAll(".qp-col .qp-highlight")) {
			el.classList.remove("qp-highlight");
		}
		let el = rows[cursor.row].el;
		el.classList.add("qp-highlight");
		if (scroll) el.scrollIntoView({ block: "nearest", inline: "nearest" });
	},

	// Arrow keys, Enter and Space in the columns (search box empty). The focus
	// stays in the search box, so typing starts a search right away.
	onColumnKey(event, state) {
		let key = event.key;
		let cols = state.colRows || [];
		if (!cols.length || !cols[0].length) return false;
		let isMove = ["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight"].includes(key);
		let isAction = key == "Enter" || (key == " " && state.input.value == "");
		if (!isMove && !isAction) return false;
		event.preventDefault();
		event.stopPropagation();
		if (!state.cursor) {
			// The first key only shows the cursor (Enter/Space act on nothing yet)
			if (isMove) {
				state.cursor = { col: 0, row: 0 };
				this.showPaletteCursor(state);
			}
			return true;
		}
		let { col, row } = state.cursor;
		let rows = cols[col] || [];
		let entry = rows[row];
		if (key == "ArrowDown" || key == "ArrowUp") {
			let n = rows.length;
			state.cursor.row = (row + (key == "ArrowDown" ? 1 : n - 1)) % n;
			this.showPaletteCursor(state);
		}
		else if (key == "ArrowRight") {
			if (entry && entry.hasChildren && entry.onOpen) {
				entry.onOpen();
				state.cursor = { col: col + 1, row: 0 };
				this.showPaletteCursor(state);
			}
		}
		else if (key == "ArrowLeft") {
			if (col > 0) {
				let parentKey = state.openPath[col - 1];
				let parentRow = cols[col - 1].findIndex(r => r.key == parentKey);
				state.cursor = { col: col - 1, row: Math.max(0, parentRow) };
				this.showPaletteCursor(state);
			}
		}
		else if (entry) {
			if (entry.code) {
				this.paletteToggle(state, entry.code);
			}
			else if (entry.hasChildren && entry.onOpen) {
				entry.onOpen();
				state.cursor = { col: col + 1, row: 0 };
				this.showPaletteCursor(state);
			}
		}
		return true;
	},

	// Alt+1…9: toggles the pinned code in that slot (or, with nothing pinned,
	// the recent code)
	onPaletteSlotKey(event, state) {
		if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return false;
		let match = /^Digit([1-9])$/.exec(event.code || "");
		if (!match || state.input.value != "") return false;
		event.preventDefault();
		event.stopPropagation();
		let code = this.quickCodes(state.libraryID).codes[parseInt(match[1]) - 1];
		if (code) this.paletteToggle(state, code);
		return true;
	},

	searchResults(state) {
		let query = this.normalizeSearch(state.query);
		let results = [];
		for (let code of this.allCodes(state.libraryID)) {
			let label = this.codePathLabel(code);
			let norm = this.normalizeSearch(this.codeParts(code).join("/"));
			let leaf = this.normalizeSearch(this.codeParts(code).slice(-1)[0]);
			let index = norm.indexOf(query);
			if (index == -1 && this.normalizeSearch(label).indexOf(query) == -1) continue;
			let rank = leaf.startsWith(query) ? 0 : leaf.includes(query) ? 1 : 2;
			results.push({ code, label, rank });
		}
		results.sort((a, b) => a.rank - b.rank || this.collator.compare(a.label, b.label));
		results = results.slice(0, this.MAX_RESULTS);

		let newCode = this.makeCode(state.libraryID, state.query);
		if (newCode && !this.allCodes(state.libraryID).includes(newCode)) {
			results.push({ create: true, code: newCode, label: this.codePathLabel(newCode) });
		}
		return results;
	},

	renderResults(state) {
		let { h } = state;
		let body = state.body;
		body.replaceChildren();
		state.results = this.searchResults(state);
		if (state.highlight >= state.results.length) {
			state.highlight = Math.max(0, state.results.length - 1);
		}
		let list = h("div", "qp-results");
		state.results.forEach((result, index) => {
			let row;
			if (result.create) {
				row = h("div", "qp-row qp-create");
				row.append(h("span", "qp-check", "+"), h("span", "qp-name", `Create code “${result.label}” and apply it`));
				row.addEventListener("click", () => this.paletteCreate(state, result.code));
			}
			else {
				let parts = this.codeParts(result.code);
				row = this.makeRow(state, {
					label: parts.slice(-1)[0],
					path: parts.length > 1 ? parts.slice(0, -1).join(" › ") + " › " : "",
					code: result.code
				});
			}
			if (index == state.highlight) row.classList.add("qp-highlight");
			row.addEventListener("mouseenter", () => {
				state.highlight = index;
				list.querySelectorAll(".qp-highlight").forEach(el => el.classList.remove("qp-highlight"));
				row.classList.add("qp-highlight");
			});
			list.append(row);
		});
		if (!state.results.length) {
			list.append(h("div", "qp-empty", "Nothing found."));
		}
		body.append(list);
		list.querySelector(".qp-highlight")?.scrollIntoView({ block: "nearest" });
	},

	renderFooter(state) {
		let { h } = state;
		let footer = state.footer;
		footer.replaceChildren();
		footer.append(h("span", "qp-hint",
			"↑↓ move · → opens subcodes · ← back · Enter/Space applies/removes · Alt+1–9 slots · Esc closes"));
		let spacer = h("span", "qp-spacer");
		footer.append(spacer);

		if (!state.fromPanel) {
			let panelLink = h("button", "qp-link", "Codes panel");
			panelLink.addEventListener("click", () => {
				state.panel.hidePopup();
				this.runInChrome(() => this.openPanel({ attachmentID: state.items[0].parentID }));
			});
			footer.append(panelLink);
		}

		let unused = this.unusedCodes(state.libraryID);
		if (unused.length) {
			let forget = h("button", "qp-link", `Forget ${unused.length} unused`);
			forget.addEventListener("click", () => {
				let win = state.panel.ownerGlobal;
				state.panel.hidePopup();
				this.runInChrome(() => this.forgetUnused(win, state.libraryID));
			});
			footer.append(forget);
		}
	},

	onPaletteKey(event, state) {
		let searching = !!this.normalizeSearch(state.query);
		if (event.key == "Escape" && state.query) {
			event.preventDefault();
			event.stopPropagation();
			state.input.value = "";
			state.query = "";
			this.renderPaletteBody(state);
			return;
		}
		if (this.onPaletteSlotKey(event, state)) return;
		if (!searching) {
			this.onColumnKey(event, state);
			return;
		}
		if (event.key == "ArrowDown" || event.key == "ArrowUp") {
			event.preventDefault();
			let n = state.results.length;
			if (!n) return;
			state.highlight = (state.highlight + (event.key == "ArrowDown" ? 1 : n - 1)) % n;
			this.renderResults(state);
		}
		else if (event.key == "Enter") {
			event.preventDefault();
			let result = state.results[state.highlight];
			if (!result) return;
			if (result.create) {
				this.paletteCreate(state, result.code);
			}
			else {
				this.paletteToggle(state, result.code);
			}
		}
	},

	async paletteToggle(state, code) {
		let remove = this.codeState(code, state.items) == "all";
		await this.toggleCode(state.items, code, remove);
		if (state.panel.state == "open" || state.panel.state == "showing") {
			this.renderPalette(state);
			state.input.focus();
		}
	},

	async paletteCreate(state, code) {
		await this.toggleCode(state.items, code, false);
		state.input.value = "";
		state.query = "";
		// Open the columns down to the newly created code
		let parts = this.codeParts(code);
		state.openPath = parts.slice(0, -1).map(part => part.toLowerCase());
		if (state.panel.state == "open" || state.panel.state == "showing") {
			this.renderPalette(state);
			state.input.focus();
		}
	}
});
