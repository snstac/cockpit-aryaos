// Offline tests for saveConfig in aryaos.js: the order of the output helper,
// the config write and the service restart, and what a failure stops. The real
// function runs in a Node VM. Cockpit is a recorder whose promises each test
// settles by hand, so no command runs and no file is written.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const SOURCE_PATH = process.env.ARYAOS_JS || path.join(__dirname, "..", "aryaos.js");
const SOURCE = fs.readFileSync(SOURCE_PATH, "utf8");
const PAGE = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");

const CONFIG_PATH = "/etc/aryaos/aryaos-config.txt";
const CONFIG = "# Synthetic\nAOS_SERVICES=\"synthetic-one  synthetic-two\"\nARYAOS_COT_OUTPUT_URL=udp://192.0.2.1:1\n";
const REQUIRE = { superuser: "require", err: "message" };
const HELPER = ["spawn", ["/usr/local/sbin/aryaos-site-output", "tcp://192.0.2.2:2"], REQUIRE];
const RESTART = ["spawn", ["systemctl", "try-restart", "--", "synthetic-one", "synthetic-two"], REQUIRE];

const plain = (value) => JSON.parse(JSON.stringify(value)); // drop the VM's own prototypes
const settle = () => new Promise((resolve) => setImmediate(resolve));

function load() {
    const end = SOURCE.indexOf("/* --- TLS card --- */");
    assert.notEqual(end, -1, "TLS card section marker is present");
    const elements = new Map();
    const calls = [];
    const pending = [];
    const timers = [];
    const record = (...call) => {
        calls.push(plain(call));
        return new Promise((resolve, reject) => pending.push({ resolve, reject }));
    };
    const page = { refreshed: 0 };
    const context = vm.createContext({
        cockpit: {
            file: (name, options) => ({
                replace: (text) => record("replace", name, options, text),
            }),
            spawn: (argv, options) => record("spawn", argv, options),
        },
        document: {
            getElementById(id) {
                assert.ok(PAGE.includes(`id="${id}"`), `index.html has an element with id ${id}`);
                if (!elements.has(id)) elements.set(id, { value: "", checked: false, textContent: "" });
                return elements.get(id);
            },
            querySelector: () => ({ insertBefore() {} }),
        },
        refreshServices: () => { page.refreshed += 1; },
        setTimeout: (fn, ms) => timers.push([fn, ms]),
        nextText: CONFIG,
    });
    vm.runInContext(SOURCE.slice(0, end), context, { filename: SOURCE_PATH });
    vm.runInContext("configText = nextText; renderForm(configText);", context);
    const field = (id) => context.document.getElementById(id);
    field("cot-output-url").value = " tcp://192.0.2.2:2 ";
    return Object.assign(page, {
        calls,
        timers,
        field,
        save: (restart) => context.saveConfig(restart),
        expected: () => vm.runInContext("collectForm(configText)", context),
        configText: () => vm.runInContext("configText", context),
        status: () => ({ text: field("save-status").textContent, css: field("save-status").className }),
        async answer(ok, value) {
            assert.equal(pending.length, 1, "exactly one call waits for an answer");
            pending.shift()[ok ? "resolve" : "reject"](value);
            await settle();
        },
    });
}

test("the config is written only after the output helper finishes", async () => {
    const page = load();
    const next = page.expected();
    page.save(false);
    await settle();
    assert.deepEqual(page.calls, [HELPER], "nothing is written while the helper runs");
    assert.equal(page.configText(), CONFIG);

    await page.answer(true);
    assert.deepEqual(page.calls, [HELPER, ["replace", CONFIG_PATH, { superuser: "require" }, next]]);
    assert.match(next, /^ARYAOS_COT_OUTPUT_URL=tcp:\/\/192\.0\.2\.2:2$/m);
    assert.equal(page.configText(), CONFIG, "the page keeps the old text until the write is done");
    assert.equal(page.status().text, "");
});

test("save only reports success and never restarts a service", async () => {
    const page = load();
    const next = page.expected();
    page.save(false);
    await page.answer(true);
    await page.answer(true);
    assert.deepEqual(page.calls.map(([kind]) => kind), ["spawn", "replace"]);
    assert.equal(page.configText(), next);
    assert.equal(page.field("raw-config").value, next);
    assert.equal(page.field("cot-output-url").value, "tcp://192.0.2.2:2");
    assert.deepEqual(page.status(), { text: "Saved.", css: "aos-status ok" });
    assert.equal(page.refreshed, 0);

    assert.deepEqual(page.timers.map(([, ms]) => ms), [6000]);
    page.timers[0][0]();
    assert.equal(page.status().text, "", "a success message clears itself");
});

test("save and restart restarts exactly the configured units after the write", async () => {
    const page = load();
    page.save(true);
    await page.answer(true);
    assert.deepEqual(page.calls.map(([kind]) => kind), ["spawn", "replace"], "no restart during the write");
    await page.answer(true);
    assert.equal(page.calls.length, 3);
    assert.deepEqual(page.calls[2], RESTART);
    assert.equal(page.status().text, "", "no success before the restart is done");
    assert.equal(page.refreshed, 0);
    await page.answer(true);
    assert.deepEqual(page.status(), { text: "Saved; sensor services restarted.", css: "aos-status ok" });
    assert.equal(page.refreshed, 1);
    assert.equal(page.calls.length, 3);
});

test("the restart uses the unit list that was just saved", async () => {
    const page = load();
    page.field("raw-config").value = "AOS_SERVICES=synthetic-new\n";
    page.save(true);
    await page.answer(true);
    await page.answer(true);
    assert.deepEqual(page.calls[2][1], ["systemctl", "try-restart", "--", "synthetic-new"]);
});

for (const restart of [false, true]) {
    const mode = restart ? "save and restart" : "save only";

    test(`${mode}: a failed output helper stops the write and the restart`, async () => {
        const page = load();
        page.save(restart);
        await page.answer(false, new Error("synthetic helper error"));
        assert.deepEqual(page.calls, [HELPER]);
        assert.equal(page.configText(), CONFIG);
        assert.deepEqual(page.status(), { text: "Failed: synthetic helper error", css: "aos-status err" });
        assert.equal(page.refreshed, 0);
        assert.deepEqual(page.timers, [], "an error message stays on the page");
    });

    test(`${mode}: a failed config write stops the restart`, async () => {
        const page = load();
        page.save(restart);
        await page.answer(true);
        await page.answer(false, new Error("synthetic write error"));
        assert.deepEqual(page.calls.map(([kind]) => kind), ["spawn", "replace"]);
        assert.equal(page.configText(), CONFIG);
        assert.equal(page.field("raw-config").value, CONFIG);
        assert.deepEqual(page.status(), { text: "Failed: synthetic write error", css: "aos-status err" });
        assert.equal(page.refreshed, 0);
    });
}

test("a failed restart is reported, but the written config is kept", async () => {
    const page = load();
    const next = page.expected();
    page.save(true);
    await page.answer(true);
    await page.answer(true);
    await page.answer(false, "synthetic restart problem"); // no message property
    assert.deepEqual(page.status(), { text: "Failed: synthetic restart problem", css: "aos-status err" });
    assert.equal(page.configText(), next);
    assert.equal(page.refreshed, 0);
    assert.equal(page.calls.length, 3, "nothing is rolled back or retried");
});
