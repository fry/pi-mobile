// The bridge runs inside one pi session: it publishes the session's activity to the hub,
// serves snapshots, executes remote commands, and lets a phone answer extension dialogs.

import { basename } from "node:path";
import { type ExtensionAPI, type ExtensionContext, SessionManager } from "@earendil-works/pi-coding-agent";
import { randomId } from "./crypto.ts";
import { actionKey, Once } from "./once.ts";

/** Phone requests that change the session: run at most once per idempotency key. */
const ACTIONS = new Set(["send", "answer", "abort", "setModel", "setThinking", "compact", "spawn", "session"]);

/**
 * pi's own commands (docs/slash-commands.md). They run only from the terminal editor: sent as a message
 * they would reach the model as text. The phone gets `/new` (and the session menu) instead, the rest an error.
 */
const BUILTIN_COMMANDS = new Set([
	"settings", "model", "thinking", "scoped-models", "login", "logout", "llama", "new", "resume", "name", "session", "tree",
	"fork", "clone", "import", "copy", "export", "share", "bug", "trust", "mcp", "reload", "hotkeys", "changelog", "quit",
]);
/** How long a command from the phone may wait for pi to finish its run. */
const COMMAND_WAIT_MS = 5 * 60_000;
import { HubLink, type LinkState } from "./link.ts";
import {
	type AgentEvent,
	type AgentInfo,
	branchToItems,
	clip,
	contentText,
	findImage,
	findThinking,
	findToolOutput,
	type Item,
	leanItem,
	messageToItem,
	type Prompt,
	type Status,
	toolTitle,
} from "./protocol.ts";
import type { Config } from "./store.ts";
import { fileChunk, fileInfo } from "./files.ts";
import { inHerdr, spawnPi } from "./herdr.ts";
import type { VoiceHost } from "pi-speech/host";
import { countWord, describeActivity, firstSentences, speakable } from "pi-speech/speech";

const AGENT_KEY = Symbol.for("pi-mobile.agent");
const COUNTER_KEY = Symbol.for("pi-mobile.counter");
const BRIDGE_KEY = Symbol.for("pi-mobile.bridge");
const PATCHED = Symbol.for("pi-mobile.patched");
const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh"];

type G = typeof globalThis & { [AGENT_KEY]?: string; [BRIDGE_KEY]?: Bridge; [COUNTER_KEY]?: number };

/**
 * Per-process event counter, monotonic across bridges. A snapshot reports the last value, so a
 * phone merging a snapshot with live events drops exactly those already reflected in it.
 */
function eventCounter(next: boolean): number {
	const g = globalThis as G;
	g[COUNTER_KEY] = (g[COUNTER_KEY] ?? 0) + (next ? 1 : 0);
	return g[COUNTER_KEY];
}

/** Stable per process, so a phone keeps following this terminal across /new and /resume. */
export function agentId(): string {
	const g = globalThis as G;
	g[AGENT_KEY] ??= randomId(6);
	return g[AGENT_KEY];
}

function activeBridge(): Bridge | undefined {
	const b = (globalThis as G)[BRIDGE_KEY];
	return b?.isLinked ? b : undefined;
}

interface OpenPrompt {
	prompt: Prompt;
	/** Rejects when the answer is not taken (a form's answer is checked by the extension that asked). */
	answer: (value: unknown) => void | Promise<void>;
}

interface RunningTool {
	id: string;
	name: string;
	title: string;
	output: string;
	lastSent: number;
	timer?: NodeJS.Timeout;
}

export class Bridge {
	private link: HubLink;
	private ctx: ExtensionContext;
	private status: Status = "idle";
	private prompts = new Map<string, OpenPrompt>();
	private terminalPrompt = 0;
	/** Custom dialogs open while a form answers them on the phone (ask_user_question): not terminal-only. */
	private coveredCustom = 0;
	private streamKey?: string;
	private partial: unknown;
	private streamBuf = new Map<string, { i: number; kind: "text" | "thinking" | "tool"; delta: string; name?: string }>();
	private streamTimer?: NodeJS.Timeout;
	private tools = new Map<string, RunningTool>();
	private runStartedAt = 0;
	private infoTimer?: NodeJS.Timeout;
	private keyCounter = 0;
	private readonly pi: ExtensionAPI;
	voice?: VoiceHost;
	onState: (s: LinkState) => void = () => {};
	onMessage: (msg: any) => void = () => {};

