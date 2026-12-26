// Drives the extension through a fake pi host and a test phone speaking the real protocol.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { askUserQuestion, eventBus } from "./fixtures/ask-question.ts";
import { freePort, Phone, until } from "./phone.ts";

const dir = mkdtempSync(join(tmpdir(), "remote-ext-"));
process.env.PI_CODING_AGENT_DIR = dir;
const { default: remoteControl } = await import("../src/index.ts");
const { processHub } = await import("../src/link.ts");
const { stateDir } = await import("../src/store.ts");

type Handler = (event: any, ctx: any) => Promise<any> | any;

function host() {
	const handlers = new Map<string, Handler[]>();
	const sent: any[] = [];
	const commands = new Map<string, any>();
	const tools = new Map<string, any>();
	const statuses: (string | undefined)[] = [];
	const notes: string[] = [];
	const localDialogs: { title: string; resolve: (v: any) => void; aborted: boolean }[] = [];
	let idle = true;
	let thinking = "medium";
	const branch: any[] = [
		{ type: "message", id: "e1", timestamp: "2026-10-09T10:00:00Z", message: { role: "user", content: "fix the bug", timestamp: 1 } },
		{
			type: "message",
			id: "e2",
			timestamp: "2026-10-09T10:00:01Z",
			message: { role: "assistant", content: [{ type: "text", text: "Done." }], usage: { cost: { total: 0.25 } }, stopReason: "stop", timestamp: 2 },
		},
	];
	const model = { provider: "anthropic", id: "opus", name: "Opus", reasoning: true };
	// A terminal dialog that stays open until resolved, or dismissed through its signal.
	const dialog = (title: string, dismissed: unknown, opts?: { signal?: AbortSignal }) =>
		new Promise((resolve) => {
			const d = { title, resolve, aborted: false };
			localDialogs.push(d);
			opts?.signal?.addEventListener("abort", () => {
				d.aborted = true;
				resolve(dismissed);
			});
		});
	const ui: any = {
		notify: (m: string) => notes.push(m),
		setStatus: (_k: string, v?: string) => statuses.push(v),
		onTerminalInput: () => () => {},
		theme: { fg: (_c: string, t: string) => t, bold: (t: string) => t },
		custom: async () => undefined,
		confirm: (title: string, _m: string, opts: any) => dialog(title, false, opts),
		select: (title: string, _o: string[], opts: any) => dialog(title, undefined, opts),
		input: (title: string, _p: string, opts: any) => dialog(title, undefined, opts),
	};
	const ctx: any = {
		hasUI: true,
		mode: "tui",
		cwd: "/work/project",
		ui,
		model,
		scopedModels: [],
		modelRegistry: {
			find: (p: string, id: string) => (p === "anthropic" && id === "sonnet" ? { provider: p, id, name: "Sonnet" } : undefined),
			getAvailable: () => [model],
		},
		sessionManager: { getBranch: () => branch, getSessionId: () => "sess-1" },
		isIdle: () => idle,
		hasPendingMessages: () => false,
		getContextUsage: () => ({ tokens: 1000, contextWindow: 200000, percent: 0.5 }),
		abort: () => sent.push({ abort: true }),
		compact: (o: any) => sent.push({ compact: o ?? {} }),
	};
	const events = eventBus();
	const pi: any = {
		events,
		on: (name: string, fn: Handler) => handlers.set(name, [...(handlers.get(name) ?? []), fn]),
		registerFlag: () => {},
		getFlag: (n: string) => n === "remote",
		registerCommand: (name: string, opts: any) => commands.set(name, opts),
		registerShortcut: () => {},
		registerTool: (t: any) => tools.set(t.name, t),
		getAllTools: () => [...tools.values()],
		getSessionName: () => undefined,
		getThinkingLevel: () => thinking,
		setThinkingLevel: (l: string) => {
			thinking = l;
		},
		setModel: async (m: any) => sent.push({ model: m.id }) > 0,
		getCommands: () => [{ name: "review", description: "Review code", source: "extension" }],
		sendUserMessage: (content: any, options: any) => sent.push({ content, options }),
	};
	remoteControl(pi);
	const fire = async (name: string, event: any = {}) => {
		const results: any[] = [];
		for (const fn of handlers.get(name) ?? []) results.push(await fn({ type: name, ...event }, ctx));
		return results;
	};
	return { fire, ctx, events, sent, commands, tools, statuses, notes, localDialogs, thinking: () => thinking, setIdle: (v: boolean) => (idle = v) };
}

