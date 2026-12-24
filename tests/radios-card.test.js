// Offline tests for the RTL-SDR radios card in aryaos.js, run in a Node VM. The
// devices and serials are invented. Cockpit is a recorder, so no USB device is
// read or written and no command runs.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const SOURCE_PATH = process.env.ARYAOS_JS || path.join(__dirname, "..", "aryaos.js");
const SOURCE = fs.readFileSync(SOURCE_PATH, "utf8");
const PAGE = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");

const HELPER = "/usr/local/sbin/aryaos-sdr";
const LIST = [[HELPER, "list"], { superuser: "try", err: "message" }];
const RULE = "Serial must be 1-32 chars of letters, digits, : . _ -";
const DEVICES = [
    { index: 0, vendor: "Synthetic", product: "Dongle A", serial: "synthetic:0" },
    { index: 3, vendor: "", product: "<b>Dongle B</b>", serial: "" },
];

const plain = (value) => JSON.parse(JSON.stringify(value)); // drop the VM's own prototypes
const settle = () => new Promise((resolve) => setImmediate(resolve));

function makeNode(tag) {
    const children = [];
    const node = {
        tag,
        children,
        attributes: {},
        listeners: {},
        value: "",
        disabled: false,
        appendChild(child) { children.push(child); },
        setAttribute(name, value) { node.attributes[name] = value; },
        addEventListener(type, fn) { node.listeners[type] = fn; },
        get textContent() { return node.text || ""; },
        set textContent(text) { node.text = text; children.length = 0; },
        set innerHTML(_html) { assert.fail("rows are built from nodes, not from markup"); },
    };
    return node;
}

function load({ confirm = true } = {}) {
    const start = SOURCE.indexOf("/* --- Radios (RTL-SDR) card --- */");
    const end = SOURCE.indexOf("/* --- Support bundle card --- */");
    const status = SOURCE.slice(SOURCE.indexOf("function setStatus"), SOURCE.indexOf("/* --- KEY=VALUE"));
    assert.ok(start !== -1 && end > start && status, "section markers are present");

    const elements = new Map();
    const calls = [];
    const pending = [];
    const questions = [];
    const tbody = makeNode("tbody");
    const context = vm.createContext({
        $(id) {
            assert.ok(PAGE.includes(`id="${id}"`), `index.html has an element with id ${id}`);
            if (!elements.has(id))
                elements.set(id, { textContent: "", className: "", querySelector: () => tbody });
            return elements.get(id);
        },
        document: { createElement: makeNode },
        window: { confirm: (question) => { questions.push(question); return confirm; } },
        cockpit: {
            spawn(argv, options) {
                calls.push(plain([argv, options]));
                return new Promise((resolve, reject) => pending.push({ resolve, reject }));
            },
        },
        setTimeout() {},
    });
    vm.runInContext(status + SOURCE.slice(start, end), context, { filename: SOURCE_PATH });
    return {
        context,
        calls,
        questions,
        status: () => [context.$("radios-status").textContent, context.$("radios-status").className],
        rows: () => tbody.children,
        cells: () => tbody.children.map((tr) => tr.children.slice(0, 3).map((td) => td.textContent)),
        // The serial field and the Write button of one row.
        controls(row) {
            const [, , , field, button] = tbody.children[row].children;
            return { input: field.children[0], button: button.children[0] };
        },
        async answer(value) {
            const { resolve, reject } = pending.shift();
            if (value instanceof Error) reject(value);
            else resolve(value);
            await settle();
        },
    };
}

const setSerial = (index, serial) =>
    [[HELPER, "set-serial", index, serial], { superuser: "require", err: "message" }];

test("each device gets a row of plain text with its own serial field", () => {
    const card = load();
    card.context.renderRadios({ devices: DEVICES });
    assert.deepEqual(card.cells(), [["0", "Synthetic Dongle A", "synthetic:0"], ["3", "<b>Dongle B</b>", "-"]]);
    for (const row of [0, 1]) {
        const { input, button } = card.controls(row);
        assert.equal(input.type, "text");
        assert.equal(input.value, "", "the current serial is not filled in");
        assert.equal(input.attributes.list, "radio-serials");
        assert.equal(button.textContent, "Write");
    }
    assert.ok(PAGE.includes("<datalist id=\"radio-serials\">"));
});

