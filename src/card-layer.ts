import { Component } from "obsidian";
import { applyCollapsed, buildCard, CardCallbacks } from "./card";
import { bottomReach, statusBarClearance } from "./margin-geometry";
import { ParsedComment } from "./parser";
import { CARD_ACTIVE_CLASS, cardKeys, highlightMarkers, LinkedLayer, registerLayer, unregisterLayer } from "./marker-link";

export interface AnchorItem {
	/** One or more back-to-back comments rendered as a single threaded card. */
	thread: ParsedComment[];
	/** Desired top, in pixels relative to the layer element. */
	top: number;
}

/** Prepares the way to a comment's thread before its card is looked up; true when the cards were hidden and will be drawn again. */
export type RevealPrep = (key: string) => boolean;

/** How long a reveal waits for the cards to come back after being hidden. */
const REVEAL_WAIT_MS = 3000;

/** Vertical gap kept between stacked cards. */
const STACK_GAP = 8;

/**
 * Owns the absolutely-positioned `.irc-margin-layer` element and the review
 * cards inside it. Reconciles cards across updates (so scrolling doesn't
 * rebuild the DOM) and stacks them so they never overlap.
 */
export class CardLayer implements LinkedLayer {
	readonly el: HTMLElement;
	private ownsPositioning = false;
	private cards = new Map<string, HTMLElement>();
	private owners = new Map<string, Component>();
	private layoutItems: Array<{ key: string; top: number }> = [];
	private resizeObserver: ResizeObserver;
	private spacer: HTMLElement | null = null;
	/** Card under the pointer, whose thread has its markers highlighted. */
	private hovered: HTMLElement | null = null;
	/** Asked first by reveal(): turns hidden cards back on and expands the thread. True when the cards will be drawn again. */
	private revealPrep: RevealPrep | null = null;
	/** A reveal waiting for the cards to be drawn again after they were hidden. */
	private pendingReveal: { key: string; focus: boolean; until: number } | null = null;

	constructor(private readonly parent: HTMLElement, widthPx: number) {
		// The layer is an absolutely-positioned child of the scroll container so
		// it scrolls natively with the content. That requires the scroller to be
		// a positioning context; make it one if it isn't (relative without
		// offsets doesn't change layout).
		if (parent.win.getComputedStyle(parent).position === "static") {
			parent.classList.add("irc-positioned-container");
			this.ownsPositioning = true;
		}
		this.el = parent.createDiv({ cls: "irc-margin-layer" });
		this.resizeObserver = new ResizeObserver(() => this.layout());
		this.setWidth(widthPx);
		registerLayer(parent, this);
	}

	setWidth(widthPx: number): void {
		this.el.style.setProperty("--irc-card-width", `${widthPx}px`);
	}

	/** Cards taller than `heightPx` scroll their messages; 0 (or unusable) means no limit. */
	setMaxHeight(heightPx: number | undefined): void {
		const limited = typeof heightPx === "number" && Number.isFinite(heightPx) && heightPx > 0;
		this.el.classList.toggle("irc-cards-limited", limited);
		if (limited) this.el.style.setProperty("--irc-card-max-height", `${heightPx}px`);
		else this.el.style.removeProperty("--irc-card-max-height");
	}

	/** Left edge of the cards in the parent's padding-box coordinates. */
	setLeft(leftPx: number): void {
		this.el.style.setProperty("--irc-card-left", `${leftPx}px`);
	}

	private static key(thread: ParsedComment[]): string {
		return JSON.stringify(thread.map((c) => [c.from, c.author, c.body, c.quote, c.id]));
	}

	/** Reconciles cards to `items`, then positions them with collision avoidance. */
	render(items: AnchorItem[], cb: CardCallbacks): void {
		const doc = this.el.ownerDocument;
		const focused = doc.activeElement;
		const input = focused?.tagName === "TEXTAREA" && this.el.contains(focused) ? focused as HTMLTextAreaElement : null;
		const focusKey = input?.closest<HTMLElement>("[data-irc-composer-key]")?.dataset.ircComposerKey;
		const selection = input ? [input.selectionStart, input.selectionEnd, input.selectionDirection] as const : null;
		const itemKey = (thread: ParsedComment[]) => JSON.stringify([cb.sourcePath, CardLayer.key(thread)]);
		const seen = new Set<string>();

		for (const item of items) {
			const key = itemKey(item.thread);
			seen.add(key);
			if (!this.cards.has(key)) {
				const owner = new Component();
				owner.load();
				this.owners.set(key, owner);
				const card = buildCard(item.thread, cb, owner);
				this.el.appendChild(card);
				this.resizeObserver.observe(card);
				this.linkCard(card);
				this.cards.set(key, card);
			}
			// The state lives in the plugin data, so it is re-read on every render.
			const card = this.cards.get(key);
			if (card && cb.onToggleCollapse) applyCollapsed(card, cb.isCollapsed?.(item.thread) ?? false);
		}

		// Drop cards that are no longer present.
		for (const [key, card] of this.cards) {
			if (!seen.has(key)) {
				this.unlinkCard(card);
				this.resizeObserver.unobserve(card);
				card.remove();
				this.owners.get(key)?.unload();
				this.owners.delete(key);
				this.cards.delete(key);
			}
		}

		this.layoutItems = items.map((item) => ({ key: itemKey(item.thread), top: item.top }));
		this.layout();
		this.finishPendingReveal();
		if (focusKey && input && !input.isConnected) {
			const replacement = Array.from(this.el.querySelectorAll<HTMLElement>("[data-irc-composer-key]")).find((el) => el.dataset.ircComposerKey === focusKey)?.querySelector("textarea");
			queueMicrotask(() => {
				if (!replacement?.isConnected || (doc.activeElement !== doc.body && doc.activeElement !== input)) return;
				replacement.focus({ preventScroll: true });
				if (selection) replacement.setSelectionRange(...selection);
			});
		}
	}

