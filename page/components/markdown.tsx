/** @jsxImportSource solid-js */
import { createEffect, onCleanup } from "solid-js";
import { type Local, render, renderDiagrams } from "../markdown";
import { openFrom } from "./lightbox";

/** Longest a new render waits for its media before it's shown anyway: a slow or broken image mustn't freeze it. */
const patience = 1500;

/** Done once `container`'s images are decoded and its videos have a frame (or failed to). */
const media = (container: HTMLElement) =>
	Promise.all([
		...[...container.querySelectorAll("img")].map((img) => img.decode().catch(() => {})),
		...[...container.querySelectorAll("video")].map((video) =>
			video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA
				? undefined
				: new Promise<void>((resolve) => {
						video.addEventListener("loadeddata", () => resolve(), { once: true });
						video.addEventListener("error", () => resolve(), { once: true });
					}),
		),
	]);

/**
 * An entry's Markdown, its relative paths (and absolute ones inside `directory`) loading from the entry's directory;
 * `local`: a draft's attachments.
 *
 * A change renders out of sight first, and replaces what's shown only once its images, videos and diagrams are
 * ready: replaced at once, every keystroke in a draft reloaded its attachments, and the preview flickered.
 */
export function Markdown(props: { text: string; entry: string; directory?: string | null; local?: Local }) {
	let container: HTMLDivElement | undefined;
	let shown: string | undefined;
	createEffect(() => {
		// Solid sets the ref before effects run.
		if (!container) return;

		const html = render(props.text, `/files/${props.entry}/`, props.local, props.directory);
		if (html === shown) return;

		// Nothing to keep on screen yet: shown straight away.
		if (shown === undefined) {
			shown = html;
			container.innerHTML = html;
			void renderDiagrams(container);
			return;
		}
		const visible = container;
		const next = Object.assign(document.createElement("div"), { className: "md staging", innerHTML: html });
		visible.after(next);
		let current = true;
		onCleanup(() => {
			current = false;
			next.remove();
		});
		void Promise.race([
			Promise.all([media(next), renderDiagrams(next).catch(() => {})]),
			new Promise((resolve) => setTimeout(resolve, patience)),
		]).then(() => {
			if (!current) return;

			// Moved, not copied: the decoded images and loaded videos come along.
			visible.replaceChildren(...next.childNodes);
			next.remove();
			shown = html;
		});
	});
	return (
		<div class="md-frame">
			<div
				class="md"
				ref={(element) => {
					container = element;
					// A click on an image or video opens it larger, with this text's other media to go through.
					element.addEventListener("click", (event) => openFrom(element, event));
				}}
			/>
		</div>
	);
}
