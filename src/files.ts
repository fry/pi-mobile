// Files on this computer that a phone opens (designs/file-transfer.md): a path from the transcript, or a
// file pi sent with `send_file`. The phone asks for `fileInfo` first, then for the bytes in chunks.

import { constants } from "node:fs";
import { type FileHandle, open, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

/** The largest file a phone opens: it holds the whole file in memory before it saves it. */
export const MAX_FILE = 100_000_000;
/** One chunk: small enough that sealing it doesn't hold up the pi that hosts the hub. */
export const FILE_CHUNK = 512 * 1024;
/** Bytes looked at to tell text from binary. */
const SNIFF = 8192;

export interface FileInfo {
	/** The real path (symbolic links resolved); `fileChunk` reads this one. */
	path: string;
	/** How the phone shows it: relative to the project, else from the home folder (`~/…`) or the root. */
	shown: string;
	name: string;
	size: number;
	/** With `size`, tells whether the file changed while the phone was loading it. */
	mtime: number;
	mime: string;
	/** The start of the file reads as UTF-8 text. */
	text: boolean;
	/** Not in the session's project folder: the phone asks before it loads the file. */
	outside: boolean;
	/** The size limit (`MAX_FILE`), so the phone can say it. */
	max: number;
	chunk: number;
}

/** A file pi sent with `send_file`, as its transcript item carries it. */
export interface FileCard {
	path: string;
	name: string;
	size: number;
	mime: string;
}

const MIME: Record<string, string> = {
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp",
	avif: "image/avif",
	heic: "image/heic",
	bmp: "image/bmp",
	svg: "image/svg+xml",
	pdf: "application/pdf",
	zip: "application/zip",
	gz: "application/gzip",
	json: "application/json",
	csv: "text/csv",
	html: "text/html",
	htm: "text/html",
	md: "text/markdown",
	markdown: "text/markdown",
	txt: "text/plain",
	log: "text/plain",
	mp3: "audio/mpeg",
	m4a: "audio/mp4",
	wav: "audio/wav",
	mp4: "video/mp4",
	mov: "video/quicktime",
	webm: "video/webm",
	doc: "application/msword",
	docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	xls: "application/vnd.ms-excel",
	xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
	ppt: "application/vnd.ms-powerpoint",
	pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
	epub: "application/epub+zip",
	apk: "application/vnd.android.package-archive",
};

export function mimeOf(name: string, text: boolean): string {
	return MIME[extname(name).slice(1).toLowerCase()] ?? (text ? "text/plain" : "application/octet-stream");
}

/** The paths `raw` may mean, best first: as written, then without a line reference (`a.ts:12:3`, `a.ts#L12`). */
export function candidates(raw: string, cwd: string): string[] {
	let p = raw.trim();
	if (!p || p.length > 4096 || p.includes("\0")) return [];
	if (/^file:\/\//i.test(p)) {
		try {
			p = fileURLToPath(p);
		} catch {
			return [];
		}
	}
	if (p === "~" || p.startsWith("~/")) p = homedir() + p.slice(1);
	const bare = p.replace(/(?::\d+(?:[:-]\d+)*|#L\d+(?:-L?\d+)?)$/, "");
	return [...new Set([p, bare])].filter(Boolean).map((x) => resolve(cwd, x));
}

function inside(file: string, dir: string): boolean {
	const r = relative(dir, file);
	return !!r && r !== ".." && !r.startsWith(`..${sep}`) && !isAbsolute(r);
}

/** Opens for reading without waiting on a named pipe that has no writer. */
const openFile = (path: string): Promise<FileHandle> => open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));

function isText(head: Buffer, whole: boolean): boolean {
	if (head.includes(0)) return false;
	try {
		// A cut inside a character at the end of the sample isn't an error (`stream`).
		new TextDecoder("utf-8", { fatal: true }).decode(head, { stream: !whole });
		return true;
	} catch {
		return false;
	}
}

/** Errors as sentences a phone shows. */
function readable(e: any, name: string): Error {
	if (e?.code === "ENOENT" || e?.code === "ENOTDIR") return new Error(`${name} isn't on this computer. It may have been moved or deleted.`);
	if (e?.code === "EACCES" || e?.code === "EPERM") return new Error(`pi isn't allowed to read ${name}.`);
	return e instanceof Error ? e : new Error(String(e));
}

/** What the phone shows before it loads a file. Only regular files: no folders, pipes or devices. */
export async function fileInfo(raw: unknown, cwd: string): Promise<FileInfo> {
	const list = candidates(typeof raw === "string" ? raw : "", cwd);
	if (!list.length) throw new Error("That isn't a file path.");
	let failed: unknown;
	for (const candidate of list) {
		const name = basename(candidate);
		try {
			const path = await realpath(candidate);
			const st = await stat(path);
			if (st.isDirectory()) throw new Error(`${name} is a folder. Only files can be opened on the phone.`);
			if (!st.isFile()) throw new Error(`${name} isn't a regular file.`);
			const f = await openFile(path);
			let text: boolean;
			try {
				const head = Buffer.alloc(Math.min(SNIFF, st.size));
				const { bytesRead } = await f.read(head, 0, head.length, 0);
				text = isText(head.subarray(0, bytesRead), bytesRead >= st.size);
			} finally {
				await f.close();
			}
			const root = await realpath(cwd).catch(() => cwd);
			const home = homedir();
			const outside = !inside(path, root);
			const shown = !outside ? relative(root, path) : inside(path, home) ? `~/${relative(home, path)}` : path;
			return { path, shown, name, size: st.size, mtime: st.mtimeMs, mime: mimeOf(name, text), text, outside, max: MAX_FILE, chunk: FILE_CHUNK };
		} catch (e) {
			failed ??= readable(e, name);
		}
	}
	throw failed;
}

/** `offset`'s chunk of a file `fileInfo` described; fails when the file isn't the same any more. */
export async function fileChunk(p: { path?: unknown; offset?: unknown; size?: unknown; mtime?: unknown }): Promise<Buffer> {
	const path = typeof p.path === "string" && isAbsolute(p.path) ? p.path : undefined;
	const offset = Number(p.offset);
	if (!path || !Number.isSafeInteger(offset) || offset < 0) throw new Error("invalid file request");
	const name = basename(path);
	let f: FileHandle;
	try {
		f = await openFile(path);
	} catch (e) {
		throw readable(e, name);
	}
	try {
		const st = await f.stat();
		if (!st.isFile()) throw new Error(`${name} isn't a regular file.`);
		if (st.size > MAX_FILE) throw new Error(`${name} is too large for the phone.`);
		const changed = () => new Error(`${name} changed while it was loading. Load it again.`);
		if (st.size !== p.size || st.mtimeMs !== p.mtime) throw changed();
		const out = Buffer.alloc(Math.max(0, Math.min(FILE_CHUNK, st.size - offset)));
		let at = 0;
		while (at < out.length) {
			const { bytesRead } = await f.read(out, at, out.length - at, offset + at);
			if (!bytesRead) throw changed();
			at += bytesRead;
		}
		return out;
	} finally {
		await f.close();
	}
}

export function sizeText(bytes: number): string {
	if (bytes < 1000) return `${bytes} B`;
	const units = ["KB", "MB", "GB", "TB"];
	let v = bytes / 1000;
	let i = 0;
	while (v >= 999.5 && i < units.length - 1) {
		v /= 1000;
		i++;
	}
	return `${v < 10 ? v.toFixed(1).replace(/\.0$/, "") : Math.round(v)} ${units[i]}`;
}

/** The part of a `send_file` result a phone needs to show the file; undefined for anything else. */
export function fileCard(details: any): FileCard | undefined {
	const f = details?.file;
	if (typeof f?.path !== "string" || typeof f.name !== "string" || typeof f.size !== "number") return undefined;
	return { path: f.path, name: f.name, size: f.size, mime: String(f.mime ?? "application/octet-stream") };
}

export const SEND_FILE = "send_file";

/**
 * The tool pi calls to hand over a file ("send me the PDF"). It sends no bytes: it puts a file card into the
 * transcript, and a phone loads the file when the user taps the card. `phones`: how many look on right now.
 */
export function sendFileTool(phones: () => number) {
	return {
		name: SEND_FILE,
		label: "Send file",
		description:
			"Show a file from this computer as a card in the user's phone app (pi-mobile), where they can preview, save or share it. " +
			"Use it when the user asks for a file, or when a file is the result they need (a PDF, image, archive or export). One file per call, 100 MB at most.",
		promptSnippet: "Send a file from this computer to the user's phone",
		parameters: {
			type: "object",
			properties: { path: { type: "string", description: "Path to the file, absolute or relative to the working directory" } },
			required: ["path"],
		} as any,
		async execute(_id: string, params: any, _signal: AbortSignal | undefined, _update: unknown, ctx: { cwd: string }) {
			const f = await fileInfo(params?.path, ctx.cwd);
			if (f.size > MAX_FILE) throw new Error(`${f.name} is ${sizeText(f.size)}; the phone can open files up to ${sizeText(MAX_FILE)}.`);
			// Say only what happened: the user still has to open it, and the file has to stay where it is.
			const seen = phones() ? "A phone is connected now." : "No phone is connected right now; the card stays in the transcript.";
			return {
				content: [{ type: "text" as const, text: `Card for ${f.name} (${sizeText(f.size)}) added to the phone's transcript. ${seen} The file loads from ${f.path} when the user taps the card, so leave it there.` }],
				details: { file: { path: f.path, name: f.name, size: f.size, mime: f.mime } satisfies FileCard },
			};
		},
	};
}
