// Offline tests for the TAK connection card in aryaos.js: runTakImport,
// importEnrollmentUrl and refreshTakEnrollmentStatus, run in a Node VM. The
// process is a fake that records its arguments, privilege and stdin. The
// enrollment URLs are invented, and no server is contacted.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const SOURCE_PATH = process.env.ARYAOS_JS || path.join(__dirname, "..", "aryaos.js");
const SOURCE = fs.readFileSync(SOURCE_PATH, "utf8");
const PAGE = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");

const URL_TEXT = "tak://synthetic.invalid/enroll?host=synthetic.invalid&username=q&token=SYNTHETIC-TOKEN";
const HELPER = "aryaos-tak-dp-import";

const plain = (value) => JSON.parse(JSON.stringify(value)); // drop the VM's own prototypes
const settle = () => new Promise((resolve) => setImmediate(resolve));
const bytes = (value) => new TextEncoder().encode(JSON.stringify(value));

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
    const start = SOURCE.indexOf("/* --- TAK connection import");
    const end = SOURCE.indexOf("/* --- Services card --- */");
    const status = SOURCE.slice(SOURCE.indexOf("function setStatus"), SOURCE.indexOf("/* --- KEY=VALUE"));
    assert.ok(start !== -1 && end > start && status, "section markers are present");

    const elements = new Map();
    const spawned = [];
    const refreshed = [];
    const tbody = makeNode("tbody");
    const context = vm.createContext({
        TextDecoder,
        Uint8Array,
        $(id) {
            assert.ok(PAGE.includes(`id="${id}"`), `index.html has an element with id ${id}`);
            if (!elements.has(id))
                elements.set(id, { value: "", textContent: "", className: "", querySelector: () => tbody });
            return elements.get(id);
        },
        document: {
            createElement: makeNode,
            createTextNode: (text) => ({ tag: "#text", textContent: String(text), children: [] }),
        },
        cockpit: {
            spawn(argv, options) {
                const call = { argv: plain(argv), options: plain(options), stdin: [] };
                const process = new Promise((resolve, reject) => Object.assign(call, { resolve, reject }));
                process.input = (data) => { call.stdin.push(data); return process; };
                spawned.push(call);
                return process;
            },
        },
        showCurrentTls: () => refreshed.push("tls"),
        refreshServices: () => refreshed.push("services"),
        setTimeout() {},
    });
    vm.runInContext(status + SOURCE.slice(start, end), context, { filename: SOURCE_PATH });
    return {
        context,
        spawned,
        refreshed,
        input: context.$("dp-enrollment-url"),
        status: () => [context.$("dp-status").textContent, context.$("dp-status").className],
        rows: () => tbody.children.map((tr) => {
            const [name, value] = tr.children;
            return [name.children[1].textContent, value.textContent, name.children[0].className];
        }),
    };
}

test("a missing or non-TAK URL is refused before a process starts", async () => {
    for (const [value, message] of [
        ["", "Paste a tak:// enrollment URL first."],
        ["  \n ", "Paste a tak:// enrollment URL first."],
        ["https://synthetic.invalid/enroll", "Enrollment URL must start with tak://."],
        ["see tak://synthetic.invalid/enroll", "Enrollment URL must start with tak://."],
        ["tak:/synthetic.invalid", "Enrollment URL must start with tak://."],
    ]) {
        const card = load();
        card.input.value = value;
        card.context.importEnrollmentUrl();
        await settle();
        assert.deepEqual(card.status(), [message, "aos-status err"], JSON.stringify(value));
        assert.deepEqual(card.spawned, []);
        assert.equal(card.input.value, value, "the text stays for the operator to correct");
    }
});

test("a TAK URL goes to the helper over stdin and never in its arguments", async () => {
    for (const typed of [URL_TEXT, `  ${URL_TEXT}\n`, URL_TEXT.replace("tak:", "TAK:")]) {
        const card = load();
        card.input.value = typed;
        card.context.importEnrollmentUrl();
        assert.equal(card.spawned.length, 1);
        const [call] = card.spawned;
        assert.deepEqual(call.argv, [HELPER, "--enroll-stdin"]);
        assert.deepEqual(call.options, { superuser: "require", binary: true, err: "message" });
        assert.deepEqual(call.stdin, [typed.trim()]);
        assert.deepEqual(card.status(), ["Enrolling...", "aos-status"]);
        assert.equal(card.input.value, typed, "the text is kept until the helper succeeds");
    }
});

test("a successful enrollment clears the URL and refreshes the page", async () => {
    const card = load();
    card.input.value = URL_TEXT;
    card.context.importEnrollmentUrl();
    card.spawned[0].resolve(bytes({ ok: true, cot_url: "tls://synthetic.invalid:1" }));
    await settle();
    assert.equal(card.input.value, "");
    assert.deepEqual(card.status(),
        ["Enrolled tls://synthetic.invalid:1; COTBridge forwarding updated.", "aos-status ok"]);
    assert.deepEqual(card.refreshed, ["tls", "services"]);
    assert.deepEqual(card.spawned.map((c) => c.argv), [[HELPER, "--enroll-stdin"], [HELPER, "--status"]]);
});

