// Offline tests for the site config form: getKey, setKey, renderForm and
// collectForm from aryaos.js, run in a Node VM with invented config text.
// Every Cockpit call is a recorder, and each test fails if one is made.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const SOURCE_PATH = process.env.ARYAOS_JS || path.join(__dirname, "..", "aryaos.js");
const SOURCE = fs.readFileSync(SOURCE_PATH, "utf8");
const PAGE = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");

const CONFIG = [
    "# Synthetic site config",
    "SYNTHETIC_UNKNOWN=\"keep me\"",
    "COT_URL=udp://192.0.2.1:1111",
    "ARYAOS_COT_OUTPUT_URL=\"tcp://192.0.2.2:2222?a=b\"",
    "ARYAOS_ADSB_DECODER='dump1090_fa'",
    "  indented line that is not a setting",
    "ARYAOS_ADSB_1090_SOURCE=sdr",
    "ARYAOS_ADSB_1090_DEVICE=\"synthetic:1090\"",
    "ARYAOS_UAT_978_DEVICE=synthetic:978",
    "PYTAK_TLS_DONT_VERIFY=1",
    "# Synthetic last comment",
    "",
].join("\n");

// Runs the file from its start up to the TLS card, so the real preamble,
// CONFIG_PATH and configText are in place.
function load(t) {
    const end = SOURCE.indexOf("/* --- TLS card --- */");
    assert.notEqual(end, -1, "TLS card section marker is present");
    const elements = new Map();
    const calls = [];
    const refuse = (name) => (...args) => {
        calls.push([name, ...args]);
        throw new Error("unexpected call: " + name);
    };
    const context = vm.createContext({
        cockpit: {
            file: (name) => Object.fromEntries(
                ["read", "replace", "modify", "watch"].map((m) => [m, refuse(name + " " + m)])),
            spawn: refuse("spawn"),
        },
        document: {
            getElementById(id) {
                assert.ok(PAGE.includes(`id="${id}"`), `index.html has an element with id ${id}`);
                if (!elements.has(id)) elements.set(id, { value: "", checked: false });
                return elements.get(id);
            },
            querySelector: () => ({ insertBefore() {} }),
        },
        setTimeout: refuse("setTimeout"),
    });
    vm.runInContext(SOURCE.slice(0, end), context, { filename: SOURCE_PATH });
    t.after(() => assert.deepEqual(calls, [], "no file, command or timer was used"));
    return {
        getKey: context.getKey,
        setKey: context.setKey,
        field: (id) => context.document.getElementById(id),
        // What the watch callback does with the file's text.
        open(text) {
            context.nextText = text;
            vm.runInContext("configText = nextText; renderForm(configText);", context);
        },
        collect: () => vm.runInContext("collectForm(configText)", context),
    };
}

test("getKey returns the first active value without its outer quotes", (t) => {
    const { getKey } = load(t);
    const text = "#KEY=off\nOTHER_KEY=x\nKEY=\"a 'b' = c\"\nKEY=second\nSINGLE='q'\nEMPTY=\n";
    assert.equal(getKey(text, "KEY"), "a 'b' = c");
    assert.equal(getKey(text, "SINGLE"), "q");
    assert.equal(getKey(text, "EMPTY"), "");
    assert.equal(getKey(text, "MISSING"), null);
    assert.equal(getKey("#KEY=off\n", "KEY"), null);
});

test("setKey changes one line in place and leaves the rest alone", (t) => {
    const { setKey } = load(t);
    const text = "# KEY is explained here\nMY_KEY=1\nKEY=old\nKEY2=2\n";
    assert.equal(setKey(text, "KEY", "new"), "# KEY is explained here\nMY_KEY=1\nKEY=new\nKEY2=2\n");
});

test("setKey turns a commented-out setting on where it stands", (t) => {
    const { setKey } = load(t);
    assert.equal(setKey("A=1\n#KEY=old\nB=2\n", "KEY", "new"), "A=1\nKEY=new\nB=2\n");
    assert.equal(setKey("A=1\n#  KEY=old\nB=2\n", "KEY", "new"), "A=1\nKEY=new\nB=2\n");
});

test("setKey adds a missing setting on its own last line", (t) => {
    const { setKey } = load(t);
    for (const text of ["A=1", "A=1\n", "A=1\n\n\n"])
        assert.equal(setKey(text, "KEY", "new"), "A=1\nKEY=new\n");
});

test("renderForm shows stored values without their quotes", (t) => {
    const form = load(t);
    form.open(CONFIG);
    assert.equal(form.field("cot-output-url").value, "tcp://192.0.2.2:2222?a=b");
    assert.equal(form.field("adsb-decoder").value, "dump1090_fa");
    assert.equal(form.field("adsb-1090-source").value, "sdr");
    assert.equal(form.field("adsb-1090-device").value, "synthetic:1090");
    assert.equal(form.field("uat-978-device").value, "synthetic:978");
    assert.equal(form.field("tls-dont-verify").checked, true);
    assert.equal(form.field("raw-config").value, CONFIG, "the raw view keeps the quotes");
});

