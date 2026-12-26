// Files a phone opens: which files, the limits, the sealed chunks end to end, and send_file.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import nacl from "tweetnacl";
import { open, seal, unb64u } from "../src/crypto.ts";
import { candidates, FILE_CHUNK, fileChunk, fileInfo, MAX_FILE, sendFileTool, sizeText } from "../src/files.ts";
import { Hub } from "../src/hub.ts";
import { HubLink } from "../src/link.ts";
import { leanItem, messageToItem } from "../src/protocol.ts";
import { DeviceStore, PushStore } from "../src/store.ts";
import { freePort, Phone, until } from "./phone.ts";

const fleetScript = "../web/fleet.js";
await import(fleetScript);
const { createFleet } = (globalThis as any).PiFleet;

const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-files-")));
const project = join(dir, "project");
mkdirSync(join(project, "src"), { recursive: true });
after(() => rmSync(dir, { recursive: true, force: true }));
writeFileSync(join(project, "src", "a.ts"), "export const ä = 1;\n");
writeFileSync(join(dir, "secret.txt"), "outside");

test("a path is taken as written, then without its line reference; ~ and file:// work", () => {
	assert.deepEqual(candidates("src/a.ts:12:3", "/w"), ["/w/src/a.ts:12:3", "/w/src/a.ts"]);
	assert.deepEqual(candidates("a.ts#L4-L9", "/w"), ["/w/a.ts#L4-L9", "/w/a.ts"]);
	assert.deepEqual(candidates("~/x.md", "/w"), [join(homedir(), "x.md")]);
	assert.deepEqual(candidates("file:///tmp/a%20b.txt", "/w"), ["/tmp/a b.txt"]);
	for (const bad of ["", "  ", "a\0b", "file://%zz"]) assert.deepEqual(candidates(bad, "/w"), []);
});

test("fileInfo: size, type, text, and whether the file is outside the project (links resolved)", async () => {
	const a = await fileInfo("src/a.ts:1", project);
	assert.deepEqual({ ...a, mtime: 0 }, { path: join(project, "src/a.ts"), shown: "src/a.ts", name: "a.ts", size: 21, mtime: 0, mime: "text/plain", text: true, outside: false, max: MAX_FILE, chunk: FILE_CHUNK });
	assert.equal((await fileInfo("../secret.txt", project)).outside, true);
	// A link inside the project to a file outside it is outside.
	symlinkSync(join(dir, "secret.txt"), join(project, "link.txt"));
	const l = await fileInfo("link.txt", project);
	assert.equal(l.outside, true);
	assert.equal(l.path, join(dir, "secret.txt"));
	// The real file wins over a line reference.
	writeFileSync(join(project, "log:12"), "x");
	assert.equal((await fileInfo("log:12", project)).name, "log:12");
	writeFileSync(join(project, "x.png"), Buffer.from([0x89, 0x50, 0, 1]));
	const png = await fileInfo("x.png", project);
	assert.deepEqual([png.mime, png.text], ["image/png", false]);
	// A character cut by the sample's end is still text.
	writeFileSync(join(project, "long.txt"), `${"a".repeat(8191)}ä`);
	assert.equal((await fileInfo("long.txt", project)).text, true);
});

