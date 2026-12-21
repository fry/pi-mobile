// ask_user_question on the phone, as a `form` prompt.
//
// The questionnaire of @juicesharp/rpiv-ask-user-question is a ctx.ui.custom() TUI component, and pi
// tells nothing about a custom dialog except that one is open. The package publishes a stable event
// contract for programs that answer it from outside (its events.ts), so this adapter speaks that:
//
//   rpiv:ask-user:prompt         the questions, before the dialog shows → open a form on the phone
//   rpiv:ask-user:answer         the phone's answer → the package closes its dialog with it
//   rpiv:ask-user:answer-result  the package's verdict on that answer → close the form, or tell the phone why not
//   rpiv:ask-user:blocked        `active: false` when the wait ends (answered in the terminal, cancelled)
//
// The first answer wins, the terminal's or the phone's. Previews are not in the prompt event; they come
// from the tool call's arguments. In RPC mode the package asks through select/input instead, which the
// bridge mirrors already, so forms open only in the terminal UI.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { randomId } from "./crypto.ts";
import type { FormAnswer, FormAnswerEntry, FormQuestion, Prompt } from "./protocol.ts";

export const ASK_EVENTS = {
	prompt: "rpiv:ask-user:prompt",
	blocked: "rpiv:ask-user:blocked",
	answer: "rpiv:ask-user:answer",
	result: "rpiv:ask-user:answer-result",
} as const;

const TOOL = "ask_user_question";
/** The package answers in the same tick; this only guards against a package that never does. */
const VERDICT_MS = 3000;
const MAX_TEXT = 10_000;
const MAX_PREVIEW = 4000;

/** Where forms go: the bridge, while it is linked to the hub. */
export interface FormSink {
	openPrompt(prompt: Prompt, answer: (value: unknown) => Promise<void>): void;
	closePrompt(id: string, by: "terminal" | "remote"): void;
}

interface Options {
	sink: () => FormSink | undefined;
	/** pi's mode (`ctx.mode`): forms open only in "tui". */
	mode: () => string | undefined;
}

export interface Forms {
	toolStart(id: string, name: string, args: unknown): void;
	toolEnd(id: string): void;
}

export function registerForms(pi: ExtensionAPI, opts: Options): Forms {
	/** Previews from each ask_user_question call's arguments, by tool call id. */
	const previews = new Map<string, (string | undefined)[][]>();
	/** Open forms: tool call id → where they were opened. */
	const open = new Map<string, FormSink>();

	const close = (id: string, by: "terminal" | "remote") => {
		const sink = open.get(id);
		if (!sink) return;
		open.delete(id);
		sink.closePrompt(id, by);
	};

	pi.events.on(ASK_EVENTS.prompt, (data: unknown) => {
		const d = data as { toolCallId?: unknown; questions?: unknown } | undefined;
		const id = typeof d?.toolCallId === "string" ? d.toolCallId : undefined;
		const sink = opts.sink();
		if (!id || !sink || opts.mode() !== "tui" || open.has(id)) return;
		const questions = formQuestions(d?.questions, previews.get(id));
		if (!questions) return;
		open.set(id, sink);
		sink.openPrompt({ id, kind: "form", title: formTitle(questions), questions }, async (value) => {
			// Closed as soon as the verdict says yes: the package's "wait ended" event follows right away.
			await sendAnswer(pi, id, checkFormAnswer(questions, value), () => close(id, "remote"));
		});
	});

	pi.events.on(ASK_EVENTS.blocked, (data: unknown) => {
		const d = data as { active?: unknown; toolCallId?: unknown } | undefined;
		if (d?.active === false && typeof d.toolCallId === "string") close(d.toolCallId, "terminal");
	});

	return {
		toolStart(id, name, args) {
			if (name !== TOOL) return;
			const p = previewsOf(args);
			if (p) previews.set(id, p);
		},
		toolEnd(id) {
			previews.delete(id);
			// A backstop: the questionnaire can end without a blocked event (it failed to load).
			close(id, "terminal");
		},
	};
}

/** Sends an answer and waits for the package's verdict; rejects with words for the phone. */
function sendAnswer(pi: ExtensionAPI, toolCallId: string, answer: FormAnswer, taken: () => void): Promise<void> {
	const requestId = randomId();
	return new Promise<void>((resolve, reject) => {
		let off = () => {};
		const timer = setTimeout(() => {
			off();
			reject(new Error("pi did not take the answer. Answer in the terminal."));
		}, VERDICT_MS);
		off = pi.events.on(ASK_EVENTS.result, (data: unknown) => {
			const v = data as { ok?: unknown; code?: unknown; reason?: unknown; requestId?: unknown } | undefined;
			if (v?.requestId !== requestId) return;
			off();
			clearTimeout(timer);
			if (v.ok === true) {
				taken();
				resolve();
			} else reject(new Error(verdictText(v.code, v.reason)));
		});
		pi.events.emit(ASK_EVENTS.answer, { ...answer, toolCallId, requestId });
	});
}

