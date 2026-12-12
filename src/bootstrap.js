/* global Services, Zotero, Components */
"use strict";

var QDACodes;
var chromeHandle;

function install() {}

async function startup({ id, version, rootURI }) {
	await Zotero.initializationPromise;

	// Register chrome://qdacodes/content/ for the panel window
	let aomStartup = Components.classes["@mozilla.org/addons/addon-manager-startup;1"]
		.getService(Components.interfaces.amIAddonManagerStartup);
	let manifestURI = Services.io.newURI(rootURI + "manifest.json");
	chromeHandle = aomStartup.registerChrome(manifestURI, [
		["content", "qdacodes", "content/"]
	]);

	Services.scriptloader.loadSubScript(rootURI + "qda-codes.js");
	Services.scriptloader.loadSubScript(rootURI + "palette.js");
	QDACodes.init({ id, version, rootURI });
	QDACodes.addToAllWindows();

	// Section in Edit → Settings (removed by Zotero when the plugin shuts down)
	Zotero.PreferencePanes.register({
		pluginID: id,
		src: rootURI + "prefs.xhtml",
		scripts: [rootURI + "prefs-pane.js"],
		label: "QDA Codes",
		image: rootURI + "icon.svg"
	});
}

function onMainWindowLoad({ window }) {
	QDACodes?.addToWindow(window);
}

function onMainWindowUnload({ window }) {
	QDACodes?.removeFromWindow(window);
}

function shutdown() {
	if (QDACodes) {
		QDACodes.removeFromAllWindows();
		QDACodes.shutdown();
		QDACodes = undefined;
	}
	if (chromeHandle) {
		chromeHandle.destruct();
		chromeHandle = null;
	}
}

function uninstall() {}
