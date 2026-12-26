// pi mobile — a file on the computer, opened on the phone (designs/file-transfer.md). A tap on a path or a
// file card opens this sheet: it looks the file up, asks first when the file is outside the project or
// large, loads it in sealed chunks, previews it, and hands it to the phone (share sheet or download).
"use strict";

(() => {
	const C = window.PiFilesCore;
	const app = () => window.PiMobile;
	/** Larger files wait for a tap: the phone may be on mobile data. */
	const ASK_ABOVE = 10_000_000;
	/** Characters of text shown; the saved file is always complete. */
	const TEXT_SHOWN = 200_000;
	/** Pieces handed to the native app, in bytes (it takes them as base64). */
	const NATIVE_PIECE = 384 * 1024;

	/** iPhone and iPad (an iPad says it is a Mac, but has a touch screen). */
	const ios = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Mac/.test(navigator.platform) && navigator.maxTouchPoints > 1);

	function el(tag, cls, text) {
		const e = document.createElement(tag);
		if (cls) e.className = cls;
		if (text !== undefined) e.textContent = text;
		return e;
	}

	/** `path` as the transcript has it; `agent` is the session it belongs to. */
	function openFile(path, agent = app().S.current) {
		const A = app();
		const name = String(path).replace(/(?::\d+(?:[:-]\d+)*|#L\d+(?:-L?\d+)?)$/, "").split("/").filter(Boolean).at(-1) || "File";
		const ctrl = new AbortController();
		let url = null;
		let body;
		A.openSheet(
			(b) => {
				body = el("div", "file-sheet");
				b.appendChild(body);
			},
			{ title: name, subtitle: "", unprompted: true },
		);
		const title = document.getElementById("sheetTitle");
		const sub = el("div", "subtitle file-where");
		title.parentElement.append(sub);
		A.onSheetGone(() => {
			ctrl.abort();
			if (url) URL.revokeObjectURL(url);
		});
		const gone = () => ctrl.signal.aborted;

		/** Replaces what is under the title. A button that goes away hands the focus to the title. */
		const show = (...nodes) => {
			const had = body.contains(document.activeElement);
			body.replaceChildren(...nodes);
			if (had) title.focus({ preventScroll: true });
		};
		const button = (cls, text, onclick) => {
			const b = el("button", cls, text);
			b.type = "button";
			b.onclick = onclick;
			return b;
		};
		const waiting = (text) => {
			const n = el("p", "note loading");
			n.setAttribute("role", "status");
			const s = el("span", "spinner");
			s.setAttribute("aria-hidden", "true");
			n.append(s, el("span", "", text));
			return n;
		};
		const failed = (e, retry) => {
			if (gone()) return;
			const n = el("p", "file-error");
			n.setAttribute("role", "alert");
			n.append(A.icon("alert", "md"), el("span", "", sentence(e)));
			show(n, button("btn", "Try again", retry));
		};

		async function look() {
			const where = A.machineLabel(agent);
			show(waiting(where ? `Looking for it on ${where}…` : "Looking for it…"));
			let info;
			try {
				info = await A.call("fileInfo", { path }, agent);
			} catch (e) {
				return failed(e, look);
			}
			if (gone()) return;
			title.textContent = info.name;
			sub.textContent = `${C.typeText(info.name)} · ${C.sizeText(info.size)} · ${info.shown}`;
			if (info.size > info.max) return show(el("p", "note", `This file is too large for the phone: files up to ${C.sizeText(info.max)} open here.`));
			const large = info.size > ASK_ABOVE;
			if (!info.outside && !large) return load(info);
			const why = info.outside ? "This file is outside the session's project folder." : "";
			const note = el("p", "note", [why, large ? `Loading it uses ${C.sizeText(info.size)} of data.` : ""].filter(Boolean).join(" "));
			show(note, button("btn primary", large ? `Load ${C.sizeText(info.size)}` : "Open file", () => load(info)));
		}

		async function load(info) {
			const text = (n) => (info.size > 1_000_000 ? `Loading… ${C.sizeText(n)} of ${C.sizeText(info.size)}` : "Loading…");
			const note = waiting(text(0));
			const bar = el("progress", "file-bar");
			bar.max = Math.max(1, info.size);
			bar.value = 0;
			bar.setAttribute("aria-label", "Loading");
			show(note, bar);
			try {
				const parts = await A.fileBytes(agent, info, {
					signal: ctrl.signal,
					onProgress: (n) => {
						bar.value = n;
						// Not announced for every chunk: the progress bar has the value.
						note.removeAttribute("role");
						note.lastChild.textContent = text(n);
					},
				});
				if (gone()) return;
				ready(info, new Blob(parts, { type: info.mime }));
			} catch (e) {
				// The file may have changed: start from what it is now.
				failed(e, look);
			}
		}

		async function ready(info, blob) {
			url = URL.createObjectURL(blob);
			const file = new File([blob], info.name, { type: info.mime, lastModified: info.mtime });
			const preview = await previewNode(info, blob, url);
			if (gone()) return;
			show(preview, el("div", "file-actions"));
			body.lastChild.append(...saveButtons(file, url, button));
		}

		look();
	}

	async function previewNode(info, blob, url) {
		const kind = C.previewOf(info);
		if (kind === "image") {
			const box = el("div", "file-image");
			const img = el("img");
			img.alt = info.name;
			img.src = url;
			try {
				await img.decode();
				box.appendChild(img);
				return box;
			} catch {
				return noPreview();
			}
		}
		if (kind === "none") return noPreview();
		if (!blob.size) return el("p", "note", "This file is empty.");
		const text = await blob.text();
		const cut = text.length > TEXT_SHOWN;
		const shown = cut ? text.slice(0, TEXT_SHOWN) : text;
		let node;
		if (kind === "markdown") {
			node = app().mdNode(shown);
			node.classList.add("file-md");
		} else node = el("pre", "out", shown);
		node.classList.add("file-text");
		node.tabIndex = 0;
		node.setAttribute("role", "region");
		node.setAttribute("aria-label", `Contents of ${info.name}`);
		if (!cut) return node;
		const box = el("div");
		box.append(node, el("p", "note", "Only the start is shown here. The saved file is complete."));
		return box;
	}
	const noPreview = () => el("p", "note", "There is no preview for this kind of file. Save it, or open it in another app.");

	/**
	 * How this phone keeps a file. iPhone and iPad: the share sheet (Save to Files, other apps), because a
	 * download in a Home Screen app opens a preview without a way back. Native apps: their own share sheet.
	 * Everywhere else: a download. The file is loaded by now, so the tap itself may open the share sheet.
	 */
	function saveButtons(file, url, button) {
		const A = app();
		const once = (b, run) => {
			const label = b.textContent;
			let busy = false;
			b.onclick = async () => {
				if (busy) return;
				busy = true;
				b.textContent = "Opening…";
				try {
					await run();
				} catch (e) {
					if (e?.name !== "AbortError") A.toast(`Couldn't save the file: ${e?.message || e}`, "error");
				}
				b.textContent = label;
				busy = false;
			};
			return b;
		};
		if (window.PiNative) {
			// Android's share sheet has no "save": the app offers both. The iPhone's has Save to Files.
			if (window.PiNative.fileSave)
				return [
					once(button("btn primary", "Save"), async () => {
						const r = await toNative(file, "file.save");
						if (r?.saved) A.toast(`Saved ${file.name}`);
					}),
					once(button("btn", "Share"), () => toNative(file, "file.share")),
				];
			if (window.PiNative.files) return [once(button("btn primary", "Save or share"), () => toNative(file, "file.share"))];
			return [el("p", "note", "Update the pi app to save files on this phone.")];
		}
		if (ios() && navigator.canShare?.({ files: [file] })) return [once(button("btn primary", "Save or share"), () => navigator.share({ files: [file] }))];
		const a = el("a", "btn primary", "Download");
		a.href = url;
		a.download = file.name;
		return [a];
	}

	/** The file goes to the native app piece by piece, then `last` shares or saves it (native/ios/BRIDGE.md `file.*`). */
	async function toNative(file, last) {
		const { callNative } = app();
		const { id } = await callNative({ type: "file.start", name: file.name, mime: file.type, size: file.size });
		try {
			for (let at = 0; at < file.size; at += NATIVE_PIECE) {
				const data = await base64(file.slice(at, at + NATIVE_PIECE));
				await callNative({ type: "file.data", id, data });
			}
			return await callNative({ type: last, id });
		} catch (e) {
			callNative({ type: "file.cancel", id }).catch(() => {});
			throw e;
		}
	}
	function base64(blob) {
		return new Promise((resolve, reject) => {
			const r = new FileReader();
			r.onload = () => resolve(String(r.result).split(",")[1] || "");
			r.onerror = () => reject(r.error);
			r.readAsDataURL(blob);
		});
	}

	function sentence(e) {
		const m = String(e?.message || e);
		// A pi that started before this version answers so, also when its hub is new.
		if (/unknown request file/i.test(m)) return "This session runs an older pi-mobile. Restart pi there (or /reload), then try again.";
		if (/failed to fetch|load failed|networkerror/i.test(m)) return "The connection to your computer was lost.";
		// A sentence starts with a capital, a file name stays as it is.
		return /^\S*\./.test(m) ? m : m.charAt(0).toUpperCase() + m.slice(1);
	}

	window.PiFiles = { openFile };
})();