	constructor(pi: ExtensionAPI, ctx: ExtensionContext, config: () => Config, secret: string) {
		this.pi = pi;
		this.ctx = ctx;
		this.link = new HubLink({
			config,
			secret,
			info: () => this.info(),
			onRequest: (m, p) => this.handle(m, p),
			onMessage: (msg) => this.onMessage(msg),
			onState: (s) => {
				if (s.kind === "linked" && this.presencePending) {
					this.presencePending = false;
					this.presence();
				}
				this.onState(s);
			},
		});
	}

	get isLinked(): boolean {
		return this.link.linked;
	}

	get linkState(): LinkState {
		return this.link.state;
	}

	hubRequest<T = any>(m: string, p?: unknown): Promise<T> {
		return this.link.request<T>(m, p);
	}

	start(): void {
		(globalThis as G)[BRIDGE_KEY] = this;
		patchUI(this.ctx);
		this.link.start();
	}

	/**
	 * `replacing`: pi is switching this terminal to another session (/new, /resume, /fork, /reload). The
	 * hub then waits for the next session's link instead of telling phones that this one is gone.
	 */
	stop(replacing = false): void {
		const g = globalThis as G;
		if (g[BRIDGE_KEY] === this) g[BRIDGE_KEY] = undefined;
		clearTimeout(this.streamTimer);
		clearTimeout(this.infoTimer);
		for (const t of this.tools.values()) clearTimeout(t.timer);
		clearInterval(this.waitTimer);
		this.waiting = [];
		this.link.stop(replacing ? { t: "replacing" } : undefined);
	}

	setContext(ctx: ExtensionContext): void {
		this.ctx = ctx;
		patchUI(ctx);
	}

	/** Asks the hub to notify subscribed phones, including locked ones. */
	private attention(event: string, body: string, urgent: boolean): void {
		const name = this.info().name;
		const short = name.length > 40 ? `${name.slice(0, 39)}…` : name;
		this.link.send({ t: "attention", title: `${short} ${event}`, body, urgent });
	}

	private lastPresence = 0;

	/** You typed in this terminal: the hub holds phone notifications while you are at the computer. */
	presence(): void {
		const now = Date.now();
		if (now - this.lastPresence < 15_000) return;
		// Not linked yet (startup, hub restart): send it as soon as the link is up.
		if (!this.link.linked) {
			this.presencePending = true;
			return;
		}
		this.lastPresence = now;
		this.link.send({ t: "presence" });
	}

	private presencePending = false;

	private emit(ev: AgentEvent): void {
		this.link.send({ t: "ev", ev: { ...ev, n: eventCounter(true) } });
	}

	// ── session info ───────────────────────────────────────────────────────────────

	info(): AgentInfo {
		const ctx = this.ctx;
		const sm = ctx.sessionManager;
		const model = ctx.model;
		let cost = 0;
		let firstUser = "";
		let last = "";
		try {
			for (const e of sm.getBranch() as any[]) {
				if (e.type !== "message") continue;
				if (e.message.role === "assistant") {
					cost += e.message.usage?.cost?.total ?? 0;
					const text = contentText(e.message.content).trim();
					if (text) last = text.split("\n")[0].slice(0, 120);
				} else if (!firstUser && e.message.role === "user") firstUser = contentText(e.message.content);
			}
		} catch {}
		const usage = safe(() => ctx.getContextUsage());
		return {
			agent: agentId(),
			pid: process.pid,
			sessionId: safe(() => sm.getSessionId()) ?? "",
			name: safe(() => this.pi.getSessionName()) || basename(ctx.cwd) || ctx.cwd,
			task: firstUser.split("\n")[0].slice(0, 100) || undefined,
			cwd: ctx.cwd,
			model: model ? { provider: model.provider, id: model.id, name: model.name, reasoning: !!model.reasoning } : undefined,
			thinking: safe(() => this.pi.getThinkingLevel()),
			status: this.prompts.size || this.terminalPrompt ? "waiting" : this.status,
			context: usage ? { tokens: usage.tokens, window: usage.contextWindow, percent: usage.percent } : undefined,
			cost: Math.round(cost * 10000) / 10000,
			queued: safe(() => ctx.hasPendingMessages()) ?? false,
			last,
			herdr: inHerdr() || undefined,
			spawn: process.env.PI_MOBILE_SPAWN || undefined,
			since: this.status === "working" && this.runStartedAt ? this.runStartedAt : undefined,
		};
	}

