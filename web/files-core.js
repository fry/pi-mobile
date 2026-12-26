// Which words in a transcript name a file, and how the phone shows and saves one (designs/file-transfer.md).
// No DOM here: the page and `node --test` load it.
"use strict";

(() => {
	/** Files with these names have no extension but are files all the same. */
	const BARE = /^(?:Makefile|Dockerfile|Containerfile|Justfile|Procfile|Gemfile|Rakefile|LICENSE|LICENCE|NOTICE|README|CHANGELOG|AUTHORS|CODEOWNERS|\.[a-z][\w-]*(?:rc|ignore|config|attributes|env)|\.env)$/;
	/** Extensions that make a word without any slash a file (`calc.py`), not a property (`user.name`). */
	const KNOWN = new Set(
		(
			"txt md markdown mdx rst adoc log csv tsv json jsonl json5 yaml yml toml ini cfg conf env lock xml html htm css scss less svg png jpg jpeg gif webp avif heic bmp ico tif tiff pdf " +
			"doc docx xls xlsx ppt pptx odt ods odp epub zip gz tgz bz2 xz zst tar 7z rar apk ipa dmg deb rpm jar war wasm bin iso mp3 m4a wav ogg flac aac mp4 mov webm mkv avi srt vtt " +
			"js mjs cjs ts mts cts jsx tsx vue svelte astro py ipynb rb rs go java kt kts swift c h cc cpp cxx hpp hh m mm cs fs php pl lua r jl dart ex exs erl hs ml scala clj zig nim sh bash zsh fish ps1 bat cmd " +
			"sql db sqlite graphql proto tf tofu hcl nix gradle cmake mk patch diff tex bib ttf otf woff woff2 psd ai sketch fig blend stl step obj gltf glb kicad_pcb kicad_sch gbr plist"
		).split(" "),
	);
	/** A line reference after a path: `:12`, `:12:3`, `:12-20`, `#L12`. */
	const LINE = /(?::\d+(?:[:-]\d+)*|#L\d+(?:-L?\d+)?)$/;

	/** Whether `text` (inline code, a word) is the path of a file. */
	function isPath(text) {
		const s = String(text || "");
		if (s.length < 2 || s.length > 500 || s !== s.trim()) return false;
		if (/^file:\/\/\S+$/i.test(s)) return true;
		if (/[*?<>|{}$"'`();=,\\\n\t!&]/.test(s) || /:\/\//.test(s)) return false;
		const rooted = /^(?:~|\.{1,2})?\//.test(s);
		// A command ("cat notes.md") has spaces too: only a path that starts like one may hold them.
		if (/\s/.test(s) && !rooted) return false;
		const p = s.replace(LINE, "");
		if (p.endsWith("/") || p.includes("//") || /^@/.test(p)) return false;
		const name = p.slice(p.lastIndexOf("/") + 1);
		if (BARE.test(name)) return p.includes("/") || !/^(?:README|LICENSE|LICENCE|NOTICE|AUTHORS|CHANGELOG)$/.test(name);
		const ext = /^.*[^.\s].*\.([A-Za-z0-9_]{1,12})$/.exec(name)?.[1] ?? /^[^.\s]\.([A-Za-z0-9_]{1,12})$/.exec(name)?.[1];
		if (!ext || !/[A-Za-z]/.test(ext)) return false;
		return p.includes("/") || KNOWN.has(ext.toLowerCase());
	}

	/** The file a Markdown link points to, or null for a web address, an anchor or a mail link. */
	function linkPath(href) {
		let s = String(href || "").trim().replace(/^<(.*)>$/, "$1");
		if (!s || s.startsWith("#") || (/^[a-z][a-z0-9+.-]*:/i.test(s) && !/^file:/i.test(s))) return null;
		if (/^file:/i.test(s)) return isPath(s) ? s : null;
		try {
			s = decodeURIComponent(s);
		} catch {}
		if (/[\n\t<>"]/.test(s) || s.endsWith("/")) return null;
		// `list[i](x)` in prose looks like a link too: the target has to look like a file.
		return isPath(s) || /^(?:~|\.{1,2})?\//.test(s) || /[^\s/]\.[A-Za-z]\w{0,11}$/.test(s.replace(LINE, "")) ? s : null;
	}

	/** Paths written out in prose that start like one (`/tmp/report.pdf`, `~/x.md`, `./out.png`). */
	const PROSE = /(^|[\s(])((?:file:\/\/\/|~\/|\.{1,2}\/|\/)[^\s<>()\u0000]+)/g;
	/** Calls `link(path)` for each path in a piece of prose and puts its result in the path's place. */
	function linkProse(text, link) {
		return text.replace(PROSE, (all, before, word) => {
			const path = word.replace(/[.,;:!?]+$/, "");
			return isPath(path) ? `${before}${link(path)}${word.slice(path.length)}` : all;
		});
	}

	/** The files a step worked on, from its title ("a.ts, b.ts" for an edit of several). */
	function toolPaths(name, title) {
		const t = String(title || "");
		// The computer cuts titles at 200 characters: the last path may be half a path.
		if (!t || t.length >= 200 || !/^(?:read|write|edit|multi_?edit|apply_patch|patch)$/.test(name || "")) return [];
		if (/^(?:read|write)$/.test(name)) return [t];
		return t.split(", ").slice(0, 5);
	}

	const IMAGES = /^image\/(?:png|jpeg|gif|webp|avif|bmp|svg\+xml|heic)$/;
	/**
	 * How the phone previews a file: `image`, `markdown`, `text`, or `none`. HTML is text on purpose: a page
	 * from disk must never run inside this app, whose storage holds the phone's keys.
	 */
	function previewOf(info) {
		if (IMAGES.test(info.mime)) return "image";
		if (!info.text) return "none";
		return /\.(?:md|markdown|mdx)$/i.test(info.name) ? "markdown" : "text";
	}

	/** "1.2 MB", in the decimal units phones use. */
	function sizeText(bytes) {
		if (!(bytes >= 1000)) return `${Math.max(0, Math.round(bytes) || 0)} B`;
		const units = ["KB", "MB", "GB", "TB"];
		let v = bytes / 1000;
		let i = 0;
		while (v >= 999.5 && i < units.length - 1) {
			v /= 1000;
			i++;
		}
		return `${v < 10 ? v.toFixed(1).replace(/\.0$/, "") : Math.round(v)} ${units[i]}`;
	}

	/** "PDF", "TS", or "File" when the name says nothing. */
	function typeText(name) {
		return /[^.]\.([A-Za-z0-9]{1,5})$/.exec(name || "")?.[1].toUpperCase() ?? "File";
	}

	globalThis.PiFilesCore = { isPath, linkPath, linkProse, toolPaths, previewOf, sizeText, typeText };
})();