	/** Re-stack after async Markdown rendering or a user resizing a textarea. */
	private layout(): void {
		let prevBottom = -Infinity;
		for (const item of [...this.layoutItems].sort((a, b) => a.top - b.top)) {
			const card = this.cards.get(item.key);
			if (!card) continue;
			const top = Math.max(item.top, prevBottom + STACK_GAP);
			card.style.top = `${top}px`;
			prevBottom = top + card.offsetHeight;
		}
		this.updateBottomSpace(prevBottom);
	}

	/**
	 * Obsidian's status bar floats over the bottom-right of the pane, where the
	 * cards sit. The layer has no height of its own, so the scroller ends at the
	 * note or at the last card, whichever is lower, and a card at the very end
	 * would stay behind the bar. An invisible 1px spacer below the last card by
	 * the bar's height stretches the scroll range just enough; it changes nothing
	 * when the card ends well above the end of the note.
	 */
	private updateBottomSpace(lastCardBottom: number): void {
		const bar = this.parent.ownerDocument.querySelector<HTMLElement>(".status-bar");
		const reach = bottomReach(lastCardBottom, statusBarClearance(this.parent.getBoundingClientRect(), bar?.getBoundingClientRect() ?? null));
		if (reach === null) {
			this.spacer?.remove();
			this.spacer = null;
			return;
		}
		this.spacer ??= this.el.createDiv({ cls: "irc-margin-spacer" });
		this.spacer.style.top = `${reach - 1}px`;
	}

	/** Hovering a card highlights the markers of its thread in the note. */
	private linkCard(card: HTMLElement): void {
		card.addEventListener("mouseenter", () => {
			this.hovered = card;
			highlightMarkers(this.parent, cardKeys(card));
		});
		card.addEventListener("mouseleave", () => this.unlinkCard(card));
	}

	/** Drops the marker highlight of `card`, which the pointer left or which is being removed. */
	private unlinkCard(card: HTMLElement): void {
		if (this.hovered !== card) return;
		this.hovered = null;
		highlightMarkers(this.parent, []);
	}

	/** The card holding the comment `key`, if it is rendered. */
	cardFor(key: string): HTMLElement | null {
		for (const card of this.cards.values()) if (cardKeys(card).includes(key)) return card;
		return null;
	}

	/** Gives the card holding `key` the highlight border (or clears it with `null`). */
	highlightCard(key: string | null): void {
		const target = key === null ? null : this.cardFor(key);
		for (const card of this.cards.values()) card.classList.toggle(CARD_ACTIVE_CLASS, card === target);
	}

	/** Installs what reveal() needs from the plugin before it looks for the card (see RevealPrep). */
	setRevealPrep(prep: RevealPrep | null): void {
		this.revealPrep = prep;
	}

	/**
	 * Reveals the thread of the comment `key`: shows the cards again when they
	 * were hidden, expands the thread when it was collapsed, scrolls its card
	 * into view and focuses the reply box so the user can type at once. This is
	 * the single entry point used by marker clicks. With the cards hidden they
	 * are drawn on the next frame, so the reveal then finishes in render().
	 * Returns false when no card holds the comment.
	 */
	reveal(key: string, focus = true): boolean {
		this.pendingReveal = null;
		const redrawing = this.revealPrep?.(key) === true;
		const card = this.cardFor(key);
		if (!card) {
			if (!redrawing) return false;
			this.pendingReveal = { key, focus, until: Date.now() + REVEAL_WAIT_MS };
			return true;
		}
		this.open(card, focus);
		return true;
	}

	/** Opens a card (a collapsed one is expanded at once), brings it into view and, with `focus`, focuses its reply box. */
	private open(card: HTMLElement, focus: boolean): void {
		if (card.classList.contains("irc-collapsed")) applyCollapsed(card, false);
		card.scrollIntoView({ block: "nearest", inline: "nearest" });
		if (focus) (card.querySelector<HTMLTextAreaElement>(".irc-reply textarea") ?? card.querySelector<HTMLTextAreaElement>(".irc-initial textarea"))?.focus({ preventScroll: true });
	}

	private finishPendingReveal(): void {
		const pending = this.pendingReveal;
		if (!pending) return;
		if (Date.now() > pending.until) {
			this.pendingReveal = null;
			return;
		}
		const card = this.cardFor(pending.key);
		if (!card) return;
		this.pendingReveal = null;
		this.open(card, pending.focus);
	}

	clear(): void {
		if (this.hovered) this.unlinkCard(this.hovered);
		this.layoutItems = [];
		for (const owner of this.owners.values()) owner.unload();
		this.owners.clear();
		for (const card of this.cards.values()) card.remove();
		this.resizeObserver.disconnect();
		this.spacer?.remove();
		this.spacer = null;
		this.cards.clear();
	}

	destroy(): void {
		unregisterLayer(this.parent, this);
		this.pendingReveal = null;
		this.clear();
		this.el.remove();
		if (this.ownsPositioning) this.parent.classList.remove("irc-positioned-container");
	}
}
