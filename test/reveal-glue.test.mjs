import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
import { documentFixture } from "./helpers/dom.mjs";

const bundle = await build({ stdin: { contents: `
 export * from './src/drafts.ts'; export * from './src/comment-edit.ts'; export * from './src/card-layer.ts'; export * from './src/parser.ts';
 export * from './src/marker-link.ts'; export * from './src/collapse-state.ts'; export { Component } from 'obsidian';
`, resolveDir: process.cwd() }, bundle: true, platform: "node", format: "esm", write: false,
	plugins: [{ name: "host", setup(builder) {
		builder.onResolve({ filter: /^obsidian$/ }, () => ({ path: "obsidian", namespace: "host" }));
		builder.onLoad({ filter: /.*/, namespace: "host" }, () => ({ contents: `
 export class Component { cleanup = []; load() {} register(fn) { this.cleanup.push(fn); } unload() { for (const fn of this.cleanup.reverse()) fn(); this.cleanup = []; }
 addChild(child) { child.load(); return child; } removeChild(child) { child.unload(); return child; }
 registerDomEvent(el, event, fn) { el.addEventListener(event, fn); this.register(() => el.removeEventListener(event, fn)); } }
 export class Scope { register() {} } export class Notice {} export function setIcon() {}
` }));
	} }],
});
const api = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`);
const { DraftStore, commentMarkdown, parseComments, CardLayer, threadKey, threadKeyOfComment, CollapseState } = api;

const NOTE = [commentMarkdown("Ana", "First", null, "one"), commentMarkdown("Bia", "Second", null, "two")].join("\n\n");

/** A layer with two cards whose collapsed and hidden states the test drives, like the plugin does. */
function fixture({ collapsed = [], hidden = false } = {}) {
	const doc = documentFixture(), drafts = new DraftStore();
	Object.getPrototypeOf(doc.body).scrollIntoView ??= function scrollIntoView() { this.scrolled = (this.scrolled ?? 0) + 1; };
	const state = { collapsed: new Set(collapsed), hidden };
	const app = { scope: {}, keymap: { pushScope() {}, popScope() {} } };
	const cb = { app, drafts, sourcePath: "Note.md", onEscape() {}, onPost: async () => true, onReply: async () => true, onDelete() {}, onResolve() {}, renderBody(el, text) { el.setText(text); },
		isCollapsed: (thread) => state.collapsed.has(threadKey(thread)), onToggleCollapse() {} };
	const layer = new CardLayer(doc.body, 240);
	const threads = api.groupComments(parseComments(NOTE), NOTE);
	const items = threads.map((thread, i) => ({ thread, top: i * 100 }));
	// What a renderer does on a draw: nothing while hidden, the cards otherwise.
	const draw = () => { if (state.hidden) layer.clear(); else layer.render(items, cb); };
	draw();
	const cards = () => layer.el.querySelectorAll(".irc-card");
	const preps = [];
	layer.setRevealPrep((key) => {
		preps.push(key);
		const thread = threadKeyOfComment(NOTE, key);
		state.collapsed.delete(thread);
		const wasHidden = state.hidden;
		if (wasHidden) state.hidden = false;
		return wasHidden;
	});
	return { doc, layer, state, draw, cards, preps };
}

test("a minimized thread is expanded by the click on its marker, with the focus in the reply box", () => {
	const f = fixture({ collapsed: [threadKey(parseComments(NOTE).slice(1, 2))] });
	const [first, second] = f.cards();
	assert.equal(second.classList.contains("irc-collapsed"), true);
	assert.equal(f.layer.reveal("two"), true);
	assert.equal(second.classList.contains("irc-collapsed"), false);
	assert.equal(f.doc.activeElement, second.querySelector(".irc-reply textarea"));
	assert.equal(first.classList.contains("irc-collapsed"), false);
});

test("a thread that is not minimized opens exactly as before", () => {
	const f = fixture();
	assert.equal(f.layer.reveal("one"), true);
	assert.equal(f.doc.activeElement, f.cards()[0].querySelector(".irc-reply textarea"));
	assert.deepEqual(f.preps, ["one"]);
});

test("with the cards hidden the click brings them back and the reveal finishes when they are drawn", () => {
	const f = fixture({ hidden: true });
	assert.equal(f.cards().length, 0);
	assert.equal(f.layer.reveal("two"), true, "accepted while the cards are on their way");
	assert.equal(f.state.hidden, false);
	assert.equal(f.doc.activeElement, f.doc.body, "nothing to focus until the cards are drawn");
	f.draw();
	assert.equal(f.cards().length, 2);
	assert.equal(f.doc.activeElement, f.cards()[1].querySelector(".irc-reply textarea"));
	f.draw();
	f.doc.body.focus();
	f.draw();
	assert.equal(f.doc.activeElement, f.doc.body, "the reveal ran once");
});

test("hidden and minimized together: the card comes back expanded and focused", () => {
	const f = fixture({ hidden: true, collapsed: [threadKey(parseComments(NOTE).slice(0, 1))] });
	assert.equal(f.layer.reveal("one"), true);
	f.draw();
	const [first] = f.cards();
	assert.equal(first.classList.contains("irc-collapsed"), false);
	assert.equal(f.doc.activeElement, first.querySelector(".irc-reply textarea"));
});

test("a reveal that never gets its cards drops out after a while and a new click starts over", (t) => {
	t.mock.timers.enable({ apis: ["Date"] });
	const f = fixture({ hidden: true });
	f.layer.reveal("one");
	t.mock.timers.tick(10000);
	f.draw(); // the cards are back, but the wait expired and nothing was focused
	assert.equal(f.cards().length, 2);
	assert.equal(f.doc.activeElement, f.doc.body);
	assert.equal(f.layer.reveal("two"), true);
	assert.equal(f.doc.activeElement, f.cards()[1].querySelector(".irc-reply textarea"));
});

test("a comment that no card holds, with the cards shown, still reveals nothing", () => {
	const f = fixture();
	assert.equal(f.layer.reveal("nope"), false);
});

test("without a prep the layer reveals as it always did", () => {
	const f = fixture();
	f.layer.setRevealPrep(null);
	assert.equal(f.layer.reveal("two"), true);
	assert.equal(f.doc.activeElement, f.cards()[1].querySelector(".irc-reply textarea"));
});

test("threadKeyOfComment finds the thread by comment id or by range, and null for none", () => {
	const text = commentMarkdown("Ana", "First", null, "one") + " " + commentMarkdown("Bia", "Reply", null, "two") + "\n\nText " + "%% ::Cy:: legacy %%";
	const comments = parseComments(text);
	const threads = api.groupComments(comments, text);
	assert.equal(threadKeyOfComment(text, "two"), threadKey(threads[0]));
	assert.equal(threadKeyOfComment(text, "one"), threadKey(threads[0]));
	const legacy = comments.find((c) => !c.id);
	assert.equal(threadKeyOfComment(text, `${legacy.from}:${legacy.to}`), threadKey(threads[1]));
	assert.equal(threadKeyOfComment(text, "missing"), null);
});
