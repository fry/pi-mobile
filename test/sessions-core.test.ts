// The phone's session list order (web/sessions-core.js), loaded the way the browser loads it.

import assert from "node:assert/strict";
import { test } from "node:test";

// A browser script, not a module: importing runs it and it sets globalThis.PiSessions.
const script = "../web/sessions-core.js";
await import(script);
const P = (globalThis as any).PiSessions;

const s = (agent: string, cwd: string, urgency: number, extra: Record<string, unknown> = {}) => ({
	agent,
	machine: "m1",
	cwd,
	sessionId: `sid-${agent}`,
	name: cwd.split("/").filter(Boolean).at(-1),
	urgency,
	...extra,
});
const labels = (r: any) => r.groups.map((g: any) => g.label);
const rows = (r: any, label: string) => r.groups.find((g: any) => g.label === label).rows.map((x: any) => x.agent ?? x.sessionId);

test("folder names, keys and row titles", () => {
	assert.equal(P.normCwd("/a/b/"), "/a/b");
	assert.equal(P.normCwd("/"), "/");
	assert.equal(P.baseName("/Users/you/work/api/"), "api");
	assert.equal(P.baseName("/"), "/");
	assert.equal(P.folderKey("m1", "/a/b/"), P.folderKey("m1", "/a/b"));
	assert.notEqual(P.folderKey("m1", "/a"), P.folderKey("m2", "/a"));
	// Named after its folder: the task says more under that folder. A name someone chose stays.
	assert.equal(P.sessionTitle({ name: "api", cwd: "/w/api", task: "Fix the totals" }), "Fix the totals");
	assert.equal(P.sessionTitle({ name: "api", cwd: "/w/api" }), "api");
	assert.equal(P.sessionTitle({ name: "release", cwd: "/w/api", task: "Fix the totals" }), "release");
	assert.equal(P.summary({ needs: 1, working: 2, idle: 0, gone: 1 }), "1 needs you · 2 working · 1 not running");
	assert.equal(P.summary({ needs: 2, working: 0, idle: 0, gone: 0 }), "2 need you");
});

test("sessions group by folder and computer; folders with the same name say their parent", () => {
	const r = P.groupSessions([s("a", "/w/api", 2), s("b", "/w/api", 1), s("c", "/home/x/api", 2), { ...s("d", "/w/api", 2), machine: "m2" }, s("e", "/w/web", 2)]);
	assert.equal(r.groups.length, 4);
	assert.deepEqual(labels(r).sort(), ["w/api", "w/api", "web", "x/api"]);
	const api = r.groups.find((g: any) => g.machine === "m1" && g.cwd === "/w/api");
	assert.deepEqual(api.rows.map((x: any) => x.agent), ["b", "a"], "working before idle");
	assert.deepEqual(api.counts, { needs: 0, working: 1, idle: 1, gone: 0 });
});

test("folders: needs you first, then pinned in pin order, then working, idle, by name", () => {
	const pins = { m1: { folders: [{ cwd: "/w/zeta", at: 2 }, { cwd: "/w/beta/", at: 1 }, { cwd: "/w/empty", at: 3 }], sessions: [] } };
	const r = P.groupSessions([s("a", "/w/alpha", 2), s("b", "/w/beta", 2), s("c", "/w/zeta", 2), s("d", "/w/gamma", 1), s("e", "/w/omega", 0), s("f", "/w/delta", 2)], pins);
	assert.deepEqual(labels(r), ["omega", "beta", "zeta", "empty", "gamma", "alpha", "delta"]);
	const empty = r.groups.find((g: any) => g.label === "empty");
	assert.equal(empty.pinned, true);
	assert.deepEqual(empty.rows, [], "a pinned folder stays when nothing runs there");
	// A pinned folder whose session needs you is in the first tier, ahead of unpinned ones that do.
	const r2 = P.groupSessions([s("a", "/w/alpha", 0), s("b", "/w/beta", 0)], pins);
	assert.deepEqual(labels(r2).slice(0, 2), ["beta", "alpha"]);
});

test("pinned conversations lead their folder; one that no longer runs stays with its last title", () => {
	const pins = {
		m1: {
			folders: [],
			sessions: [
				{ id: "sid-c", cwd: "/w/api", title: "old title", at: 5 },
				{ id: "gone-1", cwd: "/w/api", title: "Speed up the nightly build", at: 1 },
				{ id: "gone-2", cwd: "/w/docs", title: "", at: 2 },
			],
		},
	};
	const r = P.groupSessions([s("a", "/w/api", 0), s("b", "/w/api", 1), s("c", "/w/api", 2, { name: "release" })], pins);
	assert.deepEqual(rows(r, "api"), ["gone-1", "c", "a", "b"]);
	const api = r.groups.find((g: any) => g.label === "api");
	assert.equal(api.rows[0].kind, "gone");
	assert.equal(api.rows[0].title, "Speed up the nightly build");
	assert.equal(api.rows[1].title, "release", "a live pin shows its live title");
	assert.equal(api.pinned, false, "pinning a conversation doesn't pin its folder");
	const docs = r.groups.find((g: any) => g.label === "docs");
	assert.equal(docs.rows[0].title, "Pinned conversation");
	assert.equal(P.summary(docs.counts), "1 not running");
	assert.deepEqual(labels(r), ["api", "docs"], "a folder with only stopped pins comes after idle ones");
	// Pins of another computer don't match a session with the same id here.
	const other = P.groupSessions([s("a", "/w/api", 2)], { m2: { folders: [], sessions: [{ id: "sid-a", cwd: "/w/api", title: "x", at: 1 }] } });
	assert.equal(other.groups.find((g: any) => g.machine === "m1").rows[0].pinned, false);
});

test("the order holds while only statuses change, and sorts again when sessions or pins change", () => {
	const first = P.groupSessions([s("a", "/w/alpha", 2), s("b", "/w/beta", 2), s("c", "/w/beta", 2)]);
	assert.deepEqual(labels(first), ["alpha", "beta"]);
	// beta now needs you, and c works: with the earlier order nothing moves.
	const changed = [s("a", "/w/alpha", 2), s("b", "/w/beta", 2), s("c", "/w/beta", 0)];
	const held = P.groupSessions(changed, {}, first.order);
	assert.deepEqual(labels(held), ["alpha", "beta"]);
	assert.deepEqual(rows(held, "beta"), ["b", "c"]);
	assert.equal(held.groups[1].counts.needs, 1, "counts are current even when the order holds");
	// Sorted afresh (the panel opens again): what needs you comes first.
	const fresh = P.groupSessions(changed);
	assert.deepEqual(labels(fresh), ["beta", "alpha"]);
	assert.deepEqual(rows(fresh, "beta"), ["c", "b"]);
	// A new session, or a new pin, changes the signature: the order is new.
	assert.deepEqual(labels(P.groupSessions([...changed, s("d", "/w/gamma", 1)], {}, first.order)), ["beta", "gamma", "alpha"]);
	assert.deepEqual(labels(P.groupSessions(changed, { m1: { folders: [{ cwd: "/w/alpha", at: 1 }], sessions: [] } }, first.order)), ["beta", "alpha"]);
	assert.notEqual(first.order.sig, P.groupSessions(changed, { m1: { folders: [{ cwd: "/w/alpha", at: 1 }], sessions: [] } }).order.sig);
});
