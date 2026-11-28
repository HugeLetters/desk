/** Entry Markdown → sanitized HTML: GFM, highlighted code, images/GIFs, video via image syntax, and Mermaid. */
import DOMPurify from "dompurify";
import hljs from "highlight.js/lib/common";
import { marked } from "marked";
import type { Mermaid } from "mermaid";

const video = /\.(mp4|webm|mov|m4v)$/i;
/**
 * DOMPurify's own list of URL schemes it keeps, and `file:`: agents link files by `file://` URL as often as by a
 * relative path, and dropped, the link pointed nowhere (at the folder's root).
 */
const allowedUri =
	/^(?:(?:(?:f|ht)tps?|file|mailto|tel|callto|sms|cid|xmpp|matrix):|[^a-z]|[a-z+.-]+(?:[^a-z+.\-:]|$))/i;

/** A `file://` URL's path, or an absolute path, as written: what to look for in the entry's directory. */
const absolutePath = (url: string) => {
	if (!url.startsWith("/") && !url.startsWith("file://")) return undefined;
	// Marked percent-encodes a link's address (a space in a folder's name, say).
	try {
		return decodeURIComponent(url.startsWith("/") ? url : new URL(url).pathname);
	} catch {
		return undefined;
	}
};

/**
 * Paths relative to the entry's directory load through `base` (`/files/<entry id>/`), and so do absolute ones
 * (`file://` URLs too) inside `directory`; `/attachments/…`, other absolute paths and URLs stay as they are.
 */
const asset = (url: string, base: string, directory?: string | null) => {
	const path = absolutePath(url);
	if (directory && path?.startsWith(`${directory}/`)) return `${base}${encodeURI(path.slice(directory.length + 1))}`;
	return /^([a-z]+:|#|\/)/i.test(url) ? url : `${base}${url.replace(/^\.\//, "")}`;
};

/** A draft's attachment, still in the browser: its object URL and MIME type. */
export type Local = (id: string) => { readonly url: string; readonly type: string } | undefined;

/**
 * `base` is where relative paths load from, and absolute ones inside `directory` (the entry's); `local` resolves a
 * draft's `attachment:<id>` references (otherwise left broken).
 */
export function render(text: string, base: string, local?: Local, directory?: string | null): string {
	const template = document.createElement("template");

	// `attachment:` isn't a scheme DOMPurify keeps, but a fragment is; the object URL goes in after sanitizing.
	template.innerHTML = DOMPurify.sanitize(
		marked.parse(text.replaceAll("](attachment:", "](#attachment:"), { async: false }),
		{ ALLOWED_URI_REGEXP: allowedUri },
	);
	const attached = (url: string) =>
		url.startsWith("#attachment:") ? local?.(url.slice("#attachment:".length)) : undefined;
	for (const img of template.content.querySelectorAll("img")) {
		const file = attached(img.getAttribute("src") ?? "");
		const src = file?.url ?? asset(img.getAttribute("src") ?? "", base, directory);
		if (!(file ? file.type.startsWith("video/") : video.test(src))) {
			img.src = src;
			continue;
		}
		const player = Object.assign(document.createElement("video"), {
			src,
			controls: true,
			loop: true,
			muted: true,
			title: img.alt,
		});
		img.replaceWith(player);
	}
	for (const link of template.content.querySelectorAll("a")) {
		const href = link.getAttribute("href") ?? "";
		link.href = attached(href)?.url ?? asset(href, base, directory);
		link.target = "_blank";
	}
	for (const code of template.content.querySelectorAll("pre > code")) {
		if (!code.classList.contains("language-mermaid")) {
			hljs.highlightElement(code as HTMLElement);
			continue;
		}
		const diagram = Object.assign(document.createElement("div"), {
			className: "mermaid",
			textContent: code.textContent,
		});

		// Matched by `pre > code`, so it has its `pre`.
		code.parentElement?.replaceWith(diagram);
	}
	return template.innerHTML;
}

/** Mermaid is large: its own chunk, loaded the first time a diagram appears. */
let mermaid: Promise<Mermaid> | undefined;

export async function renderDiagrams(container: HTMLElement): Promise<void> {
	const diagrams = [...container.querySelectorAll<HTMLElement>(".mermaid:not([data-processed])")];
	if (diagrams.length === 0) return;

	mermaid ??= import("mermaid").then(({ default: engine }) => {
		engine.initialize({ startOnLoad: false, securityLevel: "strict" });
		return engine;
	});
	await (await mermaid).run({ nodes: diagrams });
}