test("no devices shows one message row in place of old rows", () => {
    const card = load();
    for (const payload of [null, undefined, {}, { devices: [] }]) {
        card.context.renderRadios({ devices: DEVICES });
        card.context.renderRadios(payload);
        assert.equal(card.rows().length, 1);
        const [cell, ...rest] = card.rows()[0].children;
        assert.equal(cell.textContent, "No RTL-SDR dongles detected.");
        assert.equal(cell.colSpan, 5);
        assert.deepEqual(rest, []);
    }
});

test("a serial may use letters, digits and : . _ - up to 32 characters", () => {
    for (const serial of ["a", "Z", "7", ":", ".", "_", "-", "stx:1090:0", "Aa0:._-", "s".repeat(32)]) {
        const card = load();
        card.context.writeRadioSerial(DEVICES[0], serial, {});
        assert.deepEqual(card.calls, [setSerial("0", serial)]);
    }
});

test("any other serial is refused before the question and the command", () => {
    const refused = [
        "", "s".repeat(33), " ", "a b", " a", "a ", "a\tb", "a\nb", "a\n", "\na", "a\u0000", "a\u007f", "a\u00a0b",
        "a/b", "a;b", "a'b", "a\"b", "$a", "a,b", "a+b", "\u00e9", "\uff11",
    ];
    for (const serial of refused) {
        const card = load();
        const button = { disabled: false };
        card.context.writeRadioSerial(DEVICES[0], serial, button);
        assert.deepEqual(card.status(), [RULE, "aos-status err"], JSON.stringify(serial));
        assert.deepEqual(card.calls, []);
        assert.deepEqual(card.questions, []);
        assert.equal(button.disabled, false);
    }
});

test("Write sends the trimmed serial for its own device", () => {
    const card = load();
    card.context.renderRadios({ devices: DEVICES });
    card.controls(0).input.value = "synthetic:wrong-row";
    const { input, button } = card.controls(1);
    input.value = "  synthetic:new ";
    button.listeners.click();
    assert.deepEqual(card.calls, [setSerial("3", "synthetic:new")]);
    assert.equal(button.disabled, true, "busy while the command runs");
    assert.equal(card.controls(0).button.disabled, false);
    assert.equal(card.questions.length, 1);
    assert.match(card.questions[0], /^Write serial 'synthetic:new' to radio #3 \(no serial\)\?/);
});

test("nothing is written when the operator says no", () => {
    const card = load({ confirm: false });
    const button = { disabled: false };
    card.context.writeRadioSerial(DEVICES[0], "synthetic:new", button);
    assert.match(card.questions[0], /^Write serial 'synthetic:new' to radio #0 \(synthetic:0\)\?/);
    assert.deepEqual(card.calls, []);
    assert.equal(button.disabled, false);
    assert.deepEqual(card.status(), ["", ""]);
});

test("a written serial frees the button and scans again", async () => {
    const card = load();
    const button = { disabled: false };
    card.context.writeRadioSerial(DEVICES[0], "synthetic:new", button);
    assert.deepEqual(card.status(), ["", ""], "no success before the command ends");
    await card.answer("");
    assert.equal(button.disabled, false);
    assert.deepEqual(card.status(),
        ["Serial written. Replug the dongle (or reboot), then rescan.", "aos-status ok"]);
    assert.deepEqual(card.calls, [setSerial("0", "synthetic:new"), LIST]);
});

test("a refused write shows the error, frees the button and does not scan", async () => {
    const card = load();
    const button = { disabled: false };
    card.context.writeRadioSerial(DEVICES[0], "synthetic:new", button);
    assert.equal(button.disabled, true);
    await card.answer(new Error("synthetic denial"));
    assert.equal(button.disabled, false);
    assert.deepEqual(card.status(), ["Failed: synthetic denial", "aos-status err"]);
    assert.equal(card.calls.length, 1);
});

test("a scan lists the devices, and a failed scan clears them and says why", async () => {
    const card = load();
    card.context.refreshRadios();
    assert.deepEqual(card.calls, [LIST]);
    await card.answer(JSON.stringify({ devices: DEVICES }));
    assert.equal(card.rows().length, 2);
    assert.deepEqual(card.status(), ["", ""]);

    for (const [answer, reason] of [[new Error("synthetic scan error"), /synthetic scan error/], ["not JSON", /JSON/]]) {
        card.context.refreshRadios();
        await card.answer(answer);
        assert.equal(card.rows().length, 1);
        assert.match(card.status()[0], /^Scan failed: /);
        assert.match(card.status()[0], reason);
        assert.equal(card.status()[1], "aos-status err");
    }
});