test("renderForm falls back to defaults for an empty config", (t) => {
    const form = load(t);
    form.field("adsb-decoder").value = "readsb";
    form.field("adsb-1090-device").value = "stale";
    form.field("tls-dont-verify").checked = true;
    form.open("");
    assert.equal(form.field("cot-output-url").value, "udp+wo://239.2.3.1:6969");
    assert.equal(form.field("adsb-decoder").value, "readsb", "the page's own choice stays");
    assert.equal(form.field("adsb-1090-source").value, "auto");
    assert.equal(form.field("adsb-1090-device").value, "");
    assert.equal(form.field("uat-978-device").value, "auto");
    assert.equal(form.field("tls-dont-verify").checked, false);
});

test("only the value 1 ticks the TLS verify box", (t) => {
    const form = load(t);
    for (const [value, checked] of [["1", true], ["\"1\"", true], ["0", false], ["", false], ["true", false]]) {
        form.open("PYTAK_TLS_DONT_VERIFY=" + value + "\n");
        assert.equal(form.field("tls-dont-verify").checked, checked, "value " + value);
    }
});

test("collectForm resets the local lane and keeps comments and unknown lines", (t) => {
    const form = load(t);
    form.open(CONFIG);
    form.field("cot-output-url").value = "  tcp://192.0.2.9:9999 ";
    form.field("adsb-decoder").value = "readsb";
    form.field("adsb-1090-source").value = "adsbee";
    form.field("adsb-1090-device").value = " synthetic:new ";
    form.field("uat-978-device").value = " off ";
    assert.equal(form.collect(), [
        "# Synthetic site config",
        "SYNTHETIC_UNKNOWN=\"keep me\"",
        "COT_URL=udp+wo://127.0.0.1:28087",
        "ARYAOS_COT_OUTPUT_URL=tcp://192.0.2.9:9999",
        "ARYAOS_ADSB_DECODER=readsb",
        "  indented line that is not a setting",
        "ARYAOS_ADSB_1090_SOURCE=adsbee",
        "ARYAOS_ADSB_1090_DEVICE=synthetic:new",
        "ARYAOS_UAT_978_DEVICE=off",
        "PYTAK_TLS_DONT_VERIFY=1",
        "# Synthetic last comment",
        "",
    ].join("\n"));
});

test("collectForm writes a full set of settings into an empty config", (t) => {
    const form = load(t);
    form.open("");
    assert.equal(form.collect().trim(), [
        "COT_URL=udp+wo://127.0.0.1:28087",
        "ARYAOS_COT_OUTPUT_URL=udp+wo://239.2.3.1:6969",
        "ARYAOS_ADSB_1090_SOURCE=auto",
        "ARYAOS_ADSB_1090_DEVICE=",
        "ARYAOS_UAT_978_DEVICE=auto",
    ].join("\n"), "no decoder and no TLS setting is invented");
});

test("a blank UAT device is saved as auto", (t) => {
    const form = load(t);
    for (const blank of ["", "   "]) {
        form.open(CONFIG);
        form.field("uat-978-device").value = blank;
        assert.equal(form.getKey(form.collect(), "ARYAOS_UAT_978_DEVICE"), "auto");
    }
});

test("the TLS verify box is saved as 1 or 0", (t) => {
    const form = load(t);
    const saved = (text, checked) => {
        form.open(text);
        form.field("tls-dont-verify").checked = checked;
        return form.getKey(form.collect(), "PYTAK_TLS_DONT_VERIFY");
    };
    assert.equal(saved(CONFIG, true), "1");
    assert.equal(saved(CONFIG, false), "0");
    assert.equal(saved("PYTAK_TLS_DONT_VERIFY=0\n", true), "1");
    assert.equal(saved("A=1\n", true), "1");
    assert.equal(saved("A=1\n", false), null, "an unticked box adds no setting");
});

test("an edited raw config is the base, and the form fields still win", (t) => {
    const form = load(t);
    form.open(CONFIG);
    form.field("raw-config").value = "RAW_ONLY=1\nARYAOS_UAT_978_DEVICE=raw\nCOT_URL=raw\n";
    const out = form.collect();
    assert.equal(form.getKey(out, "RAW_ONLY"), "1");
    assert.equal(form.getKey(out, "SYNTHETIC_UNKNOWN"), null, "a line removed there stays removed");
    assert.equal(form.getKey(out, "ARYAOS_UAT_978_DEVICE"), "synthetic:978");
    assert.equal(form.getKey(out, "COT_URL"), "udp+wo://127.0.0.1:28087");
});
