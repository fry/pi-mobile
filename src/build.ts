// Which pi-mobile code a process runs. pi loads extensions once, so a long-running pi keeps the code it
// started with while `pi update` or a git checkout changes the files. The hub uses this to hand itself
// over to a pi that runs the code now on disk (link.ts, hub.ts).

import { createHash } from "node:crypto";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE_DIR = fileURLToPath(new URL("..", import.meta.url));
const PARTS = ["package.json", "src", "web"];

/** A fingerprint of the code on disk now: every file's path, size and modification time (no content reads). */
export function codeOnDisk(dir = PACKAGE_DIR): string {
	const h = createHash("sha256");
	const walk = (rel: string) => {
		let st;
		try {
			st = statSync(join(dir, rel));
		} catch {
			return;
		}
		if (st.isDirectory()) {
			for (const name of readdirSync(join(dir, rel)).sort()) walk(join(rel, name));
		} else h.update(`${rel}\0${st.size}\0${st.mtimeMs}\n`);
	};
	for (const p of PARTS) walk(p);
	return h.digest("base64url").slice(0, 16);
}

/** The code this process loaded (taken when this module loaded). */
export const LOADED_CODE = codeOnDisk();

/** True when the files changed since this process loaded them: a newer pi should host the hub. */
export function runsOldCode(): boolean {
	return codeOnDisk() !== LOADED_CODE;
}
