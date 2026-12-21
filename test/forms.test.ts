// ask_user_question as a phone form (src/forms.ts), against a stand-in for the package's event contract.

import assert from "node:assert/strict";
import { test } from "node:test";
import { checkFormAnswer, formQuestions, formTitle, previewsOf, registerForms } from "../src/forms.ts";
import type { Prompt } from "../src/protocol.ts";
import { askUserQuestion, eventBus } from "./fixtures/ask-question.ts";

const QUESTIONS = [
	{ header: "DB", question: "Which database?", options: [{ label: "Postgres", description: "a server", preview: "```sql\nselect 1;\r\n```" }, { label: "SQLite", description: "a file" }] },
	{ header: "Extras", question: "What else?", multiSelect: true, options: [{ label: "Cache", description: "" }, { label: "Queue", description: "" }] },
];

function setup(mode = "tui") {
	const events = eventBus();
	const pi: any = { events };
	const opened: { prompt: Prompt; answer: (v: unknown) => Promise<void> }[] = [];
	const closed: [string, string][] = [];
	let linked = true;
	const sink = { openPrompt: (prompt: Prompt, answer: (v: unknown) => Promise<void>) => opened.push({ prompt, answer }), closePrompt: (id: string, by: string) => closed.push([id, by]) };
	const forms = registerForms(pi, { sink: () => (linked ? sink : undefined), mode: () => mode });
	return { forms, ask: askUserQuestion(events), opened, closed, unlink: () => (linked = false) };
}

test("a questionnaire opens as a form with the call's previews; the phone's answer reaches it", async () => {
	const s = setup();
	s.forms.toolStart("t1", "ask_user_question", { questions: JSON.stringify(QUESTIONS) });
	const q = s.ask.ask("t1", QUESTIONS);
	assert.equal(s.opened.length, 1);
	const { prompt, answer } = s.opened[0];
	assert.equal(prompt.id, "t1");
	assert.equal(prompt.kind, "form");
	assert.equal(prompt.title, "2 questions: DB, Extras");
	assert.equal(prompt.questions![0].options[0].preview, "```sql\nselect 1;\n```");
	assert.equal(prompt.questions![0].options[1].preview, undefined);
	assert.equal(prompt.questions![1].multiSelect, true);

	await assert.rejects(answer({ answers: [{ questionIndex: 0, optionIndexes: [0] }] }), /answer “Extras” first/);
	await answer({ answers: [{ questionIndex: 0, text: "  DuckDB " , notes: " fast " }, { questionIndex: 1, optionIndexes: [1, 0] }], globalNote: "thanks", junk: 1 });
	const got = await q.answered;
	assert.deepEqual(
		{ answers: got.answers, globalNote: got.globalNote, junk: got.junk },
		{ answers: [{ questionIndex: 0, text: "  DuckDB ", notes: "fast" }, { questionIndex: 1, optionIndexes: [1, 0] }], globalNote: "thanks", junk: undefined },
	);
	assert.deepEqual(s.closed, [["t1", "remote"]], "closed once, by the phone");
	s.forms.toolEnd("t1");
	assert.equal(s.closed.length, 1);
});

test("answered in the terminal: the form closes; a late phone answer is refused", async () => {
	const s = setup();
	const q = s.ask.ask("t2", QUESTIONS.slice(0, 1));
	assert.equal(s.opened[0].prompt.title, "Which database?");
	q.answerInTerminal();
	assert.deepEqual(s.closed, [["t2", "terminal"]]);
	await assert.rejects(s.opened[0].answer({ cancel: true }), /already answered/);
});

test("declining sends cancel; the tool ending closes a form whose wait never reported its end", async () => {
	const s = setup();
	const q = s.ask.ask("t3", QUESTIONS);
	await s.opened[0].answer({ cancel: true, answers: [{ questionIndex: 9 }] });
	assert.equal((await q.answered).cancel, true);

	s.ask.ask("t4", QUESTIONS);
	s.forms.toolEnd("t4");
	assert.deepEqual(s.closed.at(-1), ["t4", "terminal"]);
});

test("no form in RPC mode (the package asks through select/input there) or without a phone link", () => {
	const rpc = setup("rpc");
	rpc.ask.ask("t5", QUESTIONS);
	assert.equal(rpc.opened.length, 0);
	const off = setup();
	off.unlink();
	off.ask.ask("t6", QUESTIONS);
	assert.equal(off.opened.length, 0);
});

test("questions, previews and answers are checked", () => {
	assert.equal(formQuestions([]), undefined);
	assert.equal(formQuestions([{ question: "x", options: [] }]), undefined);
	assert.deepEqual(formQuestions([{ question: "x", header: 3, options: [{ label: "a" }] }]), [
		{ header: "", question: "x", multiSelect: false, options: [{ label: "a", description: "" }] },
	]);
	assert.equal(previewsOf("{nope"), undefined);
	assert.equal(previewsOf({ questions: [{ options: [{ label: "a" }] }] }), undefined, "no previews at all");
	assert.deepEqual(previewsOf(JSON.stringify({ questions: [{ options: [{ preview: "p" }, {}] }] })), [["p", undefined]]);
	assert.equal(formTitle([{ header: "", question: "Why?", multiSelect: false, options: [] }]), "Why?");

	const qs = formQuestions(QUESTIONS)!;
	assert.throws(() => checkFormAnswer(qs, "yes"), /expected answers/);
	assert.throws(() => checkFormAnswer(qs, { answers: [{ questionIndex: 0, optionIndexes: [0] }, { questionIndex: 0, optionIndexes: [1] }] }), /don't fit/);
	assert.throws(() => checkFormAnswer(qs, { answers: [{ questionIndex: 0, optionIndexes: [0], text: "x" }, { questionIndex: 1, optionIndexes: [0] }] }), /takes one answer/);
	assert.throws(() => checkFormAnswer(qs, { answers: [{ questionIndex: 0, optionIndexes: [2] }, { questionIndex: 1, optionIndexes: [0] }] }), /not one of the options/);
	assert.throws(() => checkFormAnswer(qs, { answers: [{ questionIndex: 0, optionIndexes: [0] }, { questionIndex: 1, optionIndexes: [0, 0] }] }), /not one of the options/);
	assert.throws(() => checkFormAnswer(qs, { answers: [{ questionIndex: 0, text: "  " }, { questionIndex: 1, optionIndexes: [0] }] }), /answer “DB” first/);
	assert.deepEqual(checkFormAnswer(qs, { answers: [{ questionIndex: 1, optionIndexes: [0], text: "Mail" }, { questionIndex: 0, optionIndexes: [1], notes: "  " }] }), {
		answers: [{ questionIndex: 0, optionIndexes: [1] }, { questionIndex: 1, optionIndexes: [0], text: "Mail" }],
	});
});
