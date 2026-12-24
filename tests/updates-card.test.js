// Offline tests for the software updates card in aryaos.js, run in a Node VM.
// Package names and versions are invented. Commands, timers and page elements
// are fakes: a test lists the exact commands that the card asked for, and none
// of them runs.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const SOURCE_PATH = process.env.ARYAOS_JS || path.join(__dirname, "..", "aryaos.js");
const SOURCE = fs.readFileSync(SOURCE_PATH, "utf8");
const PAGE = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");

const HELPER = "/usr/local/sbin/aryaos-update";
const UNIT = "aryaos-update.service";
const LEGACY_UNIT = "aryaos-update-run.service";
const REQUIRE = { superuser: "require", err: "message" };
const QUIET = { err: "ignore" };
const CHECK = [[HELPER, "check"], REQUIRE];
const APT_CHECK = [["/bin/sh", "-c", "apt-get -qq update >&2 && apt list --upgradable 2>/dev/null"], REQUIRE];
const FIND_UNIT = [["systemctl", "cat", UNIT], QUIET];
const START_UNIT = [["systemctl", "start", "--no-block", UNIT], REQUIRE];
const LEGACY_RUN = [["systemd-run", "--unit=aryaos-update-run", "--collect", "/bin/sh", "-c",
    "DEBIAN_FRONTEND=noninteractive apt-get -y -o Dpkg::Options::=--force-confdef " +
    "-o Dpkg::Options::=--force-confold full-upgrade"], REQUIRE];
const UNKNOWN = "Update state unknown — check for updates.";

const plain = (value) => JSON.parse(JSON.stringify(value)); // drop the VM's own prototypes
const settle = () => new Promise((resolve) => setImmediate(resolve));
const refusal = (message, problem) => Object.assign(new Error(message), { problem });

function makeNode(tag) {
    const children = [];
    return {
        tag,
        children,
        className: "",
        textContent: "",
        appendChild(child) { children.push(child); },
        set innerHTML(html) {
            assert.equal(html, "", "rows are built from nodes, not from markup");
            children.length = 0;
        },
    };
}

function load() {
    const start = SOURCE.indexOf("/* --- Software updates card --- */");
    const end = SOURCE.indexOf("/* --- AryaOS neighbor discovery --- */");
    const status = SOURCE.slice(SOURCE.indexOf("function setStatus"), SOURCE.indexOf("/* --- KEY=VALUE"));
    assert.ok(start !== -1 && end > start && status, "section markers are present");

    const elements = new Map();
    const calls = [];
    const pending = [];
    const intervals = [];
    const tbody = makeNode("tbody");
    const card = { calls, intervals, cleared: [], refreshed: 0 };
    const context = vm.createContext({
        $(id) {
            assert.ok(PAGE.includes(`id="${id}"`), `index.html has an element with id ${id}`);
            if (!elements.has(id))
                elements.set(id, { textContent: "", className: "", disabled: false, hidden: true, querySelector: () => tbody });
            return elements.get(id);
        },
        document: { createElement: makeNode },
        cockpit: {
            spawn(argv, options) {
                calls.push(plain([argv, options]));
                return new Promise((resolve, reject) => pending.push({ resolve, reject }));
            },
        },
        refreshServices: () => { card.refreshed += 1; },
        setTimeout() {},
        setInterval: (fn, ms) => intervals.push([fn, ms]),
        clearInterval: (id) => card.cleared.push(id),
    });
    vm.runInContext(status + SOURCE.slice(start, end), context, { filename: SOURCE_PATH });
    return Object.assign(card, {
        context,
        field: context.$,
        // Settle the oldest unanswered command with text or an Error.
        async answer(value) {
            assert.ok(pending.length, "a command waits for an answer");
            const { resolve, reject } = pending.shift();
            if (value instanceof Error) reject(value);
            else resolve(value);
            await settle();
            await settle();
        },
        summary: () => context.$("update-summary").textContent,
        status: () => [context.$("update-status").textContent, context.$("update-status").className],
        disabled: () => [context.$("btn-update-check").disabled, context.$("btn-update-apply").disabled],
        rows: () => tbody.children.map((tr) => tr.children.map((td) => td.textContent)),
        muted: () => tbody.children.map((tr) => tr.children.every((td) => td.className === "aos-muted-cell")),
    });
}

test("apt output is parsed line by line, and other lines are ignored", () => {
    const { parseAptUpgradable } = load().context;
    const out = [
        "Listing...",
        "synthetic-one/stable 2.0-1 arm64 [upgradable from: 1.9-3]",
        "",
        "WARNING: synthetic noise / with a slash",
        "synthetic-two/stable,stable-security 1:4.5+q1 all [upgradable from: 1:4.4]",
        "synthetic-installed/stable 3.0 all [installed]",
        "synthetic-cut/stable 5.0 all [upgradable from: 4",
        "",
    ].join("\n");
    assert.deepEqual(plain(parseAptUpgradable(out)), {
        count: 3,
        upgradable: [
            { name: "synthetic-one", current: "1.9-3", candidate: "2.0-1" },
            { name: "synthetic-two", current: "1:4.4", candidate: "1:4.5+q1" },
            { name: "synthetic-cut", current: "", candidate: "5.0" },
        ],
        held: [],
    });
    for (const nothing of ["", "\n\n", "Listing... Done\n"])
        assert.deepEqual(plain(parseAptUpgradable(nothing)), { count: 0, upgradable: [], held: [] });
});