let h: ReturnType<typeof host>;
let phone: Phone;
let agent = "";

before(async () => {
	const port = await freePort();
	writeFileSync(join(stateDir(), "config.json"), JSON.stringify({ port }));
	h = host();
	await h.fire("session_start", { reason: "startup" });
	await until(() => !!processHub() && h.statuses.at(-1) === "/remote");
	phone = new Phone();
	await phone.pair(processHub()!.createPairing().links[0].url);
	agent = (await phone.rpc("hub")).agents[0].agent;
	await phone.stream(undefined, agent);
	await until(() => h.statuses.at(-1) === "/remote · test phone");
});

after(async () => {
	// Shutting down drops the phone's drafts (their model calls and timers end with the session).
	const { PhoneDrafts } = await import("pi-speech/phone-drafts");
	const open = phone ? await call("draftStart").catch(() => undefined) : undefined;
	const dispose = PhoneDrafts.prototype.dispose;
	const left: number[] = [];
	PhoneDrafts.prototype.dispose = function (this: InstanceType<typeof PhoneDrafts>) {
		dispose.call(this);
		left.push(this.size);
	};
	phone?.close();
	try {
		await h?.fire("session_shutdown", { reason: "quit" });
	} finally {
		PhoneDrafts.prototype.dispose = dispose;
	}
	if (open) assert.deepEqual(left, [0], "session_shutdown disposes the phone's drafts");
	assert.equal(processHub(), undefined, "quitting pi closes the hub it hosts");
	rmSync(dir, { recursive: true, force: true });
});

const call = (m: string, p: unknown = {}) => phone.rpc("agent", { agent, m, p });

test("the phone sees the session and its transcript", async () => {
	const hub = await phone.rpc("hub");
	assert.equal(hub.agents.length, 1);
	assert.equal(hub.agents[0].name, "project", "named after the project folder");
	assert.equal(hub.agents[0].task, "fix the bug");
	assert.equal(hub.agents[0].cost, 0.25);
	const snap = await call("snapshot");
	assert.deepEqual(
		snap.items.map((i: any) => [i.k, i.id]),
		[
			["user", "e1"],
			["assistant", "e2"],
		],
	);
	assert.equal(snap.info.model.id, "opus");
	assert.equal(typeof snap.n, "number");
});

test("a lean snapshot leaves thinking and long output on the computer until asked; limit 0 has no items", async () => {
	const branch = h.ctx.sessionManager.getBranch();
	const long = Array.from({ length: 400 }, (_, i) => `line ${i}`).join("\n");
	const added = [
		{
			type: "message",
			id: "e3",
			timestamp: "2026-10-09T10:00:02Z",
			message: {
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "first thought" },
					{ type: "text", text: "Running it." },
					{ type: "thinking", thinking: "second thought" },
					{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls" } },
				],
				stopReason: "toolUse",
				timestamp: 3,
			},
		},
		{ type: "message", id: "e4", timestamp: "2026-10-09T10:00:03Z", message: { role: "toolResult", toolCallId: "c1", toolName: "bash", content: [{ type: "text", text: long }], timestamp: 4 } },
		{
			type: "message",
			id: "e5",
			timestamp: "2026-10-09T10:00:04Z",
			message: { role: "toolResult", toolCallId: "c2", toolName: "edit", content: [{ type: "text", text: long }], details: { diff: "+a" }, timestamp: 5 },
		},
	];
	branch.push(...added);
	try {
		const full = await call("snapshot");
		assert.equal(full.items[2].blocks[0].text, "first thought", "without lean nothing changes (older apps, voice)");
		const lean = await call("snapshot", { limit: 3, lean: true });
		assert.deepEqual(lean.items.map((i: any) => i.id), ["e3", "c1", "c2"]);
		assert.deepEqual(lean.items[0].blocks.map((b: any) => [b.t, b.text, b.len]), [
			["thinking", "", 13],
			["text", "Running it.", undefined],
			["thinking", "", 14],
			["tool", undefined, undefined],
		]);
		assert.ok(lean.items[1].output.length < 1600 && lean.items[1].truncated, "the tail of long output, with Show full output");
		assert.ok(lean.items[1].output.endsWith("line 399"));
		assert.equal(lean.items[2].output, "", "beside a diff the phone shows only the diff");
		assert.equal(lean.items[2].diff, "+a");
		assert.equal((await call("thinking", { id: "e3", j: 1 })).text, "second thought");
		assert.equal((await call("thinking", { id: "nope", j: 0 })).text, "");
		assert.equal((await call("toolOutput", { id: "c1" })).output, long);
		const none = await call("snapshot", { limit: 0 });
		assert.deepEqual(none.items, []);
		assert.equal(none.total, 5);
	} finally {
		branch.splice(branch.length - added.length, added.length);
	}
});

