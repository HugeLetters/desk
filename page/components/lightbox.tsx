/** @jsxImportSource solid-js */
import { createEffect, createSignal, Show } from "solid-js";

/** One image or video in a rendered Markdown, as the lightbox shows it. */
type Media = { readonly kind: "image" | "video"; readonly src: string; readonly alt: string };

/** What's open: the media of the Markdown it was opened from, and which one is shown. */
const [open, setOpen] = createSignal<{ readonly items: ReadonlyArray<Media>; readonly index: number }>();

const asMedia = (element: HTMLImageElement | HTMLVideoElement): Media =>
	element instanceof HTMLVideoElement
		? { kind: "video", src: element.currentSrc || element.src, alt: element.title }
		: { kind: "image", src: element.currentSrc || element.src, alt: element.alt };

/** Below this many pixels from its bottom edge, a click on a video is on its own controls: left to the player. */
const controls = 48;

/**
 * Opens the lightbox if `event` is a click on an image or video in `container` (a rendered Markdown), with the
 * container's other media to go through. An image inside a link stays a link.
 */
export function openFrom(container: HTMLElement, event: MouseEvent): void {
	const target = event.target;
	if (!(target instanceof HTMLImageElement || target instanceof HTMLVideoElement)) return;
	if (target.closest("a")) return;
	if (target instanceof HTMLVideoElement && event.clientY > target.getBoundingClientRect().bottom - controls) return;

	const all = [...container.querySelectorAll<HTMLImageElement | HTMLVideoElement>("img, video")].filter(
		(element) => !element.closest("a"),
	);
	event.preventDefault();
	setOpen({ items: all.map(asMedia), index: Math.max(0, all.indexOf(target)) });
}

/** Mounted once, by the shell: the media opened with {@link openFrom}, over the page darkened around it. */
export function Lightbox() {
	let dialog: HTMLDialogElement | undefined;
	const [closing, setClosing] = createSignal(false);
	const shown = () => {
		const state = open();
		return state ? state.items[state.index] : undefined;
	};
	const step = (by: number) =>
		setOpen((state) => state && { ...state, index: (state.index + by + state.items.length) % state.items.length });

	// Fades out first; closed for real once that's done.
	const close = () => {
		if (!dialog?.open || closing()) return;
		setClosing(true);
		void Promise.all(dialog.getAnimations({ subtree: true }).map((animation) => animation.finished)).then(
			finish,
			finish,
		);
	};
	const finish = () => {
		dialog?.close();
		setClosing(false);
		setOpen(undefined);
	};
	createEffect(() => {
		if (!open() || !dialog || dialog.open) return;
		dialog.showModal();
		// The dialog itself, not its first button (a focus ring on ‹ from opening it).
		dialog.focus();
	});

	// Keys stop here, so the page's own (Escape going up a route, ⌘↵ sending) don't act behind the lightbox.
	const onKey = (event: KeyboardEvent) => {
		event.stopPropagation();
		if (event.key === "Escape") {
			event.preventDefault();
			close();
		} else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
			event.preventDefault();
			step(event.key === "ArrowLeft" ? -1 : 1);
		}
	};
	return (
		<dialog
			ref={dialog}
			class={`lightbox${closing() ? " closing" : ""}`}
			aria-label="Media preview"
			tabIndex={-1}
			onKeyDown={onKey}
			onCancel={(event) => event.preventDefault()}
			// Outside the media: on the darkened page around it.
			onClick={(event) => event.target === event.currentTarget && close()}
		>
			<Show when={shown()} keyed>
				{(media) =>
					media.kind === "video" ? (
						// biome-ignore lint/a11y/useMediaCaption: agents' screen recordings, no captions to give.
						<video src={media.src} title={media.alt} controls autoplay loop />
					) : (
						<img src={media.src} alt={media.alt} />
					)
				}
			</Show>
			<Show when={(open()?.items.length ?? 0) > 1}>
				<button type="button" class="nav prev" title="Previous (←)" onClick={() => step(-1)}>
					‹
				</button>
				<button type="button" class="nav next" title="Next (→)" onClick={() => step(1)}>
					›
				</button>
				<div class="count">
					{(open()?.index ?? 0) + 1} / {open()?.items.length}
				</div>
			</Show>
		</dialog>
	);
}
