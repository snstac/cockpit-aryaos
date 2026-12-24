// Offline tests for the support bundle card in aryaos.js, run in a Node VM. The
// bundle names and bytes are invented. Cockpit, Blob, URL and the download link
// are fakes, so no log is gathered and no archive is made or read.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const SOURCE_PATH = process.env.ARYAOS_JS || path.join(__dirname, "..", "aryaos.js");
const SOURCE = fs.readFileSync(SOURCE_PATH, "utf8");
const PAGE = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");

const GENERATE = ["spawn", ["/usr/local/sbin/aryaos-support-bundle"], { superuser: "require", err: "message" }];
const STATE = ["read", "/var/lib/aryaos/support-bundle.json", { superuser: "try", syntax: "JSON" }];
const BUNDLE = { path: "/synthetic/folder/synthetic-support.tar.gz", size: 1536, generated_at: "2031-01-01T00:00Z" };
const DOWNLOAD = ["read", BUNDLE.path, { superuser: "require", binary: true, max_read_size: 268435456 }];

const settle = () => new Promise((resolve) => setImmediate(resolve));

function load() {
    const start = SOURCE.indexOf("/* --- Support bundle card --- */");
    const end = SOURCE.indexOf("/* --- Backup & restore card --- */");
    const status = SOURCE.slice(SOURCE.indexOf("function setStatus"), SOURCE.indexOf("/* --- KEY=VALUE"));
    assert.ok(start !== -1 && end > start && status, "section markers are present");

    const elements = new Map();
    const calls = [];
    const pending = [];
    const browser = []; // what the page asked the browser to do, in order
    const timers = [];
    let context;
    const ask = (kind, target, options) => {
        const plain = { ...options };
        if (plain.syntax === vm.runInContext("JSON", context)) plain.syntax = "JSON";
        calls.push([kind, typeof target === "string" ? target : Array.from(target), plain]);
        return new Promise((resolve, reject) => pending.push({ resolve, reject }));
    };
    context = vm.createContext({
        $(id) {
            assert.ok(PAGE.includes(`id="${id}"`), `index.html has an element with id ${id}`);
            if (!elements.has(id))
                elements.set(id, { textContent: "", className: "", disabled: false, hidden: true });
            return elements.get(id);
        },
        cockpit: {
            spawn: (argv, options) => ask("spawn", argv, options),
            file: (name, options) => ({ read: () => ask("read", name, options) }),
        },
        Blob: class {
            constructor(parts, options) { this.parts = Array.from(parts); this.type = options.type; }
        },
        URL: {
            createObjectURL(blob) { browser.push(["create", blob.parts, blob.type]); return "blob:synthetic"; },
            revokeObjectURL: (url) => browser.push(["revoke", url]),
        },
        document: {
            createElement(tag) {
                const link = {
                    tag,
                    click: () => browser.push(["click", tag, link.href, link.download]),
                    remove: () => browser.push(["remove"]),
                };
                return link;
            },
            body: { appendChild: (link) => browser.push(["append", link.tag]) },
        },
        setTimeout: (fn, ms) => timers.push([fn, ms]),
    });
    vm.runInContext(status + SOURCE.slice(start, end), context, { filename: SOURCE_PATH });
    const field = context.$;
    return {
        context,
        calls,
        browser,
        timers,
        button: field("btn-support-generate"),
        status: () => [field("support-status").textContent, field("support-status").className],
        last: () => [field("support-last").textContent, field("btn-support-download").hidden],
        async answer(value) {
            assert.equal(pending.length, 1, "exactly one step waits for an answer");
            const { resolve, reject } = pending.shift();
            if (value instanceof Error) reject(value);
            else resolve(value);
            await settle();
        },
    };
}

const READY = ["Last bundle: synthetic-support.tar.gz (2 kB, 2031-01-01T00:00Z)", false];

test("sizes are shown in bytes, kB or MB", () => {
    const { fmtSize } = load().context;
    for (const [bytes, text] of [
        [undefined, ""], [null, ""], ["", ""],
        [0, "0 B"], [1, "1 B"], [1023, "1023 B"],
        [1024, "1 kB"], [10240, "10 kB"], [1047552, "1023 kB"],
        [1048576, "1.0 MB"], [1572864, "1.5 MB"], [268435456, "256.0 MB"],
    ])
        assert.equal(fmtSize(bytes), text, String(bytes));
});