	/** Coalesces info updates: several pi events usually fire together. */
	pushInfo(): void {
		if (this.infoTimer) return;
		this.infoTimer = setTimeout(() => {
			this.infoTimer = undefined;
			this.emit({ type: "info", info: this.info() });
		}, 30);
	}

	reset(): void {
		this.streamKey = undefined;
		this.partial = undefined;
		this.tools.clear();
		this.emit({ type: "reset" });
		this.pushInfo();
	}

	// ── pi lifecycle → events ──────────────────────────────────────────────────────

	agentStart(): void {
		this.status = "working";
		this.runStartedAt = Date.now();
		this.pushInfo();
	}

	agentSettled(aborted: boolean): void {
		this.status = "idle";
		this.flushStream();
		this.pushInfo();
		const took = Date.now() - this.runStartedAt;
		if (!aborted && this.runStartedAt && took > 20_000) {
			const last = this.lastAssistantText();
			this.attention("finished", last || "pi is idle.", false);
		}
		this.runStartedAt = 0;
	}

	private lastAssistantText(): string {
		try {
			const branch = this.ctx.sessionManager.getBranch() as any[];
			for (let i = branch.length - 1; i >= 0; i--) {
				const m = branch[i].type === "message" ? branch[i].message : undefined;
				if (m?.role === "assistant") {
					const text = contentText(m.content).trim();
					if (text) return text.slice(0, 300);
				}
			}
		} catch {}
		return "";
	}

	messageStart(message: any): void {
		if (message?.role !== "assistant") return;
		this.streamKey = `s${Date.now().toString(36)}${++this.keyCounter}`;
		this.partial = message;
		this.emit({ type: "stream_start", key: this.streamKey, ts: Date.now() });
	}

	messageUpdate(message: any, ev: any): void {
		if (!this.streamKey) return;
		this.partial = message;
		const kind =
			ev?.type === "text_delta" ? "text" : ev?.type === "thinking_delta" ? "thinking" : ev?.type === "toolcall_delta" ? "tool" : undefined;
		if (!kind || typeof ev.delta !== "string") return;
		const k = `${ev.contentIndex}:${kind}`;
		const cur = this.streamBuf.get(k);
		if (cur) cur.delta += ev.delta;
		else {
			const block = message?.content?.[ev.contentIndex];
			this.streamBuf.set(k, { i: ev.contentIndex, kind, delta: ev.delta, name: kind === "tool" ? block?.name : undefined });
		}
		this.streamTimer ??= setTimeout(() => this.flushStream(), 60);
	}

	private flushStream(): void {
		clearTimeout(this.streamTimer);
		this.streamTimer = undefined;
		if (!this.streamKey) return this.streamBuf.clear();
		for (const b of this.streamBuf.values()) this.emit({ type: "stream", key: this.streamKey, ...b });
		this.streamBuf.clear();
	}

	messageEnd(message: any): void {
		if (message?.role === "assistant") {
			this.flushStream();
			const key = this.streamKey ?? `a${Date.now().toString(36)}${++this.keyCounter}`;
			const item = messageToItem(message, key);
			this.streamKey = undefined;
			this.partial = undefined;
			if (item) this.emit({ type: "item", item, replaces: key });
		} else {
			const item = messageToItem(message, `m${Date.now().toString(36)}${++this.keyCounter}`);
			if (item) this.emit({ type: "item", item });
		}
		if (message?.role === "user") this.pushInfo();
	}

