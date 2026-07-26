/*
 * Scroll Memory
 * Remembers where you stopped reading in each note and puts you back there.
 *
 * Written as plain CommonJS on purpose: Obsidian loads main.js directly, so
 * there is no build step, no node_modules, and it is readable in the vault.
 *
 * Why it exists: the community "Remember Scrollposition" plugin only listened
 * for scroll events on `.cm-scroller`, which exists in editing mode only, so
 * nothing was ever recorded while reading. It also expired saved positions
 * after 14 days by default. See README.md in this folder.
 */

const { Plugin, PluginSettingTab, Setting, MarkdownView, Notice } = require("obsidian");

const DEFAULT_SETTINGS = {
	restoreOnOpen: true,
	saveDebounceMs: 400,
	maxAgeDays: 0, // 0 = never expire
	maxEntries: 800,
	showRestoreNotice: false,
};

const DEFAULT_DATA = { settings: DEFAULT_SETTINGS, positions: {} };

/* ------------------------------------------------------------------ */
/* Reading and writing the scroll position of a MarkdownView           */
/* ------------------------------------------------------------------ */

/**
 * Current top-of-screen position, expressed as a (possibly fractional) line
 * number. Line numbers survive window resizes and font changes; raw pixel
 * offsets do not, which is why they are not what gets stored.
 */
function readPosition(view) {
	try {
		if (view.getMode() === "preview") {
			const n = view.previewMode && view.previewMode.getScroll();
			if (typeof n !== "number" || !isFinite(n)) return null;
			return { line: Math.max(0, n), mode: "preview" };
		}
		const cm = view.editor && view.editor.cm;
		if (!cm || !cm.scrollDOM) return null;
		if (cm.scrollDOM.scrollTop <= 0) return { line: 0, mode: "source" };
		const rect = cm.scrollDOM.getBoundingClientRect();
		// `false` = clamp to the nearest position instead of returning null.
		const pos = cm.posAtCoords({ x: rect.left + 8, y: rect.top + 2 }, false);
		if (typeof pos !== "number") return null;
		return { line: cm.state.doc.lineAt(pos).number, mode: "source" };
	} catch (e) {
		console.error("Scroll Memory: failed to read position", e);
		return null;
	}
}

/** Returns true if the scroll actually landed somewhere. */
function applyPosition(view, entry) {
	try {
		if (!entry || !(entry.line > 0)) return false;

		if (view.getMode() === "preview") {
			if (!view.previewMode || !view.previewMode.applyScroll) return false;
			view.previewMode.applyScroll(entry.line);
			return true;
		}

		const cm = view.editor && view.editor.cm;
		if (!cm || !cm.scrollDOM || !cm.state) return false;
		const doc = cm.state.doc;
		if (doc.lines <= 1) return false; // not laid out yet, retry later
		const line = Math.max(1, Math.min(doc.lines, Math.round(entry.line)));
		const block = cm.lineBlockAt(doc.line(line).from);
		if (!block) return false;
		// block.top is relative to the content element, which itself sits at an
		// offset inside the scroller (padding, inline title). Convert once.
		const contentTop =
			cm.contentDOM.getBoundingClientRect().top -
			cm.scrollDOM.getBoundingClientRect().top +
			cm.scrollDOM.scrollTop;
		cm.scrollDOM.scrollTop = contentTop + block.top;
		return cm.scrollDOM.scrollTop > 0;
	} catch (e) {
		console.error("Scroll Memory: failed to apply position", e);
		return false;
	}
}

/* ------------------------------------------------------------------ */

