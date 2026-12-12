import { App, Component, Notice, Scope, setIcon } from "obsidian";
import type { ComposerDraft } from "./drafts";

interface ComposerOptions {
	edit?: boolean;
	onSaved?: () => void;
	onCancel?: () => void;
}

/** Class set while the text is taller than the field, so the field scrolls (see styles.css). */
export const CAPPED_CLASS = "irc-reply-input-capped";
const MAX_VIEWPORT_FRACTION = 0.4;
const MIN_MAX_HEIGHT = 120;
const FALLBACK_MAX_HEIGHT = 320;

/** Room a card with a max height keeps for what is not the text field: padding, borders, the reply box's spacing and a bit of the messages. */
const CARD_CHROME = 120;
/** The text field never shrinks under this inside a card with a max height (about two lines). */
const MIN_IN_CARD = 48;

/**
 * The tallest the text field may grow: 40% of the window's visible height, never under 120px.
 * In a card with a max height (`cardMaxHeight`, in px) the field is held lower so the field and
 * the send button stay inside the card: the card's height less its other parts, never under 48px.
 */
export function composerMaxHeight(viewportHeight: number | undefined, cardMaxHeight?: number): number {
	const byWindow = !viewportHeight || !Number.isFinite(viewportHeight) || viewportHeight <= 0
		? FALLBACK_MAX_HEIGHT
		: Math.max(MIN_MAX_HEIGHT, Math.round(viewportHeight * MAX_VIEWPORT_FRACTION));
	if (!cardMaxHeight || !Number.isFinite(cardMaxHeight) || cardMaxHeight <= 0) return byWindow;
	return Math.min(byWindow, Math.max(MIN_IN_CARD, Math.round(cardMaxHeight - CARD_CHROME)));
}

/** The card max height (px) the margin layer holding `input` sets, or undefined when there is none. */
function cardMaxHeightOf(input: HTMLElement): number | undefined {
	const raw = input.closest?.<HTMLElement>(".irc-cards-limited")?.style.getPropertyValue("--irc-card-max-height");
	const value = raw ? Number.parseFloat(raw) : NaN;
	return Number.isFinite(value) && value > 0 ? value : undefined;
}