test("prompts from the phone reach pi, steering or queueing while it works", async () => {
	await call("send", { text: "add tests" });
	assert.deepEqual(h.sent.at(-1), { content: "add tests", options: { expandPromptTemplates: true } });
	assert.match(h.notes.at(-1)!, /From test phone: add tests/);

	h.setIdle(false);
	await call("send", {
		text: "also docs",
		mode: "followUp",
		images: [
			{ data: "AAAA", mimeType: "image/png" },
			{ data: "x", mimeType: "text/html" },
		],
	});
	assert.deepEqual(h.sent.at(-1), {
		content: [
			{ type: "text", text: "also docs" },
			{ type: "image", data: "AAAA", mimeType: "image/png" },
		],
		options: { deliverAs: "followUp", expandPromptTemplates: true },
	});
	await call("send", { text: "wait, stop editing that file" });
	assert.equal(h.sent.at(-1).options.deliverAs, "steer");
	await call("send", { text: "/compact keep the API notes" });
	assert.deepEqual(h.sent.at(-1), { compact: { customInstructions: "keep the API notes" } });
	await call("abort");
	assert.deepEqual(h.sent.at(-1), { abort: true });
	h.setIdle(true);
	await assert.rejects(call("send", { text: "  " }), /empty/);
});

test("model, thinking and command lists", async () => {
	const models = await call("models");
	assert.deepEqual(models.current, { provider: "anthropic", id: "opus" });
	await call("setThinking", { level: "high" });
	assert.equal(h.thinking(), "high");
	await assert.rejects(call("setThinking", { level: "ultra" }), /unknown/);
	await call("setModel", { provider: "anthropic", id: "sonnet" });
	assert.deepEqual(h.sent.at(-1), { model: "sonnet" });
	await assert.rejects(call("setModel", { provider: "x", id: "y" }), /unknown model/);
	const cmds = await call("commands");
	assert.deepEqual(
		cmds.map((c: any) => c.name),
		["review", "compact"],
	);
});

test("streaming output and tool activity reach the phone", async () => {
	phone.events = [];
	await h.fire("agent_start");
	await h.fire("message_start", { message: { role: "assistant", content: [] } });
	const upd = (text: string, delta: string) =>
		h.fire("message_update", {
			message: { role: "assistant", content: [{ type: "text", text }] },
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta },
		});
	await upd("Hel", "Hel");
	await upd("Hello", "lo");
	const start = await phone.waitFor((e) => e.type === "stream_start");
	const delta = await phone.waitFor((e) => e.type === "stream");
	assert.equal(delta.delta, "Hello", "deltas are coalesced");
	assert.equal(delta.key, start.key);

	const snap = await call("snapshot");
	assert.equal(snap.streaming.id, start.key, "a mid-stream snapshot includes the partial message");
	assert.ok(snap.n >= delta.n, "the snapshot's counter covers events already published");

	const final = {
		role: "assistant",
		content: [
			{ type: "text", text: "Hello" },
			{ type: "toolCall", id: "t1", name: "bash", arguments: { command: "npm test" } },
		],
		stopReason: "toolUse",
	};
	await h.fire("message_end", { message: final });
	const item = await phone.waitFor((e) => e.type === "item" && e.item.k === "assistant");
	assert.equal(item.replaces, start.key);
	await h.fire("tool_execution_start", { toolCallId: "t1", toolName: "bash", args: { command: "npm test" } });
	await h.fire("tool_execution_update", { toolCallId: "t1", toolName: "bash", partialResult: { content: [{ type: "text", text: "running…" }] } });
	await h.fire("tool_execution_start", { toolCallId: "t1/1", toolName: "read", args: {}, parentToolCallId: "t1" });
	assert.equal((await phone.waitFor((e) => e.type === "tool_update")).output, "running…");
	await h.fire("tool_execution_end", { toolCallId: "t1", toolName: "bash", isError: false });
	assert.equal((await phone.waitFor((e) => e.type === "tool_start")).title, "npm test");
	await phone.waitFor((e) => e.type === "tool_end");
	assert.equal(
		phone.events.some((e) => e.type === "tool_start" && e.id === "t1/1"),
		false,
		"nested calls stay hidden",
	);
	await h.fire("agent_settled", { aborted: false });
	await phone.waitFor((e) => e.type === "info" && e.info.status === "idle");
});