module.exports = class ScrollMemoryPlugin extends Plugin {
	async onload() {
		await this.loadPluginData();
		this.addSettingTab(new ScrollMemorySettingTab(this.app, this));

		this.saveTimers = {};
		this.wiredLeaves = new WeakSet();
		this.suppressUntil = 0;
		this.saveQueued = false;

		this.addCommand({
			id: "restore-scroll-position",
			name: "Restore scroll position for this note",
			callback: () => {
				const view = this.app.workspace.getActiveViewOfType(MarkdownView);
				if (view) this.restore(view, true);
			},
		});
		this.addCommand({
			id: "save-scroll-position",
			name: "Save scroll position for this note now",
			callback: () => {
				const view = this.app.workspace.getActiveViewOfType(MarkdownView);
				if (!view) return;
				this.capture(view);
				new Notice("Scroll position saved.");
			},
		});
		this.addCommand({
			id: "forget-scroll-position",
			name: "Forget scroll position for this note",
			callback: () => {
				const view = this.app.workspace.getActiveViewOfType(MarkdownView);
				if (!view || !view.file) return;
				delete this.data.positions[view.file.path];
				this.persist();
				new Notice("Scroll position forgotten.");
			},
		});

		this.app.workspace.onLayoutReady(() => {
			this.wireAll();
			if (this.data.settings.restoreOnOpen) {
				const view = this.app.workspace.getActiveViewOfType(MarkdownView);
				if (view) this.restore(view);
			}
		});

		// New leaves appear on split, tab open, mode switch.
		this.registerEvent(this.app.workspace.on("layout-change", () => this.wireAll()));

		this.registerEvent(
			this.app.workspace.on("file-open", (file) => {
				if (!file) return;
				this.wireAll();
				if (!this.data.settings.restoreOnOpen) return;
				const view = this.app.workspace.getActiveViewOfType(MarkdownView);
				if (view && view.file && view.file.path === file.path) this.restore(view);
			})
		);

		// Save before the view goes away or switches files.
		this.registerEvent(
			this.app.workspace.on("active-leaf-change", () => {
				if (this.lastActive) this.capture(this.lastActive);
				this.lastActive = this.app.workspace.getActiveViewOfType(MarkdownView);
			})
		);
		this.registerEvent(this.app.workspace.on("quit", () => this.flush()));

		this.registerEvent(
			this.app.vault.on("rename", (file, oldPath) => {
				const entry = this.data.positions[oldPath];
				if (!entry) return;
				delete this.data.positions[oldPath];
				this.data.positions[file.path] = entry;
				this.persist();
			})
		);
		this.registerEvent(
			this.app.vault.on("delete", (file) => {
				if (!this.data.positions[file.path]) return;
				delete this.data.positions[file.path];
				this.persist();
			})
		);
	}

	onunload() {
		this.flush();
	}

	/* ---------------- wiring ---------------- */

	wireAll() {
		this.app.workspace.getLeavesOfType("markdown").forEach((leaf) => {
			const view = leaf.view;
			if (!(view instanceof MarkdownView)) return;
			if (this.wiredLeaves.has(view)) return;
			this.wiredLeaves.add(view);
			// Scroll events do not bubble, but they DO capture. Listening on the
			// view container with capture:true therefore catches the editor
			// scroller AND the reading-mode scroller, and keeps working across
			// mode switches without rewiring. This is the bug in the old plugin.
			this.registerDomEvent(
				view.contentEl,
				"scroll",
				() => this.onScroll(view),
				{ capture: true, passive: true }
			);
		});
	}

	onScroll(view) {
		if (Date.now() < this.suppressUntil) return; // our own restore scrolling
		if (!view.file) return;
		const key = view.file.path;
		window.clearTimeout(this.saveTimers[key]);
		this.saveTimers[key] = window.setTimeout(
			() => this.capture(view),
			this.data.settings.saveDebounceMs
		);
	}

	/* ---------------- save ---------------- */

	capture(view) {
		if (!view || !view.file) return;
		const pos = readPosition(view);
		if (!pos) return;
		const path = view.file.path;
		if (pos.line <= 0) {
			// Back at the very top means "no position worth keeping".
			if (this.data.positions[path]) {
				delete this.data.positions[path];
				this.persist();
			}
			return;
		}
		this.data.positions[path] = { line: pos.line, mode: pos.mode, updated: Date.now() };
		this.persist();
	}

	/* ---------------- restore ---------------- */

	restore(view, force = false) {
		if (!view || !view.file) return;
		const entry = this.data.positions[view.file.path];
		if (!entry) return;

		const maxAge = this.data.settings.maxAgeDays;
		if (maxAge > 0 && Date.now() - entry.updated > maxAge * 86400000) return;

		// Retry: on a fresh open the document is often not laid out yet, so the
		// first attempt has nothing to measure against.
		const delays = [0, 50, 150, 400, 900];
		delays.forEach((ms) => {
			window.setTimeout(() => {
				const live = this.app.workspace.getActiveViewOfType(MarkdownView);
				if (!live || !live.file || live.file.path !== view.file.path) return;
				if (!force && this.currentTop(live) > 4) return; // already positioned
				this.suppressUntil = Date.now() + 1200;
				const ok = applyPosition(live, entry);
				if (ok && this.data.settings.showRestoreNotice && ms === 0) {
					new Notice(`Restored to line ${Math.round(entry.line)}`);
				}
			}, ms);
		});
	}

	currentTop(view) {
		try {
			if (view.getMode() === "preview") {
				const el = view.contentEl.querySelector(".markdown-preview-view");
				return el ? el.scrollTop : 0;
			}
			const cm = view.editor && view.editor.cm;
			return cm && cm.scrollDOM ? cm.scrollDOM.scrollTop : 0;
		} catch (e) {
			return 0;
		}
	}

	/* ---------------- persistence ---------------- */

	async loadPluginData() {
		const loaded = (await this.loadData()) || {};
		this.data = {
			settings: Object.assign({}, DEFAULT_SETTINGS, loaded.settings || {}),
			positions: loaded.positions || {},
		};
		// One-time import from the old plugin's array format, if present.
		if (Array.isArray(loaded.scrollpositions)) {
			loaded.scrollpositions.forEach((e) => {
				if (!e || !e.path || this.data.positions[e.path]) return;
				const line = e.editorRange && e.editorRange.from && e.editorRange.from.line;
				if (line > 0) {
					this.data.positions[e.path] = { line, mode: "source", updated: e.updated || Date.now() };
				}
			});
		}
	}

	/** Coalesces writes so a scroll burst does not hammer data.json. */
	persist() {
		this.prune();
		if (this.saveQueued) return;
		this.saveQueued = true;
		window.setTimeout(() => {
			this.saveQueued = false;
			this.saveData(this.data).catch((e) => console.error("Scroll Memory: save failed", e));
		}, 1000);
	}

	flush() {
		this.saveQueued = false;
		this.saveData(this.data).catch(() => {});
	}

	prune() {
		const { maxAgeDays, maxEntries } = this.data.settings;
		const entries = Object.entries(this.data.positions);
		if (maxAgeDays > 0) {
			const cutoff = Date.now() - maxAgeDays * 86400000;
			entries.forEach(([p, e]) => {
				if (e.updated < cutoff) delete this.data.positions[p];
			});
		}
		const remaining = Object.entries(this.data.positions);
		if (maxEntries > 0 && remaining.length > maxEntries) {
			remaining
				.sort((a, b) => a[1].updated - b[1].updated)
				.slice(0, remaining.length - maxEntries)
				.forEach(([p]) => delete this.data.positions[p]);
		}
	}
};

