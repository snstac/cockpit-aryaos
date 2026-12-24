// Offline tests for the site-wide certificate card in aryaos.js: readPem and
// installTls, run in a Node VM with a fake FileReader and a Cockpit recorder.
// The "PEM" texts are invented placeholders, not keys or certificates. The
// recorder stores a label in place of a text, so a failure never prints one.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const SOURCE_PATH = process.env.ARYAOS_JS || path.join(__dirname, "..", "aryaos.js");
const SOURCE = fs.readFileSync(SOURCE_PATH, "utf8");
const PAGE = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");

const CONFIG_PATH = "/etc/aryaos/aryaos-config.txt";
const DIR = "/etc/aryaos/tls";
const pem = (label) => `Synthetic header\n-----BEGIN SYNTHETIC ${label}-----\nplaceholder\n-----END SYNTHETIC ${label}-----\n`;
const TEXTS = { cert: pem("ONE"), key: pem("TWO"), ca: pem("THREE") };
const CERT_LINE = `PYTAK_TLS_CLIENT_CERT=${DIR}/client.pem\n`;
const KEY_LINE = `PYTAK_TLS_CLIENT_KEY=${DIR}/client.key\n`;
const CA_LINE = `PYTAK_TLS_CLIENT_CAFILE=${DIR}/ca.pem\n`;

const MKDIR = `spawn mkdir -p ${DIR}`;
const WRITE = {
    cert: [`replace ${DIR}/client.pem <cert>`, `mode 0644 ${DIR}/client.pem`],
    key: [`replace ${DIR}/client.key <key>`, `mode 0640 ${DIR}/client.key`],
    ca: [`replace ${DIR}/ca.pem <ca>`, `mode 0644 ${DIR}/ca.pem`],
};
const SAVE = `replace ${CONFIG_PATH} <config>`;
const LIST = `spawn ls -l ${DIR}`;

const settle = () => new Promise((resolve) => setImmediate(resolve));

// failAt: the number of the Cockpit call that is refused, counted from 0.
function load({ config = "A=1\n", failAt = -1 } = {}) {
    const end = SOURCE.indexOf("/* --- TAK connection import");
    assert.notEqual(end, -1, "TAK connection section marker is present");
    const elements = new Map();
    const calls = [];
    const written = [];
    const answer = (what, options, privilege = "require") => {
        assert.equal(options.superuser, privilege, what);
        calls.push(what);
        return calls.length - 1 === failAt
            ? Promise.reject(new Error("synthetic refusal"))
            : Promise.resolve(what === LIST ? "total 0\n-rw-r--r-- 1 q q 1 Jan 1 00:00 client.pem\n" : "");
    };
    const context = vm.createContext({
        cockpit: {
            file: (name, options) => ({
                replace(text) {
                    const known = Object.keys(TEXTS).find((k) => TEXTS[k] === text);
                    if (name === CONFIG_PATH) written.push(text);
                    return answer(`replace ${name} <${name === CONFIG_PATH ? "config" : known}>`, options);
                },
            }),
            spawn(argv, options) {
                if (argv[0] !== "/bin/sh")
                    return answer("spawn " + argv.join(" "), options, argv[0] === "ls" ? "try" : "require");
                assert.equal(argv.length, 3);
                assert.equal(argv[1], "-c");
                const m = /^chmod (\d+) '([^']+)'; chgrp tak-certs '([^']+)' 2>\/dev\/null \|\| true$/.exec(argv[2]);
                assert.ok(m && m[2] === m[3], "one chmod and one chgrp of the same path");
                return answer(`mode ${m[1]} ${m[2]}`, options);
            },
        },
        document: {
            getElementById(id) {
                assert.ok(PAGE.includes(`id="${id}"`), `index.html has an element with id ${id}`);
                if (!elements.has(id)) elements.set(id, { value: "", checked: false, textContent: "", files: [] });
                return elements.get(id);
            },
            querySelector: () => ({ insertBefore() {} }),
        },
        FileReader: class {
            readAsText(file) {
                setImmediate(() => {
                    if (file.unreadable) return this.onerror();
                    this.result = file.text;
                    this.onload();
                });
            }
        },
        setTimeout() {},
        nextText: config,
    });
    vm.runInContext(SOURCE.slice(0, end), context, { filename: SOURCE_PATH });
    vm.runInContext("configText = nextText;", context);
    const field = (id) => context.document.getElementById(id);
    return {
        calls,
        written,
        field,
        configText: () => vm.runInContext("configText", context),
        readPem: context.readPem,
        async install(files) {
            for (const [name, file] of Object.entries(files))
                field("tls-" + name).files = [typeof file === "string" ? { text: file } : file];
            context.installTls();
            for (let i = 0; i < 40; i += 1) await settle();
            const { textContent, className } = field("tls-status");
            for (const text of Object.values(TEXTS))
                assert.ok(!textContent.includes(text), "the status never shows file contents");
            return [textContent, className];
        },
    };
}

