// Which words of a transcript open a file (web/files-core.js), loaded the way the browser loads it.

import assert from "node:assert/strict";
import { test } from "node:test";

const script = "../web/files-core.js";
await import(script);
const { isPath, linkPath, linkProse, toolPaths, previewOf, sizeText, typeText } = (globalThis as any).PiFilesCore;

test("inline code that names a file is a path", () => {
	for (const p of ["src/calc.py", "calc.py", "src/calc.py:12", "a/b.ts:12:3", "a.ts#L12", "./out.png", "../x/y.pdf", "~/notes.md", "/tmp/My Report.pdf", "file:///tmp/a.txt", "Makefile", "docs/LICENSE", ".gitignore", ".env", "a/b.kicad_pcb", "board.kicad_pcb", "app.test.ts", "@types.d.ts".slice(1)])
		assert.equal(isPath(p), true, p);
});

test("code, commands, addresses and folders are not", () => {
	for (const p of ["user.name", "foo.bar()", "cat notes.md", "npm test", "https://x.com/a.html", "and/or", "src/", "*.ts", "a => b.c", "1.2.3", "v1.2/3.4", "application/json", "@scope/pkg", "--out=a.txt", "$HOME/a.txt", "README", "", ".", "..", "/", "x\ny.txt", "Array.from", "a;b.sh"])
		assert.equal(isPath(p), false, p);
});

test("Markdown links to files", () => {
	assert.equal(linkPath("notes.md"), "notes.md");
	assert.equal(linkPath("./my%20file.txt"), "./my file.txt");
	assert.equal(linkPath("<out/a b.pdf>"), "out/a b.pdf");
	assert.equal(linkPath("/tmp/data"), "/tmp/data");
	assert.equal(linkPath("100%.txt"), "100%.txt");
	for (const h of ["https://a.b/c.txt", "mailto:a@b.co", "javascript:alert(1)", "data:text/html,x", "#top", "docs/", "", "x", 'a".txt']) assert.equal(linkPath(h), null, h);
});

test("paths in prose link without the punctuation around them", () => {
	const link = (p: string) => `[${p}]`;
	assert.equal(linkProse("Wrote /tmp/out/report.pdf.", link), "Wrote [/tmp/out/report.pdf].");
	assert.equal(linkProse("(see ~/x.md) and ./a.png, ok", link), "(see [~/x.md]) and [./a.png], ok");
	for (const same of ["GET /api/users now", "https://x.com/tmp/a.html", "either/or a/b.txt", "1 / 2"]) assert.equal(linkProse(same, link), same);
});

test("a step's files come from its title", () => {
	assert.deepEqual(toolPaths("read", "src/a, b.ts"), ["src/a, b.ts"]);
	assert.deepEqual(toolPaths("edit", "a.ts, b.ts"), ["a.ts", "b.ts"]);
	assert.deepEqual(toolPaths("bash", "cat a.ts"), []);
	assert.deepEqual(toolPaths("edit", "x".repeat(200)), []);
	assert.deepEqual(toolPaths("read", ""), []);
});

test("a page from disk is shown as text, never as a page", () => {
	assert.equal(previewOf({ mime: "text/html", name: "a.html", text: true }), "text");
	assert.equal(previewOf({ mime: "image/svg+xml", name: "a.svg", text: true }), "image");
	assert.equal(previewOf({ mime: "text/markdown", name: "a.md", text: true }), "markdown");
	assert.equal(previewOf({ mime: "text/markdown", name: "a.md", text: false }), "none");
	assert.equal(previewOf({ mime: "application/pdf", name: "a.pdf", text: false }), "none");
	assert.equal(sizeText(100_000_000), "100 MB");
	assert.equal(typeText("a.tar.gz"), "GZ");
	assert.equal(typeText("Makefile"), "File");
});