	toolStart(id: string, name: string, args: unknown): void {
		const title = toolTitle(name, args);
		this.tools.set(id, { id, name, title, output: "", lastSent: 0 });
		this.emit({ type: "tool_start", id, name, title });
	}

	toolUpdate(id: string, partial: any): void {
		const t = this.tools.get(id);
		if (!t) return;
		t.output = clip(contentText(partial?.content), 4000).text;
		if (t.timer) return;
		const wait = Math.max(0, 250 - (Date.now() - t.lastSent));
		t.timer = setTimeout(() => {
			t.timer = undefined;
			t.lastSent = Date.now();
			if (this.tools.has(id)) this.emit({ type: "tool_update", id, output: t.output });
		}, wait);
	}

	toolEnd(id: string, isError: boolean): void {
		const t = this.tools.get(id);
		if (t) clearTimeout(t.timer);
		this.tools.delete(id);
		this.emit({ type: "tool_end", id, isError });
	}

	terminalPromptChanged(delta: 1 | -1, kind: string, title?: string): void {
		// select/confirm/input are mirrored as answerable prompts; others only mark the session as waiting.
		if (kind === "select" || kind === "confirm" || kind === "input") return;
		// ask_user_question's dialog is a custom one; its form opens on the phone just before it shows.
		if (kind === "custom" && delta > 0 && [...this.prompts.values()].some((o) => o.prompt.kind === "form")) {
			this.coveredCustom++;
			return;
		}
		if (kind === "custom" && delta < 0 && this.coveredCustom > 0) {
			this.coveredCustom--;
			return;
		}
		this.terminalPrompt = Math.max(0, this.terminalPrompt + delta);
		if (delta > 0) {
			this.emit({ type: "notice", level: "warning", text: `Waiting for input in the terminal${title ? `: ${title}` : ""}` });
			this.attention("needs you", title ? `In the terminal: ${title}` : "Input needed in the terminal", true);
		}
		this.pushInfo();
	}

	mirrorNotice(text: string, level: "info" | "warning" | "error"): void {
		this.emit({ type: "notice", level, text });
	}

	// ── remote dialogs ─────────────────────────────────────────────────────────────

	openPrompt(prompt: Prompt, answer: (value: unknown) => void | Promise<void>): void {
		this.prompts.set(prompt.id, { prompt, answer });
		this.emit({ type: "prompt", prompt });
		this.attention("asks", prompt.title, true);
		this.pushInfo();
	}

	closePrompt(id: string, by: "terminal" | "remote" | "timeout", value?: unknown): void {
		if (!this.prompts.delete(id)) return;
		this.emit({ type: "prompt_end", id, by, value });
		this.pushInfo();
	}

	private async answer(id: string, value: unknown): Promise<{ ok: true }> {
		const open = this.prompts.get(id);
		if (!open) throw new Error("that question was already answered");
		const p = open.prompt;
		if (p.kind === "select" && value !== undefined && !(typeof value === "string" && p.options?.includes(value)))
			throw new Error("not one of the options");
		if (p.kind === "confirm" && typeof value !== "boolean") throw new Error("expected yes or no");
		if (p.kind === "input" && value !== undefined && typeof value !== "string") throw new Error("expected text");
		if (p.kind === "form" && (typeof value !== "object" || value === null)) throw new Error("expected answers");
		await open.answer(value);
		return { ok: true };
	}

	// ── remote requests ────────────────────────────────────────────────────────────

	private async handle(m: string, p: any): Promise<unknown> {
		const device = p?._device as { id: string; name: string } | undefined;
		const k = actionKey(p?._k);
		// A repeated phone action (same key) runs once; repeats get the first outcome (issue #1).
		if (k && device && ACTIONS.has(m)) return this.once.run(`${device.id}:${m}:${k}`, () => this.dispatch(m, p, device));
		return this.dispatch(m, p, device);
	}

	private readonly once = new Once();

	/** Commands from the phone waiting for pi to be idle: a command can't be steered into a run. */
	private waiting: { text: string; until: number }[] = [];
	private waitTimer?: NodeJS.Timeout;