const failed = (message) => ["Failed: " + message, "aos-status err"];
const INSTALLED = ["Certificates installed. Save & restart sensors to apply.", "aos-status ok"];

test("readPem resolves an absent file to null and returns PEM text unchanged", async () => {
    const { readPem } = load();
    assert.equal(await readPem({}, "synthetic file"), null);
    assert.equal(await readPem({ files: [] }, "synthetic file"), null);
    assert.ok(await readPem({ files: [{ text: TEXTS.cert }] }, "synthetic file") === TEXTS.cert);
});

test("installing with no file chosen is refused before any call", async () => {
    const card = load();
    assert.deepEqual(await card.install({}), failed("choose at least one PEM file"));
    assert.deepEqual(card.calls, []);
});

test("a file that is not PEM is refused by name before any call", async () => {
    for (const [name, label] of [["cert", "client certificate"], ["key", "client key"], ["ca", "CA chain"]]) {
        const card = load();
        const status = await card.install({ ...TEXTS, [name]: "synthetic binary bundle" });
        assert.deepEqual(status, failed(label + " is not PEM (convert .p12 with openssl pkcs12 first)"));
        assert.deepEqual(card.calls, []);
    }
});

test("a file that cannot be read is refused by name before any call", async () => {
    for (const [name, label] of [["cert", "client certificate"], ["key", "client key"], ["ca", "CA chain"]]) {
        const card = load();
        const status = await card.install({ ...TEXTS, [name]: { unreadable: true } });
        assert.deepEqual(status, failed("could not read " + label));
        assert.deepEqual(card.calls, []);
    }
});

test("half of a certificate pair is refused when the other half is not configured", async () => {
    const other = { cert: CERT_LINE, key: KEY_LINE };
    for (const half of ["cert", "key"]) {
        // The half that is configured is the one being replaced, so it does not help.
        for (const config of ["A=1\n", other[half], "#" + other[half === "cert" ? "key" : "cert"]]) {
            const card = load({ config });
            const status = await card.install({ [half]: TEXTS[half], ca: TEXTS.ca });
            assert.deepEqual(status, failed("client certificate and key must both be present"));
            assert.deepEqual(card.calls, []);
            assert.equal(card.configText(), config);
        }
    }
});

test("a pair and a CA are written in order with their modes, then the config", async () => {
    const card = load();
    assert.deepEqual(await card.install(TEXTS), INSTALLED);
    assert.deepEqual(card.calls, [MKDIR, ...WRITE.cert, ...WRITE.key, ...WRITE.ca, SAVE, LIST]);
    const next = "A=1\n" + CERT_LINE + KEY_LINE + CA_LINE;
    assert.deepEqual(card.written, [next]);
    assert.equal(card.configText(), next);
    assert.equal(card.field("raw-config").value, next);
    assert.equal(card.field("tls-current").textContent, "Installed: client.pem");
});

test("one half can be replaced when the other half is already configured", async () => {
    const config = `PYTAK_TLS_CLIENT_CERT=/synthetic/old.pem\nPYTAK_TLS_CLIENT_KEY=/synthetic/old.key\n`;
    let card = load({ config });
    assert.deepEqual(await card.install({ cert: TEXTS.cert }), INSTALLED);
    assert.deepEqual(card.calls, [MKDIR, ...WRITE.cert, SAVE, LIST]);
    assert.deepEqual(card.written, [CERT_LINE + "PYTAK_TLS_CLIENT_KEY=/synthetic/old.key\n"]);

    card = load({ config });
    assert.deepEqual(await card.install({ key: TEXTS.key }), INSTALLED);
    assert.deepEqual(card.calls, [MKDIR, ...WRITE.key, SAVE, LIST]);
    assert.deepEqual(card.written, ["PYTAK_TLS_CLIENT_CERT=/synthetic/old.pem\n" + KEY_LINE]);
});

test("a CA chain can be installed on its own", async () => {
    const card = load();
    assert.deepEqual(await card.install({ ca: TEXTS.ca }), INSTALLED);
    assert.deepEqual(card.calls, [MKDIR, ...WRITE.ca, SAVE, LIST]);
    assert.deepEqual(card.written, ["A=1\n" + CA_LINE]);
});

test("the first refused step stops everything after it, the config included", async () => {
    const steps = [MKDIR, ...WRITE.cert, ...WRITE.key, ...WRITE.ca, SAVE];
    for (let failAt = 0; failAt < steps.length; failAt += 1) {
        const card = load({ failAt });
        assert.deepEqual(await card.install(TEXTS), failed("synthetic refusal"), steps[failAt]);
        assert.deepEqual(card.calls, steps.slice(0, failAt + 1));
        assert.equal(card.configText(), "A=1\n", "the page keeps the old config: " + steps[failAt]);
    }
});