test("fileInfo refuses what isn't a regular file, in sentences", async () => {
	await assert.rejects(fileInfo("src", project), /src is a folder/);
	await assert.rejects(fileInfo("nope.txt", project), /nope\.txt isn't on this computer/);
	await assert.rejects(fileInfo(undefined, project), /isn't a file path/);
	if (process.platform !== "win32") {
		execFileSync("mkfifo", [join(project, "pipe")]);
		await assert.rejects(fileInfo("pipe", project), /isn't a regular file/);
		await assert.rejects(fileInfo("/dev/zero", project), /isn't a regular file/);
		// Asked for directly, a pipe without a writer doesn't hang the session.
		await assert.rejects(fileChunk({ path: join(project, "pipe"), offset: 0, size: 0, mtime: 0 }), /isn't a regular file/);
	}
});

test("fileChunk refuses a file that changed, one over the limit, and bad requests", async () => {
	const path = join(project, "grow.txt");
	writeFileSync(path, "one");
	const i = await fileInfo("grow.txt", project);
	assert.equal((await fileChunk({ ...i, offset: 1 })).toString(), "ne");
	assert.equal((await fileChunk({ ...i, offset: 3 })).length, 0);
	appendFileSync(path, "two");
	await assert.rejects(fileChunk({ ...i, offset: 0 }), /changed while it was loading/);
	for (const offset of [-1, 1.5, Number.NaN]) await assert.rejects(fileChunk({ ...i, offset }), /invalid file request/);
	await assert.rejects(fileChunk({ ...i, path: "grow.txt", offset: 0 }), /invalid file request/);
	const big = join(project, "big.bin");
	writeFileSync(big, "");
	truncateSync(big, MAX_FILE + 1);
	const b = await fileInfo("big.bin", project);
	assert.ok(b.size > b.max);
	await assert.rejects(fileChunk({ ...b, offset: 0 }), /too large/);
});

/** A hub with one session, and the phone app's connection code paired with it. */
async function setup() {
	const port = await freePort();
	const state = mkdtempSync(join(dir, "hub-"));
	const hub = new Hub({ config: { port, enabled: false }, secret: "s".repeat(43), devices: new DeviceStore(state), push: new PushStore(state) });
	await hub.listen();
	const link = new HubLink({
		config: () => ({ port, enabled: false }),
		secret: "s".repeat(43),
		info: () => ({ agent: "A", pid: 1, sessionId: "s", name: "a", cwd: project, status: "idle" }),
		onRequest: (m, p) => (m === "fileInfo" ? fileInfo(p.path, project) : m === "fileChunk" ? fileChunk(p).then((b) => ({ data: b.toString("base64") })) : {}),
	});
	link.start();
	await until(() => link.linked);
	const phone = new Phone();
	await phone.pair(hub.createPairing().links[0].url);
	const origin = `http://127.0.0.1:${port}`;
	const memory = new Map<string, any>([["pi-mobile-machines", [{ id: "m1", machine: "x", name: "Mac", primary: true, d: phone.d, k: Buffer.from(phone.key).toString("base64url") }]]]);
	/** Lets a test change what arrives, as something between the phone and the computer could. */
	const net = { file: async (res: Response, _n: number): Promise<Response> => res, requests: 0 };
	const fleet = createFleet({
		seal,
		open: (k: Uint8Array, s: string) => open(k, s)!.value,
		openBytes: (k: Uint8Array, raw: Uint8Array) => {
			const plain = nacl.secretbox.open(raw.subarray(24), raw.subarray(0, 24), k);
			if (!plain) throw new Error("could not decrypt");
			return plain;
		},
		unb64u,
		fetch: async (url: string, init: any) => {
			const res = await fetch(url, init);
			return url.endsWith("/api/file") ? net.file(res, net.requests++) : res;
		},
		storage: { get: (k: string) => memory.get(k), set: (k: string, v: any) => memory.set(k, v) },
		origin,
	});
	fleet.adopt("m1", ["A"]);
	return { hub, link, phone, fleet, net, origin, close: () => (link.stop(), hub.close()) };
}

test("a file arrives whole through the hub, in sealed chunks without base64", async () => {
	const s = await setup();
	try {
		const bytes = randomBytes(FILE_CHUNK * 4 + 123);
		writeFileSync(join(project, "data.bin"), bytes);
		let wire = 0;
		s.net.file = async (res) => {
			const b = await res.arrayBuffer();
			wire += b.byteLength;
			assert.equal(Buffer.from(b).includes(bytes.subarray(0, 64)), false, "the content is sealed");
			return new Response(b, { status: res.status });
		};
		const info = await s.fleet.call("A", "fileInfo", { path: "data.bin" });
		const progress: number[] = [];
		const parts = await s.fleet.file("A", info, { onProgress: (n: number) => progress.push(n) });
		assert.ok(Buffer.concat(parts).equals(bytes));
		assert.equal(s.net.requests, 5);
		assert.equal(progress.at(-1), bytes.length);
		assert.ok(wire < bytes.length * 1.01, `${wire} bytes for ${bytes.length}`);
		writeFileSync(join(project, "empty"), "");
		assert.deepEqual(await s.fleet.file("A", await s.fleet.call("A", "fileInfo", { path: "empty" })), []);
	} finally {
		s.close();
	}
});

test("chunks swapped on the way, a changed file, a cancel and a stranger all fail", async () => {
	const s = await setup();
	try {
		writeFileSync(join(project, "two.bin"), randomBytes(FILE_CHUNK * 2));
		const info = await s.fleet.call("A", "fileInfo", { path: "two.bin" });
		// Both replies are genuine and sealed with the phone's key; only their order is wrong.
		const held: ((r: Response) => void)[] = [];
		const replies: Response[] = [];
		s.net.file = (res) =>
			new Promise((resolve) => {
				replies.push(res);
				held.push(resolve);
				if (held.length === 2) held[0]!(replies[1]!), held[1]!(replies[0]!);
			});
		await assert.rejects(s.fleet.file("A", info), /didn't arrive intact/);
		s.net.file = async (res) => res;

		await assert.rejects(s.fleet.file("A", { ...info, mtime: 1 }), /changed while it was loading/);

		const ctrl = new AbortController();
		const loading = s.fleet.file("A", info, { signal: ctrl.signal });
		ctrl.abort();
		await assert.rejects(loading, { name: "AbortError" });

		const p = { path: info.path, size: info.size, mtime: info.mtime, offset: 0 };
		const post = (body: string) => fetch(`${s.origin}/api/file`, { method: "POST", body });
		const body = JSON.stringify({ d: s.phone.d, b: seal(s.phone.key, { t: Date.now(), agent: "A", r: "x", p }) });
		assert.equal((await post(body)).status, 200);
		assert.equal((await post(body)).status, 401, "a captured request can't be replayed");
		assert.equal((await post(JSON.stringify({ d: s.phone.d, b: seal(new Uint8Array(32), { t: Date.now(), agent: "A", p }) }))).status, 401);
		assert.equal((await post("{}")).status, 401);
	} finally {
		s.close();
	}
});

test("send_file puts a card in the transcript and says plainly what happened", async () => {
	let phones = 0;
	const tool = sendFileTool(() => phones);
	const run = (path: string) => tool.execute("t1", { path }, undefined, undefined, { cwd: project });
	const r = await run("src/a.ts");
	assert.match(r.content[0].text, /No phone is connected/);
	phones = 1;
	assert.match((await run("src/a.ts")).content[0].text, /A phone is connected/);
	const message = { role: "toolResult", toolCallId: "t1", toolName: "send_file", content: r.content, details: r.details, isError: false, timestamp: 1 };
	const item: any = messageToItem(message, "e1");
	assert.deepEqual(item.file, { path: join(project, "src/a.ts"), name: "a.ts", size: 21, mime: "text/plain" });
	assert.deepEqual((leanItem(item) as any).file, item.file, "a lean snapshot keeps the card");
	assert.equal((messageToItem({ ...message, toolName: "other" }, "e1") as any).file, undefined);
	await assert.rejects(run("nope.pdf"), /isn't on this computer/);
	await assert.rejects(run("big.bin"), /up to 100 MB/);
	assert.deepEqual([999, 1000, 1500, 999_600, 48_000_000].map(sizeText), ["999 B", "1 KB", "1.5 KB", "1 MB", "48 MB"]);
});
