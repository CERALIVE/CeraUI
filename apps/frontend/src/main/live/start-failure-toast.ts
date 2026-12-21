import type { NotificationType } from "@ceraui/rpc/schemas";
import { flushSync, onDestroy, onMount, untrack } from "svelte";
import { get, writable } from "svelte/store";
import { type ExternalToast, type ToastT, toast } from "svelte-sonner";
import type StartRefusalActions from "./StartRefusalActions.svelte";

type Options = ExternalToast<typeof StartRefusalActions>;
type Failure = {
	readonly type: NotificationType;
	readonly message: NonNullable<ToastT["title"]>;
	readonly options: Options;
	readonly settle?: () => void;
};
type Host = string | undefined;
type Interaction = "hover" | "press";
type Card = {
	move: () => void;
	end: () => void;
	clock: () => void;
	finish: () => void;
};
let sequence = 0;

// Only movable failures use this clock. Sonner cannot transfer its private
// remaining time to another host, so it renders these records without expiry.
class FailureLayout {
	readonly inline = writable<Host>(undefined);
	readonly #cards = new Map<string, Card>();
	readonly #paused = new Map<Host, Map<Interaction, HTMLOListElement>>();
	#host: Host;
	#keyboardList?: HTMLOListElement;

	#leave = (event: FocusEvent) => {
		if (
			event.relatedTarget instanceof Node &&
			this.#keyboardList?.contains(event.relatedTarget)
		)
			return;
		this.keyboard();
	};

	keyboard(list?: HTMLOListElement) {
		if (list === this.#keyboardList) return;
		this.#keyboardList?.removeEventListener("focusout", this.#leave);
		this.#keyboardList = list;
		list?.addEventListener("focusout", this.#leave);
		this.#sync();
	}

	#isPaused() {
		// Removing a focused list need not fire focusout. Never let its
		// ownership pass to the next list rendered for the same host.
		const list = this.#keyboardList;
		if (list && (!list.isConnected || !list.contains(document.activeElement))) {
			list.removeEventListener("focusout", this.#leave);
			this.#keyboardList = undefined;
		}
		// Removing a list need not fire mouseleave or pointerup.
		const pauses = this.#paused.get(this.#host);
		for (const [reason, owner] of pauses ?? []) {
			if (!owner.isConnected) pauses?.delete(reason);
		}
		return (
			pauses?.size ||
			this.#keyboardList?.dataset.failureHost === (this.#host ?? "")
		);
	}

	show({ type, message, options, settle }: Failure) {
		const id =
			typeof options.id === "string"
				? options.id
				: `start-refusal:${++sequence}`;
		this.#cards.get(id)?.end();
		// Wire zero means the default even on replacement. Only actionable
		// manual refusals explicitly request an indefinite lifetime.
		let remaining = options.duration || 4000;
		let since = 0;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let presentation = 0;
		const current = () => this.#cards.get(id) === record;
		const end = () => {
			if (!current()) return;
			clearTimeout(timer);
			this.#cards.delete(id);
			if (!this.#cards.size) this.inline.set(undefined);
		};
		const finish = () => {
			if (!current()) return;
			end();
			toast.dismiss(id);
			settle?.();
		};
		const clock = () => {
			if (timer !== undefined) {
				clearTimeout(timer);
				timer = undefined;
				remaining -= performance.now() - since;
			}
			if (!Number.isFinite(remaining) || this.#isPaused()) return;
			since = performance.now();
			// Start Sonner's exit animation at expiry, not at a later render.
			timer = setTimeout(() => flushSync(finish), Math.max(0, remaining));
		};
		const draw = () => {
			const version = ++presentation;
			const action = options.action;
			toast[type](message, {
				// Sonner merges same-ID options, including fields now absent.
				cancel: undefined,
				class: undefined,
				description: undefined,
				componentProps: undefined,
				...options,
				id,
				toasterId: this.#host,
				duration: Infinity,
				closeButton:
					!!this.#host && options.dismissible !== false && !options.description,
				onDismiss: () => {
					if (version === presentation) finish();
				},
				action:
					action && typeof action !== "function"
						? {
								...action,
								onClick: (event) => {
									if (!current() || version !== presentation) return;
									action.onClick(event);
									// Sonner deletes action clicks without calling onDismiss.
									finish();
								},
							}
						: action,
			});
		};
		const record = { end, move: draw, clock, finish };
		this.#cards.set(id, record);
		this.inline.set(this.#host);
		draw();
		clock();
		return id;
	}

	remove(id: string) {
		this.#cards.get(id)?.end();
		toast.dismiss(id);
	}

	interact(
		host: Host,
		reason: Interaction,
		list: HTMLOListElement,
		active: boolean,
	) {
		const reasons =
			this.#paused.get(host) ?? new Map<Interaction, HTMLOListElement>();
		if (active) {
			if (!list.isConnected || reasons.get(reason) === list) return;
			reasons.set(reason, list);
		} else {
			if (reasons.get(reason) !== list) return;
			reasons.delete(reason);
		}
		this.#paused.set(host, reasons);
		if (host === this.#host) this.#sync();
	}

	#sync() {
		for (const card of this.#cards.values()) card.clock();
	}

	place(host: Host) {
		if (this.#host === host) return;
		if (this.#host) this.#paused.delete(this.#host);
		this.#host = host;
		this.inline.set(this.#cards.size ? host : undefined);
		if (!this.#cards.size) return;
		// A programmatic clear can precede its async renderer callback.
		const active = new Set(toast.getActiveToasts().map((card) => card.id));
		for (const [id, card] of this.#cards) {
			if (active.has(id)) card.move();
			else card.finish();
		}
		this.#sync();
	}

	mount(id: string) {
		untrack(() => this.place(id));
		return () => {
			if (this.#host === id) untrack(() => this.place(undefined));
		};
	}

	clear() {
		for (const card of this.#cards.values()) card.finish();
		this.#paused.clear();
		this.keyboard();
	}
}

export const failureLayout = writable<FailureLayout | undefined>(undefined);

export function registerFailures() {
	const layout = new FailureLayout();
	failureLayout.set(layout);
	onDestroy(() => {
		if (get(failureLayout) === layout) failureLayout.set(undefined);
		layout.clear();
	});
	onMount(() => {
		const keydown = (event: KeyboardEvent) => {
			if (event.code === "Escape") return layout.keyboard();
			if (!event.altKey || event.code !== "KeyT") return;
			// Run after Sonner's document shortcut. Fall back to inline
			// only when the floating host has no list to focus.
			if (!document.querySelector('ol[data-failure-host=""]')) {
				document
					.querySelector<HTMLOListElement>("ol[data-failure-host]")
					?.focus();
			}
			const list = document.activeElement?.closest("ol[data-failure-host]");
			layout.keyboard(list instanceof HTMLOListElement ? list : undefined);
		};
		window.addEventListener("keydown", keydown);
		return () => window.removeEventListener("keydown", keydown);
	});
	return layout;
}

export function failureInteractions(host?: string) {
	const set = (event: Event, reason: Interaction, active: boolean) => {
		if (event.currentTarget instanceof HTMLOListElement)
			get(failureLayout)?.interact(host, reason, event.currentTarget, active);
	};
	return {
		"data-failure-host": host ?? "",
		onmouseenter: (event: MouseEvent) => set(event, "hover", true),
		onmouseleave: (event: MouseEvent) => set(event, "hover", false),
		onpointerdown: (event: PointerEvent) => set(event, "press", true),
		onpointerup: (event: PointerEvent) => set(event, "press", false),
		onpointercancel: (event: PointerEvent) => {
			// Cancel a drag, never send pointerup to a card (that commits
			// swipes). Only the list needs release for ordinary toasts.
			set(event, "press", false);
			if (event.target instanceof Element)
				event.target
					.closest("[data-sonner-toast]")
					?.dispatchEvent(new Event("dragend", { bubbles: true }));
			if (event.currentTarget instanceof HTMLOListElement)
				event.currentTarget.dispatchEvent(
					new Event("pointerup", { bubbles: true }),
				);
		},
	};
}

export function manualStartFailure(message: string, options?: Options) {
	const layout = get(failureLayout);
	return layout
		? layout.show({ type: "error", message, options: options ?? {} })
		: toast.error<typeof StartRefusalActions>(message, options);
}

export function closeStartFailure(id: string | number) {
	const layout = get(failureLayout);
	if (layout && typeof id === "string") layout.remove(id);
	else toast.dismiss(id);
}