	/** Runs `text` as a command (extension, template, skill) once pi is idle, oldest first. */
	private runWhenIdle(text: string): void {
		this.waiting.push({ text, until: Date.now() + COMMAND_WAIT_MS });
		if (this.waitTimer) return;
		this.waitTimer = setInterval(() => {
			const now = Date.now();
			for (const w of this.waiting.filter((x) => x.until < now)) this.emit({ type: "notice", level: "warning", text: `Dropped ${w.text.split(/\s/)[0]}: pi was still working` });
			this.waiting = this.waiting.filter((x) => x.until >= now);
			if (this.waiting.length && this.ctx.isIdle()) this.pi.sendUserMessage(this.waiting.shift()!.text, { expandPromptTemplates: true });
			if (!this.waiting.length) {
				clearInterval(this.waitTimer);
				this.waitTimer = undefined;
			}
		}, 300);
		this.waitTimer.unref();
	}

	private async dispatch(m: string, p: any, device: { id: string; name: string } | undefined): Promise<unknown> {
		switch (m) {
			case "snapshot": {
				// `limit: 0` (voice mode: only info and prompts) means no items, not the default.
				const limit = p.limit === undefined ? 120 : Math.max(0, Number(p.limit) || 0);
				return this.snapshot(limit, p.before === undefined ? undefined : Number(p.before), p.lean === true);
			}
			case "thinking":
				return { text: findThinking(this.ctx.sessionManager.getBranch(), String(p.id), Number(p.j) || 0) ?? "" };
			case "toolOutput":
				return { output: findToolOutput(this.ctx.sessionManager.getBranch(), String(p.id)) ?? "" };
			case "image": {
				const ts = typeof p.ts === "number" ? p.ts : undefined;
				const img = findImage(this.ctx.sessionManager.getBranch(), String(p.id), Number(p.i) || 0, ts);
				if (!img) throw new Error("that image is no longer in this session");
				return img;
			}
			case "fileInfo":
				return fileInfo(p.path, this.ctx.cwd);
			// The hub asks for this one (`/api/file`) and sends the bytes on to the phone as they are.
			case "fileChunk":
				return { data: (await fileChunk(p)).toString("base64") };
			case "send":
				return this.send(p, device?.name ?? "remote");
			case "session":
				return this.session(p);
			case "sessions":
				return this.sessions();
			case "forkPoints":
				return this.forkPoints();
			case "abort":
				this.ctx.abort();
				return { ok: true };
			case "answer":
				return this.answer(String(p.id), p.value);
			case "models":
				return this.models();
			case "setModel": {
				const model = this.ctx.modelRegistry.find(String(p.provider), String(p.id));
				if (!model) throw new Error("unknown model");
				if (!(await this.pi.setModel(model))) throw new Error(`no credentials for ${model.provider}`);
				this.pushInfo();
				return { ok: true };
			}
			case "setThinking":
				if (!THINKING_LEVELS.includes(String(p.level))) throw new Error("unknown thinking level");
				this.pi.setThinkingLevel(p.level);
				this.pushInfo();
				return { ok: true, level: this.pi.getThinkingLevel() };
			case "compact":
				this.ctx.compact(p.instructions ? { customInstructions: String(p.instructions) } : undefined);
				return { ok: true };
			case "spawn":
				return spawnPi({ cwd: String(p.cwd ?? ""), prompt: typeof p.prompt === "string" ? p.prompt : undefined, spawnId: String(p.spawnId ?? "") });
			case "commands":
				return this.pi
					.getCommands()
					.map((c: any) => ({ name: c.name, description: c.description ?? "", source: c.source ?? "" }))
					.concat([{ name: "compact", description: "Compact the conversation context", source: "remote" }]);
			case "voiceStatus":
				return this.voiceStatus();
			case "transcribe":
			case "distill":
			case "brief":
			case "details":
			case "voiceSession":
			case "speak":
			case "voices":
			case "learn":
			case "voiceState":
			case "draftStart":
			case "draftChunk":
			case "draftState":
			case "draftFinish":
			case "draftEdit":
			case "draftClose": {
				const v = this.voice;
				if (!v) throw new Error("voice is not available in this pi");
				if (m === "transcribe") return v.transcribe(p);
				// Long dictation as a draft: chunks of the recording (each at most MAX_CHUNK, checked by the host).
				if (m === "draftStart") return v.drafts.start(p);
				if (m === "draftChunk") return v.drafts.chunk(p);
				if (m === "draftState") return v.drafts.state(p);
				if (m === "draftFinish") return v.drafts.finish(p);
				if (m === "draftEdit") return v.drafts.edit(p);
				if (m === "draftClose") return v.drafts.close(p);
				if (m === "distill") return v.distill(p);
				if (m === "brief") return v.brief(p);
				if (m === "details") return v.details(p);
				if (m === "voiceSession") return v.voiceSession(p);
				if (m === "speak") return v.speak(p);
				if (m === "voices") return v.voices();
				if (m === "learn") return v.learn(p);
				return v.setListening(p);
			}
			default:
				throw new Error(`unknown request ${m}`);
		}
	}