function verdictText(code: unknown, reason: unknown): string {
	if (code === "not_found") return "that question was already answered";
	if (code === "unsupported_host") return "answer this one in the terminal";
	return `pi did not take the answer${typeof reason === "string" && reason ? `: ${reason}` : ""}`;
}

/** The prompt's title: the question, or how many there are and what they are about. */
export function formTitle(questions: FormQuestion[]): string {
	if (questions.length === 1) return questions[0].question;
	return `${questions.length} questions: ${questions.map((q) => q.header || q.question).join(", ")}`;
}

const str = (v: unknown) => (typeof v === "string" ? v : "");
const clean = (s: string) => s.replace(/\r\n/g, "\n").replace(/\r/g, "");

/** The prompt event's questions with the call's previews, or undefined when they are not usable. */
export function formQuestions(raw: unknown, previews?: (string | undefined)[][]): FormQuestion[] | undefined {
	if (!Array.isArray(raw) || !raw.length) return undefined;
	const out: FormQuestion[] = [];
	for (const [qi, q] of raw.entries()) {
		if (!q || typeof q !== "object" || !Array.isArray(q.options) || !q.options.length) return undefined;
		const options = q.options.map((o: any, oi: number) => {
			const preview = previews?.[qi]?.[oi];
			return { label: str(o?.label), description: str(o?.description), ...(o?.hasPreview && preview ? { preview } : {}) };
		});
		out.push({ header: str(q.header), question: str(q.question), multiSelect: q.multiSelect === true, options });
	}
	return out;
}

/** Previews from ask_user_question's arguments, by question and option; the arguments may still be JSON text. */
export function previewsOf(args: unknown): (string | undefined)[][] | undefined {
	let a: any = args;
	try {
		if (typeof a === "string") a = JSON.parse(a);
		if (typeof a?.questions === "string") a = { questions: JSON.parse(a.questions) };
	} catch {
		return undefined;
	}
	if (!Array.isArray(a?.questions)) return undefined;
	const out = a.questions.map((q: any) =>
		Array.isArray(q?.options) ? q.options.map((o: any) => (typeof o?.preview === "string" && o.preview.trim() ? clean(o.preview).slice(0, MAX_PREVIEW) : undefined)) : [],
	);
	return out.some((q: unknown[]) => q.some(Boolean)) ? out : undefined;
}

/**
 * Checks a phone's answer against the questions and keeps only what the package reads: every question
 * answered, indexes in range and not repeated, a single-select with one option or text. Throws with words
 * for the phone. The package checks again; this catches a bad answer before it reaches pi.
 */
export function checkFormAnswer(questions: FormQuestion[], value: unknown): FormAnswer {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("expected answers");
	const v = value as Record<string, unknown>;
	const note = (x: unknown) => (typeof x === "string" && x.trim() ? x.trim().slice(0, MAX_TEXT) : undefined);
	const globalNote = note(v.globalNote);
	if (v.cancel === true) return { cancel: true, ...(globalNote ? { globalNote } : {}) };
	if (!Array.isArray(v.answers)) throw new Error("expected answers");
	const byIndex = new Map<number, any>();
	for (const e of v.answers) {
		const i = (e as any)?.questionIndex;
		if (!Number.isInteger(i) || i < 0 || i >= questions.length || byIndex.has(i)) throw new Error("answers don't fit the questions");
		byIndex.set(i, e);
	}
	const answers: FormAnswerEntry[] = questions.map((q, i) => {
		const e = byIndex.get(i);
		const name = q.header || `question ${i + 1}`;
		if (!e) throw new Error(`answer “${name}” first`);
		const picked: unknown[] = Array.isArray(e.optionIndexes) ? e.optionIndexes : [];
		if (!picked.every((n) => Number.isInteger(n) && (n as number) >= 0 && (n as number) < q.options.length) || new Set(picked).size !== picked.length)
			throw new Error(`“${name}”: not one of the options`);
		const text = typeof e.text === "string" && e.text.trim() ? e.text.slice(0, MAX_TEXT) : undefined;
		if (!picked.length && !text) throw new Error(`answer “${name}” first`);
		if (!q.multiSelect && picked.length + (text ? 1 : 0) > 1) throw new Error(`“${name}” takes one answer`);
		const notes = note(e.notes);
		return { questionIndex: i, ...(picked.length ? { optionIndexes: picked as number[] } : {}), ...(text ? { text } : {}), ...(notes ? { notes } : {}) };
	});
	return { answers, ...(globalNote ? { globalNote } : {}) };
}
