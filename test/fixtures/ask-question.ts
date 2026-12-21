// A stand-in for @juicesharp/rpiv-ask-user-question's event contract (its events.ts): a questionnaire
// announces its questions, takes the first answer from outside, gives a verdict on every attempt, and
// says when its wait ends. Only the events, no terminal dialog.

export interface Bus {
	emit(channel: string, data: unknown): void;
	on(channel: string, handler: (data: unknown) => void): () => void;
}

export interface Questionnaire {
	/** The answer the questionnaire took, from the phone. */
	answered: Promise<any>;
	/** Answers it in the terminal instead: the wait ends. */
	answerInTerminal(): void;
}

export function askUserQuestion(events: Bus) {
	const open = new Map<string, { questions: any[]; settle: (a: any) => void }>();
	events.on("rpiv:ask-user:answer", (data: any) => {
		const reply = (ok: boolean, code?: string, reason?: string) =>
			events.emit("rpiv:ask-user:answer-result", { ok, code, reason, requestId: data?.requestId, toolCallId: data?.toolCallId });
		const q = open.get(data?.toolCallId);
		if (!q) return reply(false, "not_found", "no open questionnaire");
		if (!data.cancel && (!Array.isArray(data.answers) || data.answers.length !== q.questions.length)) return reply(false, "invalid_answer", "question 1: needs optionIndexes or text");
		open.delete(data.toolCallId);
		q.settle(data);
		reply(true);
		events.emit("rpiv:ask-user:blocked", { active: false, toolCallId: data.toolCallId });
	});
	return {
		ask(toolCallId: string, questions: any[]): Questionnaire {
			let settle!: (a: any) => void;
			const answered = new Promise<any>((r) => (settle = r));
			open.set(toolCallId, { questions, settle });
			events.emit("rpiv:ask-user:prompt", {
				toolCallId,
				questions: questions.map((q) => ({
					question: q.question,
					header: q.header,
					multiSelect: q.multiSelect ?? false,
					options: q.options.map((o: any) => ({ label: o.label, description: o.description, hasPreview: !!o.preview })),
				})),
			});
			events.emit("rpiv:ask-user:blocked", { active: true, toolCallId });
			return {
				answered,
				answerInTerminal() {
					open.delete(toolCallId);
					events.emit("rpiv:ask-user:blocked", { active: false, toolCallId });
				},
			};
		},
	};
}

/** pi's event bus as extensions see it (`pi.events`). */
export function eventBus(): Bus {
	const handlers = new Map<string, Set<(d: unknown) => void>>();
	return {
		emit: (c, d) => {
			for (const h of [...(handlers.get(c) ?? [])]) h(d);
		},
		on: (c, h) => {
			const set = handlers.get(c) ?? new Set();
			handlers.set(c, set);
			set.add(h);
			return () => set.delete(h);
		},
	};
}