	/** "What is it doing?" in one spoken sentence, from local state: no model, instant. */
	voiceStatus() {
		const info = this.info();
		const prompts = [...this.prompts.values()].map((o) => o.prompt);
		const tools = [...this.tools.values()];
		const elapsed = this.runStartedAt ? Date.now() - this.runStartedAt : 0;
		let speech: string;
		if (prompts.length) speech = `Pi is waiting for your answer: ${prompts[0].title}`;
		else if (this.terminalPrompt) speech = "Pi is waiting for input in the terminal.";
		else if (info.status === "working") {
			const mins = Math.round(elapsed / 60_000);
			const took = mins >= 1 ? `for ${mins === 1 ? "a minute" : countWord(mins, "minute")}` : "for a few seconds";
			const last = tools[tools.length - 1];
			const now = last ? `, now ${describeActivity(last.name, last.title)}` : "";
			// What pi last said it is doing tells more than which tool is running.
			const said = firstSentences(speakable(this.narration()), 1);
			speech = `Working ${took}${now}.${said && said.split(" ").length <= 30 ? ` It last said: ${said}` : ""}`;
		} else speech = "Pi is idle.";
		return {
			speech,
			status: info.status,
			elapsedMs: elapsed,
			tools: tools.map((t) => ({ name: t.name, title: t.title })),
			prompts,
			queued: info.queued,
			name: info.name,
		};
	}

	/** The latest thing pi wrote in this run (streaming text first), for status by voice. */
	private narration(): string {
		const partial = contentText((this.partial as any)?.content).trim();
		if (partial) return partial.split("\n").filter(Boolean).pop() ?? "";
		const last = this.lastAssistantText();
		return last.split("\n").filter(Boolean).pop() ?? "";
	}

	/** `lean`: thinking text and long tool output stay on the computer until the phone asks (`thinking`, `toolOutput`). */
	snapshot(limit: number, before?: number, lean = false) {
		const items = branchToItems(this.ctx.sessionManager.getBranch());
		const end = before === undefined ? items.length : Math.max(0, Math.min(before, items.length));
		const start = Math.max(0, end - limit);
		const streaming = this.streamKey && this.partial ? messageToItem(this.partial, this.streamKey) : undefined;
		const page = items.slice(start, end);
		return {
			n: eventCounter(false),
			info: this.info(),
			items: lean ? page.map(leanItem) : page,
			start,
			total: items.length,
			streaming,
			tools: [...this.tools.values()].map((t) => ({ id: t.id, name: t.name, title: t.title, output: t.output })),
			prompts: [...this.prompts.values()].map((o) => o.prompt),
		};
	}