test("an unknown or empty check clears the table and disables install", () => {
    const card = load();
    const { renderUpdateCheck } = card.context;
    for (const [check, summary] of [
        [null, UNKNOWN],
        [undefined, UNKNOWN],
        [{ upgradable: [] }, "Everything is up to date."],
        [{ upgradable: [], checked_at: "synthetic time" }, "Everything is up to date (checked synthetic time)."],
        [{ upgradable: "not a list" }, "Everything is up to date."],
    ]) {
        renderUpdateCheck({ upgradable: [{ name: "stale" }] });
        assert.equal(card.disabled()[1], false);
        renderUpdateCheck(check);
        assert.equal(card.summary(), summary);
        assert.deepEqual(card.rows(), []);
        assert.equal(card.disabled()[1], true);
    }
});

test("available updates are listed as text and enable install", () => {
    const card = load();
    card.context.renderUpdateCheck({ upgradable: [{ name: "<b>synthetic</b>", current: "1", candidate: "2" }] });
    assert.equal(card.summary(), "1 update available.");
    assert.deepEqual(card.rows(), [["<b>synthetic</b>", "1 → 2"]]);
    assert.equal(card.disabled()[1], false);

    card.context.renderUpdateCheck({
        checked_at: "synthetic time",
        upgradable: [{ name: "synthetic-a" }, { name: "synthetic-b", candidate: "2" }],
        held: ["synthetic-held", "synthetic-kept"],
    });
    assert.equal(card.summary(), "2 updates available (checked synthetic time).");
    assert.deepEqual(card.rows(), [
        ["synthetic-a", "? → ?"], ["synthetic-b", "? → 2"], ["held back", "synthetic-held, synthetic-kept"],
    ]);
    assert.deepEqual(card.muted(), [false, false, true]);
});

test("a long list shows thirty packages and counts the rest", () => {
    const packages = (n) => Array.from({ length: n }, (_, i) => ({ name: "synthetic-" + i, current: "1", candidate: "2" }));
    const card = load();
    card.context.renderUpdateCheck({ upgradable: packages(30) });
    assert.equal(card.rows().length, 30);
    card.context.renderUpdateCheck({ upgradable: packages(32) });
    assert.equal(card.summary(), "32 updates available.");
    assert.equal(card.rows().length, 31);
    assert.deepEqual(card.rows()[29], ["synthetic-29", "1 → 2"]);
    assert.deepEqual(card.rows()[30], ["…", "2 more"]);
});

test("a check uses the update helper and nothing else when it works", async () => {
    const card = load();
    card.context.checkUpdates();
    assert.deepEqual(card.calls, [CHECK]);
    assert.equal(card.disabled()[0], true);
    assert.deepEqual(card.status(), ["Refreshing package lists...", "aos-status"]);
    await card.answer(JSON.stringify({ upgradable: [{ name: "synthetic-a", current: "1", candidate: "2" }] }));
    assert.deepEqual(card.calls, [CHECK]);
    assert.deepEqual(card.rows(), [["synthetic-a", "1 → 2"]]);
    assert.deepEqual(card.status(), ["Check complete.", "aos-status ok"]);
    assert.deepEqual(card.disabled(), [false, false]);
});

test("a check that returns no state leaves install disabled", async () => {
    const card = load();
    card.context.renderUpdateCheck({ upgradable: [{ name: "stale" }] });
    card.context.checkUpdates();
    await card.answer("null");
    assert.equal(card.summary(), UNKNOWN);
    assert.deepEqual(card.disabled(), [false, true]);
});

test("a check falls back to apt only when the helper is not installed", async () => {
    const card = load();
    card.context.checkUpdates();
    await card.answer(refusal("synthetic missing helper", "not-found"));
    assert.deepEqual(card.calls, [CHECK, APT_CHECK]);
    assert.equal(card.disabled()[0], true, "still busy while apt runs");
    await card.answer("Listing...\nsynthetic-a/stable 2 all [upgradable from: 1]\n");
    assert.deepEqual(card.rows(), [["synthetic-a", "1 → 2"]]);
    assert.deepEqual(card.status(), ["Check complete.", "aos-status ok"]);
    assert.deepEqual(card.disabled(), [false, false]);
});

test("a failed check reports the error and gives the button back", async () => {
    for (const [answers, commands] of [
        [[refusal("synthetic denial", "access-denied")], [CHECK]],
        [[new Error("synthetic denial")], [CHECK]],
        [[refusal("gone", "not-found"), new Error("synthetic denial")], [CHECK, APT_CHECK]],
    ]) {
        const card = load();
        card.context.checkUpdates();
        for (const value of answers) await card.answer(value);
        assert.deepEqual(card.calls, commands);
        assert.deepEqual(card.status(), ["Check failed: synthetic denial", "aos-status err"]);
        assert.equal(card.disabled()[0], false);
        assert.deepEqual(card.rows(), []);
    }
});

