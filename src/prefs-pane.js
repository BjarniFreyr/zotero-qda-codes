/* global Zotero, document */
"use strict";

// Script for the plugin's section in Edit → Settings.
// The prefix is saved only when the field is committed (leaving it or
// pressing Enter), not on every keystroke: otherwise each partial value
// ("c", "co", …) would briefly become the prefix and every tag starting with
// it would be remembered as a code.
var QDACodesPrefs = {
	PREF_PREFIX: "extensions.qdacodes.prefix",
	DEFAULT_PREFIX: "cod:",

	init() {
		let input = document.getElementById("qdacodes-pref-prefix");
		if (!input || input.dataset.qdaBound) return;
		input.dataset.qdaBound = "true";
		input.value = Zotero.Prefs.get(this.PREF_PREFIX, true) || this.DEFAULT_PREFIX;
		input.addEventListener("change", () => {
			let value = input.value.trim() || this.DEFAULT_PREFIX;
			input.value = value;
			if (value != Zotero.Prefs.get(this.PREF_PREFIX, true)) {
				Zotero.Prefs.set(this.PREF_PREFIX, value, true);
			}
		});
		input.addEventListener("keydown", (event) => {
			if (event.key == "Enter") input.blur();
		});
	}
};

// Zotero runs this script in a sandbox before inserting the pane, then sends a
// (non-bubbling) "load" event to the pane's root element; catch it in the
// capture phase.
document.addEventListener("load", (event) => {
	if (event.target && event.target.id == "qdacodes-prefs") {
		QDACodesPrefs.init();
	}
}, true);