	/**
	 * Replaces the session in this terminal, as /new, /resume and /fork do there: through `/remote new |
	 * resume | fork`, since only a command handler may switch sessions. While pi works the phone first hears
	 * `busy`; with `abort` the run stops and the switch follows once pi is idle.
	 */
	private async session(p: any): Promise<{ ok: true; queued?: boolean } | { busy: true }> {
		let cmd: string;
		if (p.action === "new") cmd = "/remote new";
		else if (p.action === "resume") {
			// Only a session of this project, by id: the phone never names a file.
			const hit = (await this.listSessions()).find((s) => s.id === String(p.id ?? ""));
			if (!hit) throw new Error("that session is no longer on this computer");
			cmd = `/remote resume ${hit.path}`;
		} else if (p.action === "fork") {
			const id = String(p.entryId ?? "");
			if (!this.forkPoints().some((f) => f.id === id)) throw new Error("that message is not in this session");
			cmd = `/remote fork ${id}`;
		} else throw new Error("unknown session action");
		if (this.ctx.isIdle()) {
			this.pi.sendUserMessage(cmd, { expandPromptTemplates: true });
			return { ok: true };
		}
		if (p.abort !== true) return { busy: true };
		this.ctx.abort();
		this.runWhenIdle(cmd);
		return { ok: true, queued: true };
	}

	private listSessions() {
		return SessionManager.list(this.ctx.cwd, safe(() => this.ctx.sessionManager.getSessionDir()));
	}

	/** This project's sessions, newest first, for the phone's Resume list. */
	private async sessions() {
		const current = safe(() => this.ctx.sessionManager.getSessionFile());
		const list = await this.listSessions();
		return list
			.sort((a, b) => +b.modified - +a.modified)
			.slice(0, 50)
			.map((s) => ({
				id: s.id,
				name: s.name,
				first: (s.firstMessage ?? "").split("\n")[0].slice(0, 200),
				modified: +s.modified,
				count: s.messageCount,
				current: s.path === current,
			}));
	}

	/** The user messages on this branch, newest first: where /fork can start a new session. */
	private forkPoints(): { id: string; text: string; ts: number }[] {
		const out: { id: string; text: string; ts: number }[] = [];
		for (const e of this.ctx.sessionManager.getBranch() as any[]) {
			if (e?.type !== "message" || e.message?.role !== "user") continue;
			const text = contentText(e.message.content).trim();
			if (text) out.push({ id: e.id, text: text.split("\n")[0].slice(0, 200), ts: Date.parse(e.timestamp) || 0 });
		}
		return out.reverse();
	}

	private send(p: any, from: string): { ok: true; delivered: "prompt" | "steer" | "followUp" | "command" | "queuedCommand" } {
		const text = typeof p.text === "string" ? p.text : "";
		const images = Array.isArray(p.images)
			? p.images
					.filter((i: any) => typeof i?.data === "string" && /^image\/(png|jpeg|gif|webp)$/.test(i?.mimeType))
					.map((i: any) => ({ type: "image" as const, data: i.data, mimeType: i.mimeType }))
			: [];
		if (!text.trim() && !images.length) throw new Error("empty message");
		const compact = /^\/compact(?:\s+([\s\S]*))?$/.exec(text.trim());
		if (compact && !images.length) {
			this.ctx.compact(compact[1] ? { customInstructions: compact[1] } : undefined);
			return { ok: true, delivered: "command" };
		}
		const slash = images.length ? null : /^\/(\S+)/.exec(text.trim());
		if (slash && BUILTIN_COMMANDS.has(slash[1])) {
			if (slash[1] !== "new") throw new Error(`/${slash[1]} runs only in the terminal`);
			if (!this.ctx.isIdle()) throw new Error("pi is working: stop it first, then send /new");
			this.pi.sendUserMessage("/remote new", { expandPromptTemplates: true });
			return { ok: true, delivered: "command" };
		}
		// A command pi knows can't be steered into a run (it would reach the model as text): it waits for idle.
		const known = slash && this.pi.getCommands().some((c: any) => c.name === slash[1]);
		if (known && !this.ctx.isIdle()) {
			this.runWhenIdle(text.trim());
			return { ok: true, delivered: "queuedCommand" };
		}
		const content = images.length ? [{ type: "text" as const, text }, ...images] : text;
		const snippet = text.trim().split("\n")[0].slice(0, 60) || `${images.length} image(s)`;
		originalNotify(this.ctx)?.(`From ${from}: ${snippet}`, "info");
		if (this.ctx.isIdle()) {
			this.pi.sendUserMessage(content, { expandPromptTemplates: true });
			return { ok: true, delivered: "prompt" };
		}
		const deliverAs = p.mode === "followUp" ? "followUp" : "steer";
		this.pi.sendUserMessage(content, { deliverAs, expandPromptTemplates: true });
		this.pushInfo();
		return { ok: true, delivered: deliverAs };
	}

