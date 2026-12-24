// Offline tests for the backup and restore card in aryaos.js, run in a Node
// VM. State files, archives and names are invented. Cockpit and FileReader are
// fakes, so no archive is made, read or restored.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const SOURCE_PATH = process.env.ARYAOS_JS || path.join(__dirname, "..", "aryaos.js");
const SOURCE = fs.readFileSync(SOURCE_PATH, "utf8");
const PAGE = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");

const HELPER = "/usr/local/sbin/aryaos-config-backup";
const FOLDER = "/var/lib/aryaos/backups";
const REQUIRE = { superuser: "require", err: "message" };
const STATE = ["read", "/var/lib/aryaos/config-backup.json", { superuser: "try", syntax: "JSON" }];
const BACKUP = ["spawn", [HELPER, "backup"], REQUIRE];
const BACKUP_NO_SECRETS = ["spawn", [HELPER, "backup", "--no-secrets"], REQUIRE];
const MKDIR = ["spawn", ["mkdir", "-p", FOLDER], REQUIRE];
const upload = (name) => ["replace", `${FOLDER}/${name}`, { superuser: "require", binary: true }];
const restore = (name) => ["spawn", [HELPER, "restore", `${FOLDER}/${name}`, "--service"], REQUIRE];
const BYTES = [1, 2, 250];

const settle = () => new Promise((resolve) => setImmediate(resolve));

function load({ confirm = true } = {}) {
    const start = SOURCE.indexOf("/* --- Support bundle card --- */"); // fmtSize is defined there
    const end = SOURCE.indexOf("/* --- Reset & decommission card --- */");
    const status = SOURCE.slice(SOURCE.indexOf("function setStatus"), SOURCE.indexOf("/* --- KEY=VALUE"));
    assert.ok(start !== -1 && end > start && status, "section markers are present");

    const elements = new Map();
    const calls = [];
    const pending = [];
    const questions = [];
    const readers = [];
    const uploads = [];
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
                elements.set(id, { textContent: "", className: "", disabled: false, hidden: true, checked: true, files: [] });
            return elements.get(id);
        },
        window: { confirm: (question) => { questions.push(question); return confirm; } },
        cockpit: {
            spawn: (argv, options) => ask("spawn", argv, options),
            file: (name, options) => ({
                read: () => ask("read", name, options),
                replace: (data) => { uploads.push(Array.from(data)); return ask("replace", name, options); },
            }),
        },
        FileReader: class {
            readAsArrayBuffer(file) { readers.push({ reader: this, file }); }
        },
        setTimeout() {},
    });
    vm.runInContext(status + SOURCE.slice(start, end), context, { filename: SOURCE_PATH });
    const field = context.$;
    return {
        context,
        calls,
        questions,
        readers,
        uploads,
        field,
        status: () => [field("backup-status").textContent, field("backup-status").className],
        last: () => [field("backup-last").textContent, field("btn-backup-download").hidden],
        async answer(value) {
            assert.equal(pending.length, 1, "exactly one step waits for an answer");
            const { resolve, reject } = pending.shift();
            if (value instanceof Error) reject(value);
            else resolve(value);
            await settle();
        },
        // Choose a file, press Restore and let the browser finish reading it.
        async restore(name) {
            field("restore-file").files = [{ name }];
            context.restoreBackup();
            if (!readers.length) return;
            readers[0].reader.result = new Uint8Array(BYTES).buffer;
            readers[0].reader.onload();
            await settle();
        },
    };
}

test("the last backup is shown with its name, size and secrets", () => {
    const card = load();
    const state = { path: "/synthetic/folder/synthetic-1.tar.gz", size: 2048, include_secrets: true };
    card.context.renderBackupState(state);
    assert.deepEqual(card.last(), ["Last backup: synthetic-1.tar.gz (2 kB, with secrets)", false]);
    card.context.renderBackupState({ ...state, include_secrets: false });
    assert.deepEqual(card.last(), ["Last backup: synthetic-1.tar.gz (2 kB, no secrets)", false]);
});

test("without a backup there is nothing to show or download", () => {
    for (const state of [null, undefined, {}, { size: 5 }, { path: "" }]) {
        const card = load();
        card.context.renderBackupState({ path: "/synthetic/old.tar.gz", size: 1 });
        card.context.renderBackupState(state);
        assert.deepEqual(card.last(), ["", true]);
        card.context.downloadBackup();
        assert.deepEqual(card.calls, [], "the old path is forgotten");
    }
});

test("a new backup keeps the secrets choice, then refreshes the state", async () => {
    for (const [secrets, command] of [[true, BACKUP], [false, BACKUP_NO_SECRETS]]) {
        const card = load();
        const button = card.field("btn-backup-create");
        card.field("backup-secrets").checked = secrets;
        card.context.createBackup();
        assert.deepEqual(card.calls, [command]);
        assert.equal(button.disabled, true);
        await card.answer("");
        assert.equal(button.disabled, false);
        assert.deepEqual(card.status(), ["Backup created.", "aos-status ok"]);
        assert.deepEqual(card.calls, [command, STATE]);
        await card.answer({ path: "/synthetic/new.tar.gz", size: 10, include_secrets: secrets });
        assert.deepEqual(card.last(), [`Last backup: new.tar.gz (10 B, ${secrets ? "with" : "no"} secrets)`, false]);
    }
});