test("a repeated phone action runs once and answers with the first result", async () => {
	const keyed = (m: string, p: unknown, k: string) => phone.rpc("agent", { agent, m, p, k });
	const before = h.sent.length;
	const [a, b] = await Promise.all([keyed("send", { text: "ship it" }, "k-send-0001"), keyed("send", { text: "ship it" }, "k-send-0001")]);
	assert.deepEqual(b, a);
	assert.deepEqual(await keyed("send", { text: "ship it" }, "k-send-0001"), a);
	assert.equal(h.sent.length, before + 1, "one prompt, however often it is retried");
	await keyed("send", { text: "ship it" }, "k-send-0002");
	assert.equal(h.sent.length, before + 2, "a new key is a new action");

	const answer = h.ctx.ui.confirm("Deploy?", "");
	const prompt = await phone.waitFor((e) => e.type === "prompt" && e.prompt.title === "Deploy?");
	const first = await keyed("answer", { id: prompt.prompt.id, value: true }, "k-answer-01");
	assert.equal(await answer, true);
	assert.deepEqual(await keyed("answer", { id: prompt.prompt.id, value: true }, "k-answer-01"), first, "no 'already answered' for a retry");
	await assert.rejects(call("answer", { id: prompt.prompt.id, value: true }), /already answered/);
	await phone.waitFor((e) => e.type === "prompt_end");
	phone.events = [];
});

test("extension dialogs can be answered from the phone; the terminal dialog is dismissed", async () => {
	phone.events = [];
	const answer = h.ctx.ui.confirm("Allow rm -rf build?", "bash wants to run it");
	const prompt = await phone.waitFor((e) => e.type === "prompt");
	assert.equal(prompt.prompt.kind, "confirm");
	assert.equal(prompt.prompt.title, "Allow rm -rf build?");
	await phone.waitFor((e) => e.type === "info" && e.info.status === "waiting");
	const snap = await call("snapshot");
	assert.deepEqual(
		snap.prompts.map((p: any) => p.id),
		[prompt.prompt.id],
		"open prompts are part of the snapshot",
	);
	await assert.rejects(call("answer", { id: prompt.prompt.id, value: "yes" }), /yes or no/);
	await call("answer", { id: prompt.prompt.id, value: true });
	assert.equal(await answer, true);
	assert.equal(h.localDialogs.at(-1)!.aborted, true, "terminal dialog dismissed");
	assert.equal((await phone.waitFor((e) => e.type === "prompt_end")).by, "remote");
	await assert.rejects(call("answer", { id: prompt.prompt.id, value: false }), /already answered/);
});

test("answering in the terminal closes the phone's prompt; selects validate options", async () => {
	phone.events = [];
	const choice = h.ctx.ui.select("Pick", ["a", "b"]);
	const prompt = await phone.waitFor((e) => e.type === "prompt");
	assert.deepEqual(prompt.prompt.options, ["a", "b"]);
	await assert.rejects(call("answer", { id: prompt.prompt.id, value: "c" }), /not one of/);
	h.localDialogs.at(-1)!.resolve("b");
	assert.equal(await choice, "b");
	assert.equal((await phone.waitFor((e) => e.type === "prompt_end")).by, "terminal");
});

