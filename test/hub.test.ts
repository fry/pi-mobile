import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { MAX_RECORDING } from "pi-speech/phone-drafts";
import { Hub, MAX_BODY } from "../src/hub.ts";
import { HubLink, closeProcessHub, processHub } from "../src/link.ts";
import { isGzip, open, seal, unb64u } from "../src/crypto.ts";
import { type AgentInfo, PROTOCOL } from "../src/protocol.ts";
import { DeviceStore, PushStore } from "../src/store.ts";
import { freePort, Phone, until } from "./phone.ts";

const dirs: string[] = [];
after(() => {
	closeProcessHub();
	for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
function tmp(): string {
	const d = mkdtempSync(join(tmpdir(), "remote-hub-"));
	dirs.push(d);
	return d;
}
const SECRET = "s".repeat(43);
const info = (agent: string): AgentInfo => ({ agent, pid: 1, sessionId: "sess", name: `session ${agent}`, cwd: "/tmp", status: "idle" });

async function setup() {
	const port = await freePort();
	const hub = new Hub({ config: { port, enabled: false }, secret: SECRET, devices: new DeviceStore(tmp()) });
	await hub.listen();
	const calls: any[] = [];
	const link = new HubLink({
		config: () => ({ port, enabled: false }),
		secret: SECRET,
		info: () => info("A"),
		onRequest: (m, p) => {
			calls.push({ m, p });
			if (m === "fail") throw new Error("boom");
			return { echoed: m };
		},
	});
	link.start();
	await until(() => link.linked);
	return { hub, link, calls, port };
}

test("pairing, encrypted rpc, routing to the linked pi, and streaming with replay", async () => {
	const { hub, link, calls } = await setup();
	try {
		const index = await fetch(`http://127.0.0.1:${hub.port}/`);
		assert.equal(index.status, 200);
		assert.match(await index.text(), /pi mobile/);
		assert.equal((await fetch(`http://127.0.0.1:${hub.port}/nacl.js`)).status, 200);
		assert.equal((await fetch(`http://127.0.0.1:${hub.port}/../package.json`)).status, 404);

		const pairing = hub.createPairing();
		const phone = new Phone();
		assert.equal((await phone.pair(pairing.links[0].url)).status, 200);
		assert.equal(phone.role, "control");
		assert.equal((await new Phone().pair(pairing.links[0].url)).status, 410, "pairing codes are single use");

		const h = await phone.rpc("hub");
		assert.deepEqual(h.agents.map((a: AgentInfo) => a.agent), ["A"]);
		assert.equal(h.protocol, PROTOCOL);
		assert.deepEqual(h.features, ["voice", "voiceSession", "speak", "voices", "learn", "machines", "gzip", "focusCall", "leanSnapshot", "pins", "files"]);
		assert.deepEqual(h.pins, { folders: [], sessions: [] });
		assert.deepEqual(await phone.rpc("agent", { agent: "A", m: "snapshot", p: { limit: 5 } }), { echoed: "snapshot" });
		assert.deepEqual(calls.at(-1).p, { limit: 5, _device: { id: phone.d, name: "test phone" } });
		await assert.rejects(phone.rpc("agent", { agent: "A", m: "fail" }), /boom/);
		await assert.rejects(phone.rpc("agent", { agent: "nope", m: "x" }), /no longer connected/);

		// A captured request cannot be replayed.
		const body = phone.body("hub");
		assert.equal((await phone.raw(body)).status, 200);
		assert.equal((await phone.raw(body)).status, 401);

		const hello = await phone.stream(undefined, "A");
		assert.equal(hello.resync, true);
		link.send({ t: "ev", ev: { type: "notice", level: "info", text: "one", n: 1 } });
		const ev = await phone.waitFor((e) => e.type === "notice");
		assert.equal(ev.agent, "A");
		assert.equal(ev.n, 1);
		phone.close();

		link.send({ t: "ev", ev: { type: "notice", level: "info", text: "two", n: 2 } });
		await new Promise((r) => setTimeout(r, 50));
		const replay = new Phone();
		Object.assign(replay, { base: phone.base, d: phone.d, key: phone.key });
		const hello2 = await replay.stream({ hub: hub.id, seq: ev.seq }, "A");
		assert.equal(hello2.resync, false);
		const missed = await replay.waitFor((e) => e.type === "notice" && e.text === "two");
		assert.ok(missed.seq > ev.seq);
		assert.equal(replay.events.some((e) => e.text === "one"), false, "only events after `since` are replayed");
		replay.close();

		// Revocation takes effect immediately.
		await phone.rpc("revoke", { ids: [phone.d] });
		await assert.rejects(phone.rpc("hub"), /401/);
	} finally {
		link.stop();
		hub.close();
	}
});

test("the largest recording pi-speech takes (a draft's last piece, a transcribe) fits the request limit once sealed", async () => {
	const { hub, link, calls } = await setup();
	try {
		const phone = new Phone();
		assert.equal((await phone.pair(hub.createPairing().links[0].url)).status, 200);
		// As the phone sends it: base64 audio in the request, inside the agent call, sealed and base64url'd again.
		const audio = Buffer.alloc(MAX_RECORDING, 7).toString("base64");
		const p = { id: "x".repeat(12), seq: 99, audio, mime: "audio/wav", elapsedMs: 600_000, since: 1000, draft: true, check: true };
		const body = phone.body("agent", { agent: "A", m: "draftFinish", p, k: "k".repeat(22) });
		assert.ok(body.length < MAX_BODY - 2 * 1024 * 1024, `${body.length} bytes leaves room under ${MAX_BODY}`);
		const res = await phone.raw(body);
		assert.equal(res.status, 200);
		assert.equal(calls.at(-1).p.audio.length, audio.length, "it reaches pi whole");
		// Past the limit the hub stops reading.
		const over = await phone.raw("x".repeat(MAX_BODY + 1));
		assert.equal(over.status, 500);
		assert.match(await over.text(), /request too large/);
	} finally {
		link.stop();
		hub.close();
	}
});

test("the agent link requires the local secret", async () => {
	const { hub, link, port } = await setup();
	try {
		const status = await new Promise<number>((resolve) => {
			const req = request({ host: "127.0.0.1", port, headers: { connection: "Upgrade", upgrade: "pi-mobile-link", "x-pi-mobile-secret": "wrong" } });
			req.on("upgrade", () => resolve(101));
			req.on("response", (res) => resolve(res.statusCode ?? 0));
			req.on("error", () => resolve(-1));
			req.end();
		});
		assert.notEqual(status, 101);
		const bad = await fetch(`http://127.0.0.1:${port}/api/rpc`, { method: "POST", body: JSON.stringify({ d: "x", b: "y" }) });
		assert.equal(bad.status, 401);
	} finally {
		link.stop();
		hub.close();
	}
});

test("pi processes elect a hub and fail over when its host goes away", async () => {
	const port = await freePort();
	const config = () => ({ port, enabled: false });
	const a = new HubLink({ config, secret: SECRET, info: () => info("A"), onRequest: () => "a" });
	const b = new HubLink({ config, secret: SECRET, info: () => info("B"), onRequest: () => "b" });
	a.start();
	b.start();
	try {
		await until(() => a.linked && b.linked);
		const first = processHub();
		assert.ok(first, "one of them hosts the hub");
		const status = await a.request("status");
		assert.deepEqual(status.agents.map((x: AgentInfo) => x.agent).sort(), ["A", "B"]);

		// A pi that stops sharing disappears from the hub (no half-open ghost).
		const c = new HubLink({ config, secret: SECRET, info: () => info("C"), onRequest: () => "c" });
		c.start();
		await until(() => c.linked);
		c.stop();
		await until(() => false === (first as any).agents.has("C"), 3000);

		closeProcessHub(); // the hosting pi exits
		await until(() => !a.linked || !b.linked, 2000).catch(() => {});
		await until(() => a.linked && b.linked && !!processHub() && processHub() !== first, 8000);
		const again = await b.request("status");
		assert.deepEqual(again.agents.map((x: AgentInfo) => x.agent).sort(), ["A", "B"]);
	} finally {
		a.stop();
		b.stop();
		closeProcessHub();
	}
});

test("a port held by something else is reported, not hijacked", async () => {
	const { createServer } = await import("node:http");
	const port = await freePort();
	const other = createServer((_q, r) => r.end("hello")).listen(port, "127.0.0.1");
	await new Promise((r) => other.once("listening", r));
	const states: string[] = [];
	const link = new HubLink({
		config: () => ({ port, enabled: false }),
		secret: SECRET,
		info: () => info("A"),
		onRequest: () => null,
		onState: (s) => states.push(s.kind === "error" ? s.message : s.kind),
	});
	link.start();
	try {
		await until(() => states.some((s) => /not a pi-mobile hub/.test(s)));
	} finally {
		link.stop();
		other.close();
	}
});

test("attention reaches subscribed devices as Web Push; dead and revoked subscriptions are dropped", async () => {
	const port = await freePort();
	const dir = tmp();
	const sent: { endpoint: string; payload: any; urgency: string }[] = [];
	const push = new PushStore(dir);
	const hub = new Hub({
		config: { port, enabled: false },
		secret: SECRET,
		devices: new DeviceStore(dir),
		push,
		sendPush: async (sub, payload, _v, urgency) => {
			sent.push({ endpoint: sub.endpoint, payload, urgency: urgency ?? "normal" });
			return sub.endpoint.endsWith("/gone") ? "gone" : "sent";
		},
	});
	await hub.listen();
	const link = new HubLink({ config: () => ({ port, enabled: false }), secret: SECRET, info: () => info("A"), onRequest: () => null });
	link.start();
	try {
		await until(() => link.linked);
		const a = new Phone();
		const b = new Phone();
		await a.pair(hub.createPairing().links[0].url, "a");
		await b.pair(hub.createPairing().links[0].url, "b");
		const keys = { p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4", auth: "BTBZMqHH6r4Tts7J_aSIgg" };
		const h = await a.rpc("hub");
		assert.equal(h.pushKey, push.vapid.publicKey);
		assert.equal(h.pushOn, false);
		await assert.rejects(a.rpc("push", { subscription: { endpoint: "http://insecure", keys } }), /invalid/);
		await a.rpc("push", { subscription: { endpoint: "https://push.example/a", keys } });
		await b.rpc("push", { subscription: { endpoint: "https://push.example/gone", keys } });
		assert.equal((await a.rpc("hub")).pushOn, true);

		link.send({ t: "attention", title: "proj asks", body: "Allow rm?", urgent: true });
		await until(() => sent.length === 2);
		assert.deepEqual(sent.find((x) => x.endpoint.endsWith("/a")), { endpoint: "https://push.example/a", payload: { title: "proj asks", body: "Allow rm?", agent: "A", machine: h.machine.id }, urgency: "high" });
		await until(() => push.entries().length === 1);

		await a.rpc("revoke", { ids: [a.d] });
		assert.equal(push.entries().length, 0, "revoking a device drops its subscription");
	} finally {
		link.stop();
		hub.close();
	}
});

test("ten sessions: one pairing sees all; detailed events flow only for the focused one", async () => {
	const port = await freePort();
	const hub = new Hub({ config: { port, enabled: false }, secret: SECRET, devices: new DeviceStore(tmp()) });
	await hub.listen();
	const links = Array.from({ length: 10 }, (_, i) => {
		const l = new HubLink({ config: () => ({ port, enabled: false }), secret: SECRET, info: () => info(`S${i}`), onRequest: () => null });
		l.start();
		return l;
	});
	try {
		await until(() => links.every((l) => l.linked));
		const phone = new Phone();
		await phone.pair(hub.createPairing().links[0].url);
		assert.equal((await phone.rpc("hub")).agents.length, 10);
		const hello = await phone.stream(undefined, "S3");
		for (const [i, l] of links.entries()) {
			l.send({ t: "ev", ev: { type: "stream", key: `k${i}`, i: 0, kind: "text", delta: "x", n: 1 } });
			l.send({ t: "ev", ev: { type: "prompt", prompt: { id: `p${i}`, kind: "confirm", title: `q${i}` }, n: 2 } });
		}
		await until(() => phone.events.filter((e) => e.type === "prompt").length === 10);
		assert.deepEqual(
			phone.events.filter((e) => e.type === "stream").map((e) => e.agent),
			["S3"],
			"token streams of the other nine sessions are not sent",
		);
		// Switching sessions moves the detail stream with it.
		await phone.rpc("focus", { client: hello.client, agent: "S7" });
		phone.events = [];
		for (const l of links) l.send({ t: "ev", ev: { type: "stream", key: "k", i: 0, kind: "text", delta: "y", n: 3 } });
		await phone.waitFor((e) => e.type === "stream");
		await new Promise((r) => setTimeout(r, 100));
		assert.deepEqual(phone.events.map((e) => e.agent), ["S7"]);
		phone.close();
	} finally {
		for (const l of links) l.stop();
		hub.close();
	}
});

test("pins: every paired phone shares them, they outlive the hub, and a pinned conversation keeps its last title", async () => {
	const port = await freePort();
	const dir = tmp();
	const devices = new DeviceStore(dir);
	let hub = new Hub({ config: { port, enabled: false }, secret: SECRET, devices });
	await hub.listen();
	let api: AgentInfo = { ...info("A"), sessionId: "conv-1", name: "api", task: "Fix the totals", cwd: "/w/api" };
	const link = new HubLink({ config: () => ({ port, enabled: false }), secret: SECRET, info: () => api, onRequest: () => null });
	link.start();
	try {
		await until(() => link.linked);
		const [one, two] = [new Phone(), new Phone()];
		await one.pair(hub.createPairing().links[0].url, "one");
		await two.pair(hub.createPairing().links[0].url, "two");
		await one.stream();
		await two.stream();

		// A folder: trailing slashes go; pinning twice keeps one pin; the other phone hears it.
		let pins = await one.rpc("pin", { kind: "folder", key: "/w/web/", on: true });
		assert.deepEqual(pins.folders.map((f: any) => f.cwd), ["/w/web"]);
		pins = await one.rpc("pin", { kind: "folder", key: "/w/web", on: true });
		assert.equal(pins.folders.length, 1);
		const heard = await two.waitFor((e) => e.type === "pins");
		assert.deepEqual(heard.pins.folders.map((f: any) => f.cwd), ["/w/web"]);
		assert.equal(heard.agent, undefined, "pins are the computer's, not one session's");

		// A running conversation names itself, whatever the phone sends.
		pins = await two.rpc("pin", { kind: "session", key: "conv-1", on: true, cwd: "/elsewhere", title: "from the phone" });
		assert.deepEqual(pins.sessions.map((s: any) => [s.id, s.cwd, s.title]), [["conv-1", "/w/api", "Fix the totals"]]);
		// One that doesn't run here takes the phone's folder and title.
		pins = await two.rpc("pin", { kind: "session", key: "conv-0", on: true, cwd: "/w/api", title: "Speed up the nightly build" });
		assert.deepEqual(pins.sessions.map((s: any) => s.title), ["Fix the totals", "Speed up the nightly build"]);

		// The conversation is renamed in the terminal: the pin keeps the new title, and phones hear it.
		one.events = [];
		api = { ...api, name: "totals" };
		link.send({ t: "ev", ev: { type: "info", info: api, n: 1 } });
		const renamed = await one.waitFor((e) => e.type === "pins" && e.pins.sessions[0]?.title !== "Fix the totals");
		assert.equal(renamed.pins.sessions[0].title, "totals");

		// Bad input is refused and changes nothing.
		await assert.rejects(one.rpc("pin", { kind: "folder", key: "relative/path", on: true }), /invalid folder/);
		await assert.rejects(one.rpc("pin", { kind: "folder", key: "/a\nb", on: true }), /invalid folder/);
		await assert.rejects(one.rpc("pin", { kind: "folder", key: `/${"x".repeat(2000)}`, on: true }), /invalid folder/);
		await assert.rejects(one.rpc("pin", { kind: "session", key: "", on: true, cwd: "/w" }), /invalid conversation/);
		await assert.rejects(one.rpc("pin", { kind: "session", key: "conv-9", on: true }), /invalid folder/);
		await assert.rejects(one.rpc("pin", { kind: "tab", key: "/w", on: true }), /invalid pin/);
		await assert.rejects(one.rpc("pin", { kind: "folder", key: "/w" }), /invalid pin/);

		// Unpin.
		pins = await one.rpc("pin", { kind: "session", key: "conv-0", on: false });
		assert.deepEqual(pins.sessions.map((s: any) => s.id), ["conv-1"]);

		// The next hub (another pi process) starts from the same pins.
		one.close();
		two.close();
		hub.close();
		hub = new Hub({ config: { port, enabled: false }, secret: SECRET, devices });
		await hub.listen();
		await until(() => link.linked);
		// The first request may meet a keep-alive socket of the closed hub.
		const h = await one.rpc("hub").catch(() => one.rpc("hub"));
		assert.deepEqual(h.pins.folders.map((f: any) => f.cwd), ["/w/web"]);
		assert.deepEqual(h.pins.sessions.map((s: any) => [s.id, s.title]), [["conv-1", "totals"]]);
	} finally {
		link.stop();
		hub.close();
	}
});

test("pins have limits", async () => {
	const { PinStore, PIN_LIMITS } = await import("../src/store.ts");
	const store = new PinStore(tmp());
	for (let i = 0; i < PIN_LIMITS.folders; i++) store.setFolder(`/f${i}`, true, i);
	assert.throws(() => store.setFolder("/one-more", true), /50 folders at most/);
	store.setFolder("/f0", true);
	assert.equal(store.list().folders[0].at, 0, "pinning again keeps the place");
	store.setSession({ id: "x", cwd: "/w", title: "a\u0007b".padEnd(400, "c") }, true);
	assert.equal(store.list().sessions[0].title.length, PIN_LIMITS.title);
	assert.ok(!/\u0007/.test(store.list().sessions[0].title));
});

test("devices paired with the removed view-only role are locked out", async () => {
	const { writeFileSync } = await import("node:fs");
	const dir = tmp();
	writeFileSync(
		join(dir, "devices.json"),
		JSON.stringify([
			{ id: "old", name: "old viewer", key: "a".repeat(43), role: "view", createdAt: 1 },
			{ id: "ok", name: "phone", key: "b".repeat(43), role: "control", createdAt: 1 },
		]),
	);
	const store = new DeviceStore(dir);
	assert.deepEqual(
		store.list().map((d) => d.id),
		["ok"],
	);
	assert.equal(store.get("old"), undefined);
});

test("a phone that asks (z: 1) gets large replies and stream batches gzipped before sealing; others get plain JSON", async () => {
	const { hub, link } = await setup();
	const big = { text: "pi ".repeat(5000) };
	link.stop();
	const port = hub.port;
	const bigLink = new HubLink({ config: () => ({ port, enabled: false }), secret: SECRET, info: () => info("A"), onRequest: () => big });
	bigLink.start();
	await until(() => bigLink.linked);
	try {
		const phone = new Phone();
		await phone.pair(hub.createPairing().links[0].url);
		const ask = async (z: boolean) => {
			const b = seal(phone.key, { t: Date.now(), m: "agent", p: { agent: "A", m: "snapshot", p: {} }, ...(z ? { z: 1 } : {}) });
			const sealed = (await (await phone.raw(JSON.stringify({ d: phone.d, b }))).json()).b as string;
			const raw = unb64u(sealed);
			const nacl = (await import("tweetnacl")).default;
			const plain = nacl.secretbox.open(raw.subarray(24), raw.subarray(0, 24), phone.key)!;
			return { sealed, plain };
		};
		const plain = await ask(false);
		assert.equal(isGzip(plain.plain), false, "no z: plain JSON, as older apps expect");
		const zipped = await ask(true);
		assert.equal(isGzip(zipped.plain), true);
		assert.ok(zipped.sealed.length * 10 < plain.sealed.length, `${zipped.sealed.length} vs ${plain.sealed.length} bytes`);
		assert.deepEqual(JSON.parse(gunzipSync(zipped.plain).toString()), { r: big });
		assert.deepEqual(open<any>(phone.key, zipped.sealed)?.value, { r: big }, "the server-side open reads both kinds");
		// Small replies stay plain even when asked.
		const small = seal(phone.key, { t: Date.now(), m: "focus", p: { client: "x", agent: "A" }, z: 1 });
		const sb = unb64u((await (await phone.raw(JSON.stringify({ d: phone.d, b: small }))).json()).b);
		const nacl = (await import("tweetnacl")).default;
		assert.equal(isGzip(nacl.secretbox.open(sb.subarray(24), sb.subarray(0, 24), phone.key)!), false);
	} finally {
		bigLink.stop();
		hub.close();
	}
});

test("an agent call that names the stream (focus) focuses that session before it runs", async () => {
	const { hub, link } = await setup();
	try {
		const phone = new Phone();
		await phone.pair(hub.createPairing().links[0].url);
		const hello = await phone.stream(); // no focus yet: detailed events don't flow
		// Another phone can't focus this phone's stream by naming it.
		const other = new Phone();
		await other.pair(hub.createPairing().links[0].url);
		await other.rpc("agent", { agent: "A", m: "snapshot", p: {}, focus: hello.client });
		link.send({ t: "ev", ev: { type: "notice", level: "info", text: "before", n: 1 } });
		await new Promise((r) => setTimeout(r, 100));
		assert.equal(phone.events.some((e) => e.text === "before"), false);
		await phone.rpc("agent", { agent: "A", m: "snapshot", p: {}, focus: hello.client });
		link.send({ t: "ev", ev: { type: "notice", level: "info", text: "after", n: 2 } });
		await phone.waitFor((e) => e.text === "after");
		phone.close();
	} finally {
		link.stop();
		hub.close();
	}
});

test("the app's files carry an ETag (304 while unchanged) and come gzipped to browsers that accept it", async () => {
	const { hub, link } = await setup();
	try {
		const url = `http://127.0.0.1:${hub.port}/app.js`;
		const get = (headers: Record<string, string>) =>
			new Promise<{ status: number; headers: any; body: Buffer }>((resolve, reject) => {
				const req = request(url, { headers }, (res) => {
					const chunks: Buffer[] = [];
					res.on("data", (c) => chunks.push(c));
					res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
				});
				req.on("error", reject);
				req.end();
			});
		const plain = await get({});
		assert.equal(plain.status, 200);
		assert.equal(plain.headers["content-encoding"], undefined);
		const etag = plain.headers.etag as string;
		assert.match(etag, /^"[\w-]{22}"$/);
		const zipped = await get({ "accept-encoding": "gzip, deflate, br" });
		assert.equal(zipped.headers["content-encoding"], "gzip");
		assert.ok(zipped.body.length * 2 < plain.body.length);
		assert.deepEqual(gunzipSync(zipped.body), plain.body);
		const again = await get({ "if-none-match": etag, "accept-encoding": "gzip" });
		assert.equal(again.status, 304);
		assert.equal(again.body.length, 0);
		assert.equal((await get({ "if-none-match": '"other"' })).status, 200);
	} finally {
		link.stop();
		hub.close();
	}
});

test("a session replaced in the same terminal (/new, /resume) keeps its phones: no gone unless it doesn't come back", async () => {
	const port = await freePort();
	const hub = new Hub({ config: { port, enabled: false }, secret: SECRET, devices: new DeviceStore(tmp()), replaceGraceMs: 400 });
	await hub.listen();
	const linkAs = (sessionId: string) => {
		const l = new HubLink({ config: () => ({ port, enabled: false }), secret: SECRET, info: () => ({ ...info("A"), sessionId }), onRequest: () => ({}) });
		l.start();
		return l;
	};
	let link = linkAs("s1");
	await until(() => link.linked);
	const phone = new Phone();
	try {
		await phone.pair(hub.createPairing().links[0].url);
		await phone.stream(undefined, "A");
		// /new: the old session says it is being replaced, then its link closes and the next one links.
		link.stop({ t: "replacing" });
		await new Promise((r) => setTimeout(r, 100));
		link = linkAs("s2");
		const next = await phone.waitFor((e) => e.type === "info" && e.info.sessionId === "s2");
		await new Promise((r) => setTimeout(r, 600));
		assert.equal(phone.events.some((e) => e.type === "gone"), false, "the phone stays on the terminal");
		assert.equal(next.agent, "A");
		// Replaced but nothing links again: gone after the grace period.
		link.stop({ t: "replacing" });
		await phone.waitFor((e) => e.type === "gone", 2000);
		// A plain close (quit, crash) is gone at once.
		link = linkAs("s3");
		await phone.waitFor((e) => e.type === "info" && e.info.sessionId === "s3");
		phone.events.length = 0;
		link.stop();
		await phone.waitFor((e) => e.type === "gone", 150);
	} finally {
		phone.close();
		link.stop();
		hub.close();
	}
});

test("a pi with the code now on disk takes the hub over from a hub with older code; old code waits before it hosts", async () => {
	const port = await freePort();
	let restarts = 0;
	const hub = new Hub({
		config: { port, enabled: false },
		secret: SECRET,
		devices: new DeviceStore(tmp()),
		code: "old",
		codeOnDisk: () => "new",
		onRestart: () => {
			restarts++;
			hub.close();
		},
	});
	await hub.listen();
	const link = (code: string, old = false) => {
		const l = new HubLink({ config: () => ({ port, enabled: false }), secret: SECRET, info: () => info(code), onRequest: () => ({}), code, runsOldCode: () => old });
		l.start();
		return l;
	};
	const same = link("old", true);
	const other = link("other");
	await until(() => same.linked && other.linked);
	await new Promise((r) => setTimeout(r, 300));
	assert.equal(restarts, 0, "the same code, or code that isn't on disk, doesn't take over");
	const fresh = link("new");
	try {
		await until(() => restarts === 1);
		// The new pi hosts the next hub; the old one waited and links to it.
		await until(() => fresh.linked && same.linked, 8000);
		assert.equal(processHub()?.port, port);
		assert.equal(fresh.state.kind === "linked" && fresh.state.hubPid, process.pid);
	} finally {
		for (const l of [same, other, fresh]) l.stop();
		closeProcessHub();
	}
});

test("with no hub, a pi with current code hosts at once; one with old code only after it waited", async () => {
	const port = await freePort();
	const start = (old: boolean) => {
		const l = new HubLink({ config: () => ({ port, enabled: false }), secret: SECRET, info: () => info(old ? "O" : "N"), onRequest: () => ({}), runsOldCode: () => old });
		l.start();
		return l;
	};
	const old = start(true);
	try {
		await new Promise((r) => setTimeout(r, 300));
		assert.equal(old.linked, false, "old code sits out the first tries");
		assert.equal(processHub(), undefined);
		await until(() => old.linked, 6000);
	} finally {
		old.stop();
		closeProcessHub();
	}
	const fresh = start(false);
	try {
		await until(() => fresh.linked, 300);
	} finally {
		fresh.stop();
		closeProcessHub();
	}
});

test("a pi with current code takes the hub from a hub that predates handover (no code in its welcome)", async () => {
	const port = await freePort();
	let restarted = false;
	const old = new Hub({ config: { port, enabled: false }, secret: SECRET, devices: new DeviceStore(tmp()), code: "", onRestart: () => ((restarted = true), old.close()) });
	await old.listen();
	const l = new HubLink({ config: () => ({ port, enabled: false }), secret: SECRET, info: () => info("N"), onRequest: () => ({}), runsOldCode: () => false });
	l.start();
	try {
		await until(() => restarted && !!processHub() && l.linked, 5000);
		assert.notEqual(processHub(), old, "this pi hosts the next hub");
		assert.equal(processHub()!.port, port);

		// /remote restart: every pi races for the port, and a pi from before handover wins it. This pi takes it again.
		let again = false;
		closeProcessHub();
		// Like a hub from before handover: no code in its welcome, and it never hands itself over.
		const old2 = new Hub({ config: { port, enabled: false }, secret: SECRET, devices: new DeviceStore(tmp()), code: "", codeOnDisk: () => "never", onRestart: () => ((again = true), old2.close()) });
		await old2.listen();
		await until(() => again && !!processHub() && l.linked, 8000);
		assert.equal(processHub()!.port, port, "this pi hosts the hub again");
	} finally {
		l.stop();
		closeProcessHub();
	}
});