test("a ready bundle is described and can be downloaded", () => {
    const card = load();
    card.context.renderSupportState(BUNDLE);
    assert.deepEqual(card.last(), READY);
    card.context.renderSupportState({ path: "synthetic-bare.tar.gz" });
    assert.deepEqual(card.last(), ["Last bundle: synthetic-bare.tar.gz (, )", false]);
});

test("without a bundle there is nothing to show or download", async () => {
    const card = load();
    card.context.downloadSupportBundle();
    for (const state of [null, undefined, {}, { size: 5 }, { path: "" }]) {
        card.context.renderSupportState(BUNDLE);
        card.context.renderSupportState(state);
        assert.deepEqual(card.last(), ["", true]);
        card.context.downloadSupportBundle();
        await settle();
    }
    assert.deepEqual([card.calls, card.browser], [[], []], "the old path is forgotten");
    assert.deepEqual(card.status(), ["", ""]);
});

test("the stored state is read, and an unreadable one hides the download", async () => {
    const card = load();
    card.context.refreshSupportState();
    assert.deepEqual(card.calls, [STATE]);
    await card.answer(BUNDLE);
    assert.deepEqual(card.last(), READY);
    for (const nothing of [null, new Error("synthetic denial")]) {
        card.context.renderSupportState(BUNDLE);
        card.context.refreshSupportState();
        await card.answer(nothing);
        assert.deepEqual(card.last(), ["", true]);
    }
});

test("a new bundle is offered once it is ready", async () => {
    const card = load();
    const older = ["Last bundle: synthetic-old.tar.gz (1 B, )", false];
    card.context.renderSupportState({ path: "/synthetic/synthetic-old.tar.gz", size: 1 });
    card.context.generateSupportBundle();
    assert.deepEqual(card.calls, [GENERATE]);
    assert.equal(card.button.disabled, true, "busy while the bundle is made");
    assert.deepEqual(card.status(), ["Collecting diagnostics (up to a minute)...", "aos-status ok"]);
    assert.deepEqual(card.last(), older);
    await card.answer("");
    assert.equal(card.button.disabled, false);
    assert.deepEqual(card.status(), ["Bundle ready.", "aos-status ok"]);
    assert.deepEqual(card.calls, [GENERATE, STATE]);
    await card.answer(BUNDLE);
    assert.deepEqual(card.last(), READY);
    assert.deepEqual(card.browser, [], "a download starts only when it is asked for");
});

test("a rejected bundle shows the error and can be tried again", async () => {
    const card = load();
    card.context.renderSupportState(BUNDLE);
    card.context.generateSupportBundle();
    await card.answer(new Error("synthetic refusal"));
    assert.deepEqual(card.status(), ["Failed: synthetic refusal", "aos-status err"]);
    assert.equal(card.button.disabled, false);
    assert.deepEqual(card.calls, [GENERATE], "the state is not read again");
    assert.deepEqual(card.last(), READY, "the older bundle is still offered");
});

test("a download hands the bytes to the browser under the bundle's own name", async () => {
    const card = load();
    const data = new Uint8Array([31, 139, 0]);
    card.context.renderSupportState(BUNDLE);
    card.context.downloadSupportBundle();
    assert.deepEqual(card.calls, [DOWNLOAD]);
    assert.deepEqual(card.browser, []);
    await card.answer(data);
    assert.deepEqual(card.browser, [
        ["create", [data], "application/gzip"],
        ["append", "a"],
        ["click", "a", "blob:synthetic", "synthetic-support.tar.gz"],
        ["remove"],
    ]);
    assert.ok(card.browser[0][1][0] === data, "the bytes are passed through as they are");
    assert.deepEqual(card.timers.map(([, ms]) => ms), [30000]);
    card.timers[0][0]();
    assert.deepEqual(card.browser.at(-1), ["revoke", "blob:synthetic"]);
    assert.deepEqual(card.status(), ["", ""]);
});

test("a bundle that is gone or refused starts no download", async () => {
    for (const [answer, reason] of [
        [null, "bundle not found — generate it again"],
        [new Error("synthetic denial"), "synthetic denial"],
    ]) {
        const card = load();
        card.context.renderSupportState(BUNDLE);
        card.context.downloadSupportBundle();
        await card.answer(answer);
        assert.deepEqual(card.status(), ["Download failed: " + reason, "aos-status err"]);
        assert.deepEqual([card.browser, card.timers], [[], []]);
    }
});