/** Shared initial-comment/reply form. All resources belong to the card owner. */
export function buildComposer(parent: HTMLElement, app: App, owner: Component, draft: ComposerDraft, initial: boolean, post: (text: string) => Promise<boolean>, escape: () => void, options: ComposerOptions = {}): HTMLElement {
	const box = parent.createDiv({ cls: `irc-composer ${options.edit ? "irc-edit-composer" : initial ? "irc-initial" : "irc-reply"}` });
	box.dataset.ircComposerKey = draft.key;
	const input = box.createEl("textarea", {
		cls: "irc-reply-input",
		attr: { rows: initial ? "3" : "1", placeholder: options.edit ? "Edit comment…" : initial ? "Write a comment…" : "Reply…", "aria-label": options.edit ? "Edit comment" : initial ? "Write a comment" : "Write a reply" },
	});
	const actions = options.edit ? box.createDiv({ cls: "irc-edit-actions" }) : box;
	const send = actions.createEl("button", {
		cls: options.edit ? "irc-reply-send irc-edit-save" : "irc-reply-send",
		text: options.edit ? "Save" : undefined,
		attr: { "aria-label": options.edit ? "Save comment" : initial ? "Post comment" : "Send reply", title: options.edit ? "Save (Cmd/Ctrl+Enter)" : "Post (Cmd/Ctrl+Enter)", type: "button" },
	});
	if (!options.edit) setIcon(send, "send-horizontal");
	const cancel = options.onCancel ? actions.createEl("button", { cls: "irc-edit-cancel", text: "Cancel", attr: { "aria-label": "Cancel edit", type: "button" } }) : undefined;
	if (cancel) owner.registerDomEvent(cancel, "click", () => { if (!draft.submitting) options.onCancel?.(); });
	let disposed = false;
	let composing = false;
	const resize = () => {
		if (disposed || !input.isConnected || input.clientWidth === 0) return;
		// Reset first so deleting text shrinks the field. scrollHeight includes
		// padding; add the borders because the input uses border-box sizing.
		const scrollTop = input.scrollTop;
		input.setCssProps({ height: "auto" });
		const wanted = input.scrollHeight + input.offsetHeight - input.clientHeight;
		const limit = composerMaxHeight(input.win.innerHeight, cardMaxHeightOf(input));
		// Past the limit the field stops growing and scrolls inside itself, so a
		// huge paste cannot push the send button out of the card.
		input.setCssProps({ height: `${Math.min(wanted, limit)}px` });
		input.classList.toggle(CAPPED_CLASS, wanted > limit);
		if (wanted > limit) input.scrollTop = scrollTop;
	};
	const capture = () => draft.update(input.value, input.selectionStart, input.selectionEnd, input.selectionDirection);
	const paint = () => {
		if (input.value !== draft.text) {
			input.value = draft.text;
			input.setSelectionRange(draft.start, draft.end, draft.direction);
		}
		input.disabled = send.disabled = draft.submitting || box.classList.contains("aio-mention-composer-busy");
		if (cancel) cancel.disabled = draft.submitting;
		box.setAttribute("aria-busy", String(draft.submitting));
		resize();
	};
	paint();
	input.setSelectionRange(draft.start, draft.end, draft.direction);
	owner.register(draft.subscribe(paint));
	owner.register(() => { disposed = true; });
	let width = -1;
	let resizeFrame: number | undefined;
	const resizeObserver = new ResizeObserver(() => {
		// Height changes are ours; only width changes can alter line wrapping.
		if (disposed || input.clientWidth === width) return;
		width = input.clientWidth;
		// Changing an observed textarea's height during delivery creates a
		// ResizeObserver feedback warning. Resize on its owning window's frame.
		if (resizeFrame === undefined) resizeFrame = input.win.requestAnimationFrame(() => {
			resizeFrame = undefined;
			resize();
		});
	});
	resizeObserver.observe(input);
	owner.register(() => {
		resizeObserver.disconnect();
		if (resizeFrame !== undefined) input.win.cancelAnimationFrame(resizeFrame);
	});
	for (const event of ["input", "select", "keyup", "click", "blur"] as const) owner.registerDomEvent(input, event, capture);
	owner.registerDomEvent(input, "compositionstart", () => { composing = true; });
	owner.registerDomEvent(input, "compositionend", () => { composing = false; capture(); });

	const submit = async () => {
		if (disposed || composing || input.disabled || send.disabled || draft.submitting) return;
		capture();
		const text = draft.text.trim();
		if (!text) return;
		draft.busy(true);
		try {
			if (!await post(text)) throw new Error("The comment changed or was removed.");
			draft.clear();
			options.onSaved?.();
		} catch {
			new Notice("Could not save the comment. Your draft has been kept.");
		} finally {
			draft.busy(false);
		}
	};
	owner.registerDomEvent(send, "click", (event) => { event.preventDefault(); void submit(); });
	const submitKey = (event: KeyboardEvent) => {
		if (composing || event.isComposing) return;
		event.preventDefault();
		event.stopPropagation();
		if (!event.repeat) void submit();
		return false;
	};
	const escapeKey = (event: KeyboardEvent) => {
		if (composing || event.isComposing) return;
		event.preventDefault();
		event.stopPropagation();
		capture();
		escape();
		return false;
	};
	const scope = new Scope(app.scope);
	for (const modifier of ["Meta", "Ctrl"] as const) scope.register([modifier], "Enter", submitKey);
	scope.register([], "Escape", escapeKey);
	let active = false;
	const deactivate = () => {
		if (active) { active = false; app.keymap.popScope(scope); }
	};
	owner.registerDomEvent(input, "focus", () => {
		if (!active) { active = true; app.keymap.pushScope(scope); }
	});
	owner.registerDomEvent(input, "blur", deactivate);
	owner.register(deactivate);
	owner.registerDomEvent(input, "keydown", (event) => {
		if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey) submitKey(event);
		else if (event.key === "Escape" && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) escapeKey(event);
	});
	return box;
}