test("a failed enrollment keeps the URL and shows why", async () => {
    for (const [settleCall, reason] of [
        [(c) => c.resolve(JSON.stringify({ ok: false, error: "synthetic refusal" })), /^synthetic refusal$/],
        [(c) => c.resolve(JSON.stringify({ ok: false })), /^Operation failed$/],
        [(c) => c.resolve(JSON.stringify({ cot_url: "tls://synthetic.invalid:1" })), /^Operation failed$/],
        [(c) => c.resolve(""), /^Operation failed$/],
        [(c) => c.resolve("synthetic, not JSON"), /JSON/],
        [(c) => c.reject(new Error("synthetic exit 1")), /^synthetic exit 1$/],
        [(c) => c.reject("synthetic text"), /^synthetic text$/],
    ]) {
        const card = load();
        card.input.value = URL_TEXT;
        card.context.importEnrollmentUrl();
        settleCall(card.spawned[0]);
        await settle();
        const [text, css] = card.status();
        assert.ok(text.startsWith("Enrollment failed: "), text);
        assert.match(text.slice("Enrollment failed: ".length), reason);
        assert.equal(css, "aos-status err");
        assert.ok(!text.includes("SYNTHETIC-TOKEN"));
        assert.equal(card.input.value, URL_TEXT);
        assert.deepEqual(card.refreshed, []);
        assert.equal(card.spawned.length, 1, "nothing is retried or refreshed");
    }
});

test("runTakImport decodes text and binary answers alike", async () => {
    const payload = { ok: true, note: "synthetic \u00e9 \u2713" };
    for (const answer of [JSON.stringify(payload), bytes(payload)]) {
        const card = load();
        const result = card.context.runTakImport(["--synthetic", "arg"], null, "try");
        card.spawned[0].resolve(answer);
        assert.deepEqual(plain(await result), payload);
        assert.deepEqual(card.spawned[0].argv, [HELPER, "--synthetic", "arg"]);
    }
});

test("runTakImport writes to stdin only when it is given input", () => {
    const { context, spawned } = load();
    const data = new Uint8Array([1, 2, 3]);
    context.runTakImport(["--package"], data, "require");
    context.runTakImport(["--enroll-stdin"], "", "require");
    context.runTakImport(["--status"], null, "try");
    context.runTakImport(["--status"], undefined, "try");
    assert.deepEqual(spawned.map((c) => c.stdin.length), [1, 1, 0, 0]);
    assert.ok(spawned[0].stdin[0] === data, "bytes are passed through as they are");
});

test("the status check asks for privilege but does not need it", async () => {
    const card = load();
    card.context.refreshTakEnrollmentStatus();
    assert.deepEqual(card.spawned[0].argv, [HELPER, "--status"]);
    assert.deepEqual(card.spawned[0].options, { superuser: "try", binary: true, err: "message" });
    assert.deepEqual(card.spawned[0].stdin, []);

    card.spawned[0].resolve(bytes({ ok: true, enrollment_status: {
        configured: true,
        import_service_ready: true,
        cot_url: "<b>synthetic</b>",
        tls: { client_cert: true, client_key: true, ca: false },
        last_updated: "2031-01-01",
    } }));
    await settle();
    assert.deepEqual(card.rows(), [
        ["Enrollment", "configured", "aos-dot active"],
        ["Import service", "ready", "aos-dot active"],
        ["TAK target", "<b>synthetic</b>", "aos-dot unknown"],
        ["TLS material", "cert yes, key yes, CA no", "aos-dot unknown"],
        ["Last updated", "2031-01-01", "aos-dot unknown"],
    ]);
});

test("a failed status check shows not configured with the reason", async () => {
    for (const fail of [
        (c) => c.reject(new Error("synthetic reason")),
        (c) => c.resolve(JSON.stringify({ ok: false, error: "synthetic reason", enrollment_status: { configured: true } })),
    ]) {
        const card = load();
        card.context.refreshTakEnrollmentStatus();
        fail(card.spawned[0]);
        await settle();
        assert.deepEqual(card.rows(), [
            ["Enrollment", "not configured", "aos-dot inactive"],
            ["Import service", "not ready", "aos-dot unknown"],
            ["TAK target", "not set", "aos-dot unknown"],
            ["TLS material", "cert no, key no, CA no", "aos-dot unknown"],
            ["Detail", "synthetic reason", "aos-dot unknown"],
        ]);
        assert.deepEqual(card.status(), ["", ""], "the enrollment message is left alone");
    }
});
