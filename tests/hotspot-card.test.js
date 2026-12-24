// Offline tests for the onboarding hotspot password in aryaos.js, run in a
// Node VM. The passphrases are invented. Cockpit is a recorder, so no password
// is stored and no access point is touched.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const SOURCE_PATH = process.env.ARYAOS_JS || path.join(__dirname, "..", "aryaos.js");
const SOURCE = fs.readFileSync(SOURCE_PATH, "utf8");
const PAGE = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");

const PASS = "synthetic-pass";
const READ = ["read", "/etc/comitup.conf", { superuser: "require" }];
const REPLACE = ["replace", "/etc/comitup.conf", { superuser: "require" }];
const RESTART = ["spawn", ["systemctl", "try-restart", "comitup"], { superuser: "require", err: "message" }];
const SET = ["Hotspot password set. Applies to the next hotspot (reboot to force).", "aos-status ok"];
const OPEN = ["Hotspot password removed — onboarding AP is open.", "aos-status ok"];

const plain = (value) => JSON.parse(JSON.stringify(value)); // drop the VM's own prototypes
const settle = () => new Promise((resolve) => setImmediate(resolve));

function load() {
    const start = SOURCE.indexOf("/* --- Onboarding hotspot");
    const end = SOURCE.indexOf("/* --- DHCP-less Ethernet");
    const status = SOURCE.slice(SOURCE.indexOf("function setStatus"), SOURCE.indexOf("/* --- KEY=VALUE"));
    assert.ok(start !== -1 && end > start && status, "section markers are present");

    const elements = new Map();
    const calls = [];
    const written = [];
    const pending = [];
    const ask = (...call) => {
        calls.push(plain(call));
        return new Promise((resolve, reject) => pending.push({ resolve, reject }));
    };
    const context = vm.createContext({
        $(id) {
            assert.ok(PAGE.includes(`id="${id}"`), `index.html has an element with id ${id}`);
            if (!elements.has(id)) elements.set(id, { value: "", textContent: "", className: "" });
            return elements.get(id);
        },
        cockpit: {
            file: (name, options) => ({
                read: () => ask("read", name, options),
                replace: (text) => { written.push(text); return ask("replace", name, options); },
            }),
            spawn: (argv, options) => ask("spawn", argv, options),
        },
        setTimeout() {},
    });
    vm.runInContext(status + SOURCE.slice(start, end), context, { filename: SOURCE_PATH });
    const card = {
        calls,
        written,
        field: context.$("hotspot-pass"),
        set: (password) => { context.$("hotspot-pass").value = password; context.setHotspotPassword(password); },
        status: () => [context.$("hotspot-status").textContent, context.$("hotspot-status").className],
        async answer(value) {
            assert.equal(pending.length, 1, "exactly one step waits for an answer");
            const { resolve, reject } = pending.shift();
            if (value instanceof Error) reject(value);
            else resolve(value);
            await settle();
        },
    };
    return card;
}

// The text that a password change writes for a given config file.
async function saved(config, password) {
    const card = load();
    card.set(password);
    await card.answer(config);
    assert.equal(card.written.length, 1);
    return card.written[0];
}

test("a password needs 8 to 63 characters", async () => {
    for (const length of [1, 7, 64, 100]) {
        const card = load();
        card.set("p".repeat(length));
        await settle();
        assert.deepEqual(card.status(), ["Password must be 8-63 characters (WPA2).", "aos-status err"]);
        assert.deepEqual(card.calls, [], "the config file is not even read");
        assert.equal(card.field.value.length, length);
    }
    for (const length of [8, 63]) {
        const password = "p".repeat(length);
        assert.equal(await saved("", password), `\nap_password: ${password}\n`);
    }
});

test("an existing password is replaced where it stands", async () => {
    const config = (line) => `# ap_password is explained here\nap_name: synthetic-<nnn>\n${line}\nweb_service: synthetic\n# Synthetic last comment\n`;
    for (const line of ["ap_password: old-synthetic", "ap_password:", "# ap_password: example", "#ap_password:x", "  ap_password: old"])
        assert.equal(await saved(config(line), PASS), config(`ap_password: ${PASS}`), line);
});

test("a missing password line is added at the end and the rest is kept", async () => {
    const config = "# Synthetic comment\n\nap_name: synthetic\n  indented: kept\nold_ap_password: kept";
    for (const tail of ["", "\n", "\n\n\n"])
        assert.equal(await saved(config + tail, PASS), `${config}\nap_password: ${PASS}\n`);
    for (const empty of ["", null]) assert.equal((await saved(empty, PASS)).trim(), `ap_password: ${PASS}`);
});

test("removing the password comments the line out and leaves no password behind", async () => {
    const config = (line) => `# Synthetic comment\nap_name: synthetic\n${line}\nweb_service: synthetic\n`;
    for (const line of [`ap_password: ${PASS}`, `# ap_password: ${PASS}`, "# ap_password:"]) {
        const text = await saved(config(line), "");
        assert.equal(text, config("# ap_password:"));
        assert.ok(!text.includes(PASS));
    }
    assert.equal(await saved("ap_name: synthetic\n", ""), "ap_name: synthetic\n", "nothing is added");
});

test("the file is written before the hotspot service restarts, and success comes last", async () => {
    for (const [password, done] of [[PASS, SET], ["", OPEN]]) {
        const card = load();
        card.set(password);
        card.field.value = "typed text";
        assert.deepEqual(card.calls, [READ]);
        await card.answer("ap_name: synthetic\n");
        assert.deepEqual(card.calls, [READ, REPLACE]);
        await card.answer(undefined);
        assert.deepEqual(card.calls, [READ, REPLACE, RESTART]);
        assert.deepEqual(card.status(), ["", ""]);
        assert.equal(card.field.value, "typed text");
        await card.answer("");
        assert.deepEqual(card.status(), done);
        assert.equal(card.field.value, "", "the password does not stay on the page");
        assert.deepEqual(card.calls, [READ, REPLACE, RESTART]);
    }
});

test("a rejected read or write is reported, and the hotspot is left alone", async () => {
    for (const [answers, calls] of [
        [[new Error("synthetic denial")], [READ]],
        [["ap_name: synthetic\n", new Error("synthetic denial")], [READ, REPLACE]],
    ]) {
        const card = load();
        card.set(PASS);
        for (const value of answers) await card.answer(value);
        assert.deepEqual(card.calls, calls);
        assert.deepEqual(card.status(), ["Failed: synthetic denial", "aos-status err"]);
        assert.equal(card.field.value, PASS, "the operator can try again");
    }
});

test("a saved password still counts when the service does not restart", async () => {
    const card = load();
    card.set(PASS);
    await card.answer("");
    await card.answer(undefined);
    await card.answer(new Error("synthetic: unit not loaded"));
    assert.deepEqual(card.status(), SET);
    assert.equal(card.field.value, "");
});