test("ask_user_question is a form on the phone: previews, checked answers, the terminal dialog not reported as terminal-only", async () => {
	phone.events = [];
	const ask = askUserQuestion(h.events);
	const questions = [
		{ header: "DB", question: "Which database?", options: [{ label: "Postgres", description: "a server", preview: "select 1;" }, { label: "SQLite", description: "a file" }] },
		{ header: "Extras", question: "What else?", multiSelect: true, options: [{ label: "Cache", description: "" }, { label: "Queue", description: "" }] },
	];
	await h.fire("tool_execution_start", { toolCallId: "ask1", toolName: "ask_user_question", args: { questions } });
	const q = ask.ask("ask1", questions);
	// The package's dialog is a custom TUI component; pi reports it right after the prompt event.
	await h.fire("ui_prompt_start", { reason: "ui_prompt", kind: "custom" });
	const { prompt } = await phone.waitFor((e) => e.type === "prompt");
	assert.equal(prompt.kind, "form");
	assert.equal(prompt.title, "2 questions: DB, Extras");
	assert.equal(prompt.questions[0].options[0].preview, "select 1;");
	await phone.waitFor((e) => e.type === "info" && e.info.status === "waiting");
	await assert.rejects(call("answer", { id: prompt.id, value: "yes" }), /expected answers/);
	await assert.rejects(call("answer", { id: prompt.id, value: { answers: [{ questionIndex: 0, optionIndexes: [0, 1] }, { questionIndex: 1, text: "x" }] } }), /takes one answer/);
	await call("answer", { id: prompt.id, value: { answers: [{ questionIndex: 0, optionIndexes: [1] }, { questionIndex: 1, optionIndexes: [0], text: "Mail" }], globalNote: "thanks" } });
	assert.deepEqual((await q.answered).answers, [{ questionIndex: 0, optionIndexes: [1] }, { questionIndex: 1, optionIndexes: [0], text: "Mail" }]);
	assert.equal((await phone.waitFor((e) => e.type === "prompt_end")).by, "remote");
	await h.fire("ui_prompt_end", { reason: "ui_prompt", kind: "custom" });
	await h.fire("tool_execution_end", { toolCallId: "ask1", toolName: "ask_user_question", isError: false });
	await phone.waitFor((e) => e.type === "info" && e.info.status !== "waiting");
	assert.equal(phone.events.filter((e) => e.type === "notice" && /in the terminal/.test(e.text)).length, 0, "no 'waiting in the terminal'");

	// Answered in the terminal: the form closes.
	phone.events = [];
	const q2 = ask.ask("ask2", questions.slice(0, 1));
	const p2 = await phone.waitFor((e) => e.type === "prompt");
	assert.equal(p2.prompt.title, "Which database?");
	q2.answerInTerminal();
	assert.equal((await phone.waitFor((e) => e.type === "prompt_end" && e.id === p2.prompt.id)).by, "terminal");
	await assert.rejects(call("answer", { id: p2.prompt.id, value: { cancel: true } }), /already answered/);

	// Other custom dialogs still mark the session as waiting in the terminal.
	phone.events = [];
	await h.fire("ui_prompt_start", { reason: "ui_prompt", kind: "custom", title: "Pick a color" });
	assert.match((await phone.waitFor((e) => e.type === "notice")).text, /Waiting for input in the terminal: Pick a color/);
	await h.fire("ui_prompt_end", { reason: "ui_prompt", kind: "custom", title: "Pick a color" });
});