test("a failed backup shows the error and can be tried again", async () => {
    const card = load();
    card.context.renderBackupState({ path: "/synthetic/old.tar.gz", size: 1 });
    card.context.createBackup();
    await card.answer(new Error("synthetic refusal"));
    assert.deepEqual(card.status(), ["Failed: synthetic refusal", "aos-status err"]);
    assert.equal(card.field("btn-backup-create").disabled, false);
    assert.deepEqual(card.calls, [BACKUP], "the state is not read again");
    assert.equal(card.last()[1], false, "the older backup is still offered");
});

test("an unreadable state file hides the download", async () => {
    const card = load();
    card.context.renderBackupState({ path: "/synthetic/old.tar.gz", size: 1 });
    card.context.refreshBackupState();
    assert.deepEqual(card.calls, [STATE]);
    await card.answer(new Error("synthetic denial"));
    assert.deepEqual(card.last(), ["", true]);
});

test("restore without a file is refused before any question or call", async () => {
    for (const files of [undefined, null, []]) {
        const card = load();
        card.field("restore-file").files = files;
        card.context.restoreBackup();
        await settle();
        assert.deepEqual(card.status(), ["Choose a backup archive to restore.", "aos-status err"]);
        assert.deepEqual([card.questions, card.readers, card.calls], [[], [], []]);
        assert.equal(card.field("btn-restore").disabled, false);
    }
});

test("restore does nothing until the operator confirms the named file", async () => {
    const card = load({ confirm: false });
    await card.restore("synthetic backup.tar.gz");
    assert.equal(card.questions.length, 1);
    assert.match(card.questions[0], /^Restore configuration from synthetic backup\.tar\.gz\?/);
    assert.deepEqual([card.readers, card.calls], [[], []], "the file is not even read");
    assert.equal(card.field("btn-restore").disabled, false);
    assert.deepEqual(card.status(), ["", ""]);
});

test("a confirmed restore uploads the bytes and then runs the helper", async () => {
    const card = load();
    const name = "synthetic-1.tar.gz";
    await card.restore(name);
    assert.deepEqual(card.calls, [MKDIR]);
    assert.equal(card.field("btn-restore").disabled, true);
    assert.deepEqual(card.status(), ["Uploading and restoring...", "aos-status ok"]);
    await card.answer("");
    assert.deepEqual(card.calls, [MKDIR, upload(name)]);
    assert.deepEqual(card.uploads, [BYTES]);
    await card.answer("");
    assert.deepEqual(card.calls, [MKDIR, upload(name), restore(name)]);
    assert.equal(card.field("btn-restore").disabled, true);
    await card.answer("");
    assert.deepEqual(card.status(), ["Restore complete. Reboot to fully apply.", "aos-status ok"]);
    assert.equal(card.field("btn-restore").disabled, false);
    assert.equal(card.calls.length, 3);
});

test("unsafe characters in the file name cannot reach the upload path", async () => {
    for (const [name, safe] of [
        ["Synthetic_1-a.tar.gz", "Synthetic_1-a.tar.gz"],
        ["../../etc/synthetic", ".._.._etc_synthetic"],
        ["a b;c&d|e.tgz", "a_b_c_d_e.tgz"],
        ["$(id)`id`'\"\\.tgz", "__id__id____.tgz"],
        ["line\nbreak\u0000\u00e9.tgz", "line_break__.tgz"],
        ["--service", "--service"],
    ]) {
        const card = load();
        await card.restore(name);
        await card.answer("");
        await card.answer("");
        assert.deepEqual(card.calls, [MKDIR, upload(safe), restore(safe)], JSON.stringify(name));
    }
});

test("a failure at any restore step stops there and frees the button", async () => {
    const name = "synthetic.tgz";
    const steps = [MKDIR, upload(name), restore(name)];
    for (let failAt = 0; failAt < steps.length; failAt += 1) {
        const card = load();
        await card.restore(name);
        for (let i = 0; i < failAt; i += 1) await card.answer("");
        await card.answer(new Error("synthetic refusal"));
        assert.deepEqual(card.calls, steps.slice(0, failAt + 1));
        assert.deepEqual(card.status(), ["Restore failed: synthetic refusal", "aos-status err"]);
        assert.equal(card.field("btn-restore").disabled, false);
    }
});

test("a file that the browser cannot read is reported and nothing is uploaded", () => {
    const card = load();
    card.field("restore-file").files = [{ name: "synthetic.tgz" }];
    card.context.restoreBackup();
    assert.equal(card.field("btn-restore").disabled, true);
    card.readers[0].reader.onerror();
    assert.deepEqual(card.status(), ["Could not read the file.", "aos-status err"]);
    assert.equal(card.field("btn-restore").disabled, false);
    assert.deepEqual(card.calls, []);
});
