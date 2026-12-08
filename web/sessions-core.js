// pi mobile session list: pure grouping and ordering shared by the browser (window.PiSessions) and the
// tests. Sessions group by the folder they run in (per computer); pinned folders and conversations come
// first, after any folder with a session that needs you (plans/sessions-sidebar.md). No DOM here.
"use strict";

(() => {
	/** A folder path without its trailing slashes ("/" stays "/"). */
	function normCwd(p) {
		const s = String(p ?? "");
		const t = s.replace(/\/+$/, "");
		return t || (s ? "/" : "");
	}
	const parts = (p) => normCwd(p).split("/").filter(Boolean);
	/** The folder's own name: the last part of its path. */
	function baseName(p) {
		return parts(p).at(-1) || normCwd(p) || "/";
	}
	/** One key per folder per computer. */
	const folderKey = (machine, cwd) => `${machine || ""}\n${normCwd(cwd)}`;

	/**
	 * What a session row is called inside its folder. A session is named after its folder unless someone
	 * named it, so under that folder its task says more than its name.
	 */
	function sessionTitle(s) {
		const name = String(s?.name ?? "").trim();
		if (!name || name === baseName(s?.cwd)) return String(s?.task ?? "").trim() || name || "pi";
		return name;
	}

	/** Words for a folder's state: "1 needs you · 2 working". Empty when nothing runs. */
	function summary(counts) {
		const bits = [];
		if (counts.needs) bits.push(`${counts.needs} need${counts.needs === 1 ? "s" : ""} you`);
		if (counts.working) bits.push(`${counts.working} working`);
		if (counts.idle) bits.push(`${counts.idle} idle`);
		if (counts.gone) bits.push(`${counts.gone} not running`);
		return bits.join(" · ");
	}

	const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
	const byName = (a, b) => a.localeCompare(b, undefined, { sensitivity: "base", numeric: true }) || byText(a, b);

	/** Folders: (0) a session needs you, (1) pinned, in pin order, (2) the rest, working before idle, then by name. */
	function compareGroups(a, b) {
		const tier = (g) => (g.counts.needs ? 0 : g.pinned ? 1 : 2);
		const t = tier(a) - tier(b);
		if (t) return t;
		if (tier(a) !== 2 && a.pinned !== b.pinned) return a.pinned ? -1 : 1;
		if (a.pinned && b.pinned && a.pinAt !== b.pinAt) return a.pinAt - b.pinAt;
		if (tier(a) === 2 && a.urgency !== b.urgency) return a.urgency - b.urgency;
		return byName(a.label, b.label) || byText(a.key, b.key);
	}

	/** Sessions in a folder: pinned first, in pin order, then needs you → working → idle, then by title. */
	function compareRows(a, b) {
		if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
		if (a.pinned && a.pinAt !== b.pinAt) return a.pinAt - b.pinAt;
		return a.urgency - b.urgency || byName(a.title, b.title) || byText(a.id, b.id);
	}

	/**
	 * Groups the reachable sessions by folder.
	 *
	 * sessions: [{ agent, machine, cwd, sessionId, name, task, urgency }] (urgency 0 needs you, 1 working, 2 idle)
	 * pins: { [machine]: { folders: [{ cwd, at }], sessions: [{ id, cwd, title, at }] } }
	 * prev: the `order` of an earlier call. While the same sessions and pins show, that order stays, so rows
	 *       never move under a finger when only a status changed. Leave it out to sort afresh.
	 *
	 * Returns { groups, order }. A group: { key, machine, cwd, label, pinned, pinAt, urgency, counts, rows };
	 * a row: { id, kind: "live", agent, pinned, pinAt, urgency, title } or { id, kind: "gone", sessionId, title, pinAt }
	 * (a pinned conversation that no longer runs).
	 */
	function groupSessions(sessions, pins = {}, prev) {
		const groups = new Map();
		const group = (machine, cwd) => {
			const key = folderKey(machine, cwd);
			let g = groups.get(key);
			if (!g) {
				g = { key, machine: machine || "", cwd: normCwd(cwd), label: "", pinned: false, pinAt: 0, urgency: 3, counts: { needs: 0, working: 0, idle: 0, gone: 0 }, rows: [] };
				groups.set(key, g);
			}
			return g;
		};
		const pinnedSessions = new Map(); // machine\nid -> pin
		for (const [machine, p] of Object.entries(pins || {})) {
			for (const f of p?.folders || []) {
				if (typeof f?.cwd !== "string" || !f.cwd) continue;
				const g = group(machine, f.cwd);
				g.pinned = true;
				g.pinAt = Number(f.at) || 0;
			}
			for (const s of p?.sessions || []) if (typeof s?.id === "string" && s.id) pinnedSessions.set(`${machine}\n${s.id}`, s);
		}
		const live = new Set();
		for (const s of sessions || []) {
			const g = group(s.machine, s.cwd);
			const pin = s.sessionId ? pinnedSessions.get(`${s.machine || ""}\n${s.sessionId}`) : undefined;
			if (pin) live.add(`${s.machine || ""}\n${s.sessionId}`);
			const urgency = Math.max(0, Math.min(2, Number(s.urgency) || 0));
			g.rows.push({ id: `a:${s.agent}`, kind: "live", agent: s.agent, pinned: !!pin, pinAt: pin ? Number(pin.at) || 0 : 0, urgency, title: sessionTitle(s) });
			g.counts[["needs", "working", "idle"][urgency]]++;
			g.urgency = Math.min(g.urgency, urgency);
		}
		for (const [k, pin] of pinnedSessions) {
			if (live.has(k)) continue;
			const machine = k.slice(0, k.indexOf("\n"));
			const g = group(machine, pin.cwd);
			g.rows.push({ id: `s:${pin.id}`, kind: "gone", sessionId: pin.id, pinned: true, pinAt: Number(pin.at) || 0, urgency: 3, title: String(pin.title || "").trim() || "Pinned conversation" });
			g.counts.gone++;
		}

		// Two folders with the same name say which parent folder they are in.
		const named = new Map();
		for (const g of groups.values()) named.set(baseName(g.cwd), (named.get(baseName(g.cwd)) || 0) + 1);
		for (const g of groups.values()) {
			const base = baseName(g.cwd);
			const parent = parts(g.cwd).at(-2);
			g.label = named.get(base) > 1 && parent ? `${parent}/${base}` : base;
		}

		const list = [...groups.values()];
		const sig = signature(list);
		if (prev && prev.sig === sig) {
			const at = new Map(prev.groups.map((k, i) => [k, i]));
			list.sort((a, b) => at.get(a.key) - at.get(b.key));
			for (const g of list) {
				const rowAt = new Map((prev.rows[g.key] || []).map((id, i) => [id, i]));
				g.rows.sort((a, b) => (rowAt.get(a.id) ?? 1e9) - (rowAt.get(b.id) ?? 1e9) || compareRows(a, b));
			}
		} else {
			for (const g of list) g.rows.sort(compareRows);
			list.sort(compareGroups);
		}
		const order = { sig, groups: list.map((g) => g.key), rows: Object.fromEntries(list.map((g) => [g.key, g.rows.map((r) => r.id)])) };
		return { groups: list, order };
	}

	/** What decides the order besides status: which folders and rows there are, and what is pinned when. */
	function signature(list) {
		return JSON.stringify(
			list
				.map((g) => [g.key, g.pinned ? g.pinAt : -1, g.rows.map((r) => `${r.id}:${r.pinned ? r.pinAt : -1}`).sort()])
				.sort((a, b) => byText(a[0], b[0])),
		);
	}

	const api = { normCwd, baseName, folderKey, sessionTitle, summary, groupSessions };
	globalThis.PiSessions = api;
})();