test("the stored status is read without privilege", async () => {
    const card = load();
    card.context.refreshUpdateStatus();
    assert.deepEqual(card.calls, [[[HELPER, "status"], { err: "message" }]]);
    await card.answer(JSON.stringify({ aryaos_version: "0.synthetic", last_check: { upgradable: [] }, reboot_required: true }));
    assert.equal(card.field("update-version").textContent, "AryaOS 0.synthetic");
    assert.equal(card.summary(), "Everything is up to date. Reboot required to finish earlier updates.");

    card.context.refreshUpdateStatus();
    await card.answer(refusal("gone", "not-found"));
    assert.equal(card.field("update-version").textContent, "");
    assert.equal(card.calls.length, 2, "a missing helper starts no other command");
});

test("install starts the update unit once and then watches it", async () => {
    const card = load();
    card.context.applyUpdates();
    card.context.applyUpdates();
    assert.deepEqual(card.calls, [FIND_UNIT], "a second click while it runs does nothing");
    assert.deepEqual(card.disabled(), [true, true]);
    assert.deepEqual(card.status(), ["Installing updates (safe to leave this page)...", "aos-status"]);
    await card.answer("[Unit]\n");
    assert.deepEqual(card.calls, [FIND_UNIT, START_UNIT]);
    assert.equal(card.intervals.length, 0);
    await card.answer("");
    assert.deepEqual(card.calls, [FIND_UNIT, START_UNIT]);
    assert.deepEqual(card.intervals.map(([, ms]) => ms), [3000]);

    card.context.renderUpdateCheck({ upgradable: [{ name: "synthetic-a" }] });
    assert.equal(card.disabled()[1], true, "a refresh does not enable install during a run");
});

test("install uses a transient apt unit when the update unit is absent", async () => {
    const card = load();
    card.context.applyUpdates();
    await card.answer(new Error("No files found"));
    assert.deepEqual(card.calls, [FIND_UNIT, LEGACY_RUN]);
    await card.answer("");
    assert.equal(card.intervals.length, 1);
    card.intervals[0][0]();
    assert.deepEqual(card.calls.slice(2).map(([argv]) => argv), [
        ["journalctl", "-u", LEGACY_UNIT, "--boot", "--no-pager", "-o", "cat", "-n", "400"],
        ["systemctl", "is-active", LEGACY_UNIT],
    ]);
});

test("an install that cannot start gives both buttons back", async () => {
    const card = load();
    card.context.applyUpdates();
    await card.answer(new Error("No files found"));
    await card.answer(new Error("synthetic denial"));
    assert.deepEqual(card.status(), ["Could not start update: synthetic denial", "aos-status err"]);
    assert.deepEqual(card.disabled(), [false, false]);
    assert.equal(card.intervals.length, 0);
    card.context.applyUpdates();
    assert.deepEqual(card.calls[2], FIND_UNIT, "the operator can try again");
});

// Starts an install and returns a function that runs one poll with a state.
async function watching() {
    const card = load();
    card.context.applyUpdates();
    await card.answer("[Unit]\n");
    await card.answer("");
    const poll = async (state) => {
        card.intervals[0][0]();
        await card.answer("synthetic log\n");
        await card.answer(state === "active" ? "active\n" : new Error(state + "\n"));
    };
    return { card, poll };
}

test("a run that was seen working and then stops is reported as installed", async () => {
    for (const working of ["activating", "active"]) {
        const { card, poll } = await watching();
        await poll(working);
        assert.equal(card.field("update-log").hidden, false);
        assert.equal(card.field("update-log").textContent, "synthetic log\n");
        assert.deepEqual(card.cleared, []);
        await poll("inactive");
        assert.deepEqual(card.status(), ["Updates installed.", "aos-status ok"]);
        assert.equal(card.cleared.length, 1);
        assert.equal(card.refreshed, 1);
        assert.equal(card.disabled()[0], false);
        assert.deepEqual(card.calls.at(-1)[0], [HELPER, "status"]);
    }
});

test("a failed run is reported and stops the polling", async () => {
    const { card, poll } = await watching();
    await poll("failed");
    assert.deepEqual(card.status(), ["Update run failed — see log below.", "aos-status err"]);
    assert.equal(card.cleared.length, 1);
    assert.equal(card.disabled()[0], false);
});

test("a run that is never seen working is given ten polls before it counts as finished", async () => {
    const { card, poll } = await watching();
    for (let i = 0; i < 10; i += 1) await poll("inactive");
    assert.deepEqual(card.cleared, []);
    await poll("inactive");
    assert.equal(card.cleared.length, 1);
    assert.deepEqual(card.status(), ["Updates installed.", "aos-status ok"]);
});