	private models() {
		const scoped = this.ctx.scopedModels?.map((s: any) => s.model).filter(Boolean) ?? [];
		const list = scoped.length ? scoped : safe(() => this.ctx.modelRegistry.getAvailable()) ?? [];
		return {
			current: this.ctx.model ? { provider: this.ctx.model.provider, id: this.ctx.model.id } : undefined,
			thinking: safe(() => this.pi.getThinkingLevel()),
			levels: THINKING_LEVELS,
			models: list.map((m: any) => ({ provider: m.provider, id: m.id, name: m.name ?? m.id, reasoning: !!m.reasoning })),
		};
	}
}

function safe<T>(fn: () => T): T | undefined {
	try {
		return fn();
	} catch {
		return undefined;
	}
}

// ── dialog bridging ──────────────────────────────────────────────────────────────
//
// ctx.ui is one object shared by every extension in the runtime, so wrapping its dialog methods
// lets a phone answer any extension's select/confirm/input (permission gates included).
// The terminal dialog stays open; whichever side answers first wins and the other is dismissed.

type UI = ExtensionContext["ui"] & { [PATCHED]?: Record<string, (...a: any[]) => any> };

function originalNotify(ctx: ExtensionContext): ((m: string, t?: "info" | "warning" | "error") => void) | undefined {
	const ui = ctx.ui as UI;
	const orig = ui[PATCHED]?.notify;
	return orig ? (m, t) => orig.call(ui, m, t) : (m, t) => ui.notify(m, t);
}

function patchUI(ctx: ExtensionContext): void {
	if (!ctx.hasUI) return;
	const ui = ctx.ui as UI;
	if (ui[PATCHED]) return;
	const orig = { select: ui.select, confirm: ui.confirm, input: ui.input, notify: ui.notify };
	ui[PATCHED] = orig;

	ui.select = (title, options, opts) =>
		race({ kind: "select", title, options: [...options] }, (signal) => orig.select.call(ui, title, options, { ...opts, signal }), opts);
	ui.confirm = (title, message, opts) =>
		race({ kind: "confirm", title, message }, (signal) => orig.confirm.call(ui, title, message, { ...opts, signal }), opts);
	ui.input = (title, placeholder, opts) =>
		race({ kind: "input", title, placeholder }, (signal) => orig.input.call(ui, title, placeholder, { ...opts, signal }), opts);
	ui.notify = (message, type) => {
		orig.notify.call(ui, message, type);
		activeBridge()?.mirrorNotice(String(message), type ?? "info");
	};
}

async function race<T>(
	spec: Omit<Prompt, "id">,
	local: (signal: AbortSignal | undefined) => Promise<T>,
	opts: { signal?: AbortSignal; timeout?: number } | undefined,
): Promise<T> {
	const bridge = activeBridge();
	if (!bridge || opts?.signal?.aborted) return local(opts?.signal);
	const ctrl = new AbortController();
	const signal = opts?.signal ? AbortSignal.any([opts.signal, ctrl.signal]) : ctrl.signal;
	const id = randomId();
	let remote!: (v: unknown) => void;
	const remoteAnswer = new Promise<{ by: "remote"; v: T }>((resolve) => {
		remote = (v) => resolve({ by: "remote", v: v as T });
	});
	bridge.openPrompt({ id, ...spec, ...(opts?.timeout ? { expiresAt: Date.now() + opts.timeout } : {}) }, remote);
	try {
		const terminal = local(signal).then((v) => ({ by: "terminal" as const, v }));
		terminal.catch(() => {}); // a dialog dismissed after the phone answered may reject; nobody awaits it then
		const winner = await Promise.race([terminal, remoteAnswer]);
		if (winner.by === "remote") ctrl.abort();
		bridge.closePrompt(id, winner.by, winner.v);
		return winner.v;
	} catch (e) {
		bridge.closePrompt(id, "terminal");
		throw e;
	}
}