test("voice: status by ear, spoken brief, and the agent knows its user is listening", async () => {
	assert.equal((await call("voiceStatus")).speech, "Pi is idle.");
	await h.fire("agent_start");
	await h.fire("tool_execution_start", { toolCallId: "v1", toolName: "bash", args: { command: "npm test -- auth" } });
	const status = await call("voiceStatus");
	assert.match(status.speech, /^Working for a few seconds, now running the tests\./);
	assert.doesNotMatch(status.speech, /npm|auth/, "no commands or names by voice");
	await h.fire("tool_execution_end", { toolCallId: "v1", toolName: "bash", isError: false });
	await h.fire("agent_settled", { aborted: false });

	// No model reachable in this fake host: the brief falls back to the local rules.
	const b = await call("brief", { mode: "eyes-busy" });
	assert.equal(b.speech, "Done.");
	assert.equal(b.by, "heuristic");
	assert.match(b.report, /REQUEST: fix the bug/);

	const voiceNote = async () => (await h.fire("before_agent_start", { systemPrompt: "BASE", prompt: "x" })).find((r) => r?.systemPrompt)?.systemPrompt;
	assert.equal(await voiceNote(), undefined, "no voice note while nobody listens");
	await call("voiceState", { on: true, mode: "eyes-busy" });
	const note = await voiceNote();
	assert.match(note, /^BASE\n\n# Voice session/);
	assert.match(note, /cannot look at a screen/);
	await call("voiceState", { on: false });
	assert.equal(await voiceNote(), undefined);
	await assert.rejects(call("voiceSession", { sdp: "nope" }), /bad offer/);
});

test("voice: long dictation as a draft is routed to the voice host, with a size limit per chunk", async () => {
	const s = await call("draftStart");
	assert.equal(typeof s.id, "string");
	assert.deepEqual([s.phase, s.isDraft, s.version, s.maxMs, s.warnMs], ["listening", false, 0, 600_000, 540_000]);
	// Over 4 MB of audio in one chunk is refused before any recognition.
	await assert.rejects(call("draftChunk", { id: s.id, seq: 0, audio: "A".repeat(6 * 1024 * 1024), mime: "audio/wav" }), /chunk too large/);
	await assert.rejects(call("draftChunk", { id: s.id, seq: 0 }), /no audio/);
	assert.equal((await call("draftState", { id: s.id, since: 0 })).id, s.id);
	await assert.rejects(call("draftEdit", { id: s.id, markdown: "- x" }), /still forming/);
	assert.deepEqual(await call("draftClose", { id: s.id, how: "discard" }), { ok: true, transcriptKept: false });
	await assert.rejects(call("draftFinish", { id: s.id }), /no longer open/);
});

test("terminal notifications are mirrored to the phone", async () => {
	phone.events = [];
	h.ctx.ui.notify("Build finished", "warning");
	const n = await phone.waitFor((e) => e.type === "notice");
	assert.deepEqual([n.text, n.level], ["Build finished", "warning"]);
});

test("/new in the terminal: the phone stays on this terminal and sees the next session", async () => {
	phone.events = [];
	await h.fire("session_shutdown", { reason: "new" });
	await new Promise((r) => setTimeout(r, 100));
	await h.fire("session_start", { reason: "new" });
	await until(() => h.statuses.at(-1)?.startsWith("/remote") === true && h.statuses.at(-1) !== "/remote connecting");
	await phone.waitFor((e) => e.type === "info" && e.agent === agent);
	await new Promise((r) => setTimeout(r, 300));
	assert.equal(phone.events.some((e) => e.type === "gone"), false);
	assert.equal((await phone.rpc("hub")).agents[0].agent, agent, "same terminal, same agent id");
});

test("session commands from the phone: /new runs through /remote, busy asks first, built-ins and commands never reach the model", async () => {
	const last = () => h.sent.at(-1);
	// Idle: /new (typed or from the menu) runs /remote new.
	assert.deepEqual(await call("send", { text: "/new" }), { ok: true, delivered: "command" });
	assert.deepEqual(last(), { content: "/remote new", options: { expandPromptTemplates: true } });
	await assert.rejects(call("send", { text: "/tree" }), /runs only in the terminal/);
	// Text that only starts with a slash is still a message.
	await call("send", { text: "/usr/bin is missing" });
	assert.equal(last().content, "/usr/bin is missing");
	h.setIdle(false);
	try {
		await assert.rejects(call("send", { text: "/new" }), /pi is working/);
		// A known command waits for idle instead of being steered in as text.
		assert.deepEqual(await call("send", { text: "/review src" }), { ok: true, delivered: "queuedCommand" });
		assert.notEqual(last().content, "/review src");
		assert.deepEqual(await call("session", { action: "new" }), { busy: true });
		const before = h.sent.length;
		assert.deepEqual(await call("session", { action: "new", abort: true }), { ok: true, queued: true });
		assert.deepEqual(h.sent[before], { abort: true }, "the run is stopped first");
		await new Promise((r) => setTimeout(r, 400));
		assert.equal(h.sent.length, before + 1, "nothing runs while pi is still busy");
	} finally {
		h.setIdle(true);
	}
	const queued = () => h.sent.filter((x) => x.content === "/review src" || x.content === "/remote new").map((x) => x.content);
	await until(() => queued().length === 3);
	assert.deepEqual(queued(), ["/remote new", "/review src", "/remote new"], "oldest first, each as a command, once pi is idle");
	assert.ok(h.sent.filter((x) => x.content === "/review src").every((x) => x.options.expandPromptTemplates && !x.options.deliverAs));
	// Fork: only from a user message of this branch.
	assert.deepEqual(await call("forkPoints"), [{ id: "e1", text: "fix the bug", ts: Date.parse("2026-10-09T10:00:00Z") }]);
	await call("session", { action: "fork", entryId: "e1" });
	assert.deepEqual(last(), { content: "/remote fork e1", options: { expandPromptTemplates: true } });
	await assert.rejects(call("session", { action: "fork", entryId: "e2" }), /not in this session/);
	await assert.rejects(call("session", { action: "resume", id: "nope" }), /no longer on this computer/);
});

test("resume from the phone lists this project's sessions by id and opens one by its file", async () => {
	const folder = join(dir, "sessions", "--work-project--");
	mkdirSync(folder, { recursive: true });
	const file = join(folder, "2026-10-09T09-00-00-000Z_old-session.jsonl");
	const lines = [
		{ type: "session", version: 3, id: "old-session", timestamp: "2026-10-09T09:00:00.000Z", cwd: "/work/project" },
		{ type: "message", id: "a1", parentId: null, timestamp: "2026-10-09T09:00:01.000Z", message: { role: "user", content: "write the release notes", timestamp: 1 } },
		{ type: "message", id: "a2", parentId: "a1", timestamp: "2026-10-09T09:00:02.000Z", message: { role: "assistant", content: [{ type: "text", text: "ok" }], timestamp: 2 } },
	];
	writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
	const list = await call("sessions");
	const hit = list.find((x: any) => x.id === "old-session");
	assert.ok(hit, JSON.stringify(list));
	assert.equal(hit.first, "write the release notes");
	assert.equal("path" in hit, false, "the phone never sees file paths");
	await call("session", { action: "resume", id: "old-session" });
	assert.deepEqual(h.sent.at(-1), { content: `/remote resume ${file}`, options: { expandPromptTemplates: true } });
});

test("/remote new | resume | fork wait for pi to settle, then switch", async () => {
	const calls: string[] = [];
	const cctx: any = {
		...h.ctx,
		waitForIdle: async () => calls.push("idle"),
		newSession: async () => (calls.push("new"), { cancelled: false }),
		switchSession: async (p: string) => (calls.push(`switch ${p}`), { cancelled: false }),
		fork: async (id: string) => (calls.push(`fork ${id}`), { cancelled: true }),
	};
	const remote = h.commands.get("remote");
	await remote.handler("new", cctx);
	await remote.handler("resume /tmp/a b.jsonl", cctx);
	await remote.handler("fork e1", cctx);
	assert.deepEqual(calls, ["idle", "new", "idle", "switch /tmp/a b.jsonl", "idle", "fork e1"]);
	assert.match(h.notes.at(-1)!, /cancelled the session switch/);
});

test("a shared session has send_file, and answers fileInfo from its project folder", async () => {
	assert.equal(h.tools.get("send_file")?.parameters.required[0], "path");
	const cwd = h.ctx.cwd;
	h.ctx.cwd = dir;
	try {
		writeFileSync(join(dir, "note.txt"), "hello");
		const info = await call("fileInfo", { path: "note.txt" });
		assert.deepEqual([info.name, info.size, info.outside], ["note.txt", 5, false]);
		assert.equal(Buffer.from((await call("fileChunk", { ...info, offset: 0 })).data, "base64").toString(), "hello");
	} finally {
		h.ctx.cwd = cwd;
	}
});