/* ------------------------------------------------------------------ */

class ScrollMemorySettingTab extends PluginSettingTab {
	constructor(app, plugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display() {
		const { containerEl } = this;
		containerEl.empty();

		new Setting(containerEl)
			.setName("Restore on open")
			.setDesc("Jump to the saved position when a note is opened.")
			.addToggle((t) =>
				t.setValue(this.plugin.data.settings.restoreOnOpen).onChange((v) => this.save("restoreOnOpen", v))
			);

		new Setting(containerEl)
			.setName("Confirm each restore")
			.setDesc("Show a brief notice naming the line it jumped to. Useful while checking that it works.")
			.addToggle((t) =>
				t
					.setValue(this.plugin.data.settings.showRestoreNotice)
					.onChange((v) => this.save("showRestoreNotice", v))
			);

		new Setting(containerEl)
			.setName("Save delay (ms)")
			.setDesc("How long scrolling must pause before the position is recorded.")
			.addText((t) =>
				t.setValue(String(this.plugin.data.settings.saveDebounceMs)).onChange((v) => {
					const n = parseInt(v, 10);
					if (Number.isInteger(n) && n >= 50 && n <= 5000) this.save("saveDebounceMs", n);
				})
			);

		new Setting(containerEl)
			.setName("Expire after (days)")
			.setDesc("0 keeps positions forever. This is the default, because a note you return to after a month is exactly the one worth remembering.")
			.addText((t) =>
				t.setValue(String(this.plugin.data.settings.maxAgeDays)).onChange((v) => {
					const n = parseInt(v, 10);
					if (Number.isInteger(n) && n >= 0) this.save("maxAgeDays", n);
				})
			);

		new Setting(containerEl)
			.setName("Stored notes")
			.setDesc(`${Object.keys(this.plugin.data.positions).length} positions saved.`)
			.addButton((b) =>
				b.setButtonText("Clear all").onClick(async () => {
					this.plugin.data.positions = {};
					await this.plugin.saveData(this.plugin.data);
					this.display();
				})
			);
	}

	async save(key, value) {
		this.plugin.data.settings[key] = value;
		await this.plugin.saveData(this.plugin.data);
	}
}
