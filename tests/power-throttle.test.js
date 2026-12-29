// Offline tests for the power pill in aryaos.js: decodeThrottle and
// renderPowerHealth, with the labels they use. The firmware replies are typed in
// here and the elements are fakes. No firmware command, timer or network is used.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const SOURCE_PATH = process.env.ARYAOS_JS || path.join(__dirname, "..", "aryaos.js");
const SOURCE = fs.readFileSync(SOURCE_PATH, "utf8");
const START = "const THROTTLE_LABELS = {";
const END = "/* Live input 5V-rail voltage";

function load() {
    for (const marker of [START, "function decodeThrottle(", "function renderPowerHealth(", END])
        assert.equal(SOURCE.split(marker).length, 2, "one extraction marker: " + marker);
    const start = SOURCE.indexOf(START);
    const end = SOURCE.indexOf(END);
    assert.ok(start < end, "extraction markers are in order");
    const elements = {
        "power-pill": { textContent: "", className: "" },
        "power-warn": { textContent: "", className: "", hidden: true },
    };
    const context = vm.createContext({
        $(id) {
            assert.ok(id in elements, "unexpected element " + id);
            return elements[id];
        },
    });
    vm.runInContext(SOURCE.slice(start, end), context, { filename: SOURCE_PATH });
    return {
        elements,
        pill: elements["power-pill"],
        warn: elements["power-warn"],
        advice: vm.runInContext("POWER_FIX", context),
        render: context.renderPowerHealth,
        decode(hex) {
            const { active, past } = context.decodeThrottle(hex);
            return { active: [...active], past: [...past] };
        },
    };
}

test("current and historical flags are returned in separate lists", () => {
    const { decode } = load();
    // Bits 1 and 2 are set now, bits 16 and 18 have been set since boot.
    assert.deepEqual(decode("0x50006"), {
        active: ["Arm frequency capped", "Currently throttled"],
        past: ["Under-voltage has occurred", "Throttling has occurred"],
    });
});

test("each flag has its own label, and other bits are ignored", () => {
    const { decode } = load();
    for (const [bit, label] of [
        [0, "Under-voltage detected"], [1, "Arm frequency capped"],
        [2, "Currently throttled"], [3, "Soft temperature limit active"],
    ])
        assert.deepEqual(decode("0x" + (2 ** bit).toString(16)), { active: [label], past: [] });
    for (const [bit, label] of [
        [16, "Under-voltage has occurred"], [17, "Arm frequency capping has occurred"],
        [18, "Throttling has occurred"], [19, "Soft temperature limit has occurred"],
    ])
        assert.deepEqual(decode("0x" + (2 ** bit).toString(16)), { active: [], past: [label] });
    assert.deepEqual(decode("0xfff0"), { active: [], past: [] });
    assert.deepEqual(decode("0x0"), { active: [], past: [] });
});

test("no flags is OK, with no warning", () => {
    const { pill, warn, render } = load();
    warn.hidden = false;
    render("throttled=0x0");
    assert.equal(pill.textContent, "Power: OK");
    assert.equal(pill.className, "aos-power-pill ok");
    assert.equal(warn.hidden, true);
});

test("a flag from earlier is a warning since boot, not an active one", () => {
    const { pill, warn, advice, render } = load();
    render("throttled=0x10000");
    assert.equal(pill.textContent, "Power: warning since boot");
    assert.equal(pill.className, "aos-power-pill warn");
    assert.equal(warn.className, "aos-power-warn warn");
    assert.equal(warn.textContent, "⚠ Under-voltage has occurred since boot. " + advice);
    assert.equal(warn.hidden, false);
});

test("an active flag takes precedence over the same flag from earlier", () => {
    const { pill, warn, advice, render } = load();
    render("throttled=0x10001");
    assert.equal(pill.textContent, "Power: under-voltage / throttled");
    assert.equal(pill.className, "aos-power-pill bad");
    assert.equal(warn.className, "aos-power-warn bad");
    assert.equal(warn.textContent, "⚠ Under-voltage detected. " + advice);
    assert.equal(warn.hidden, false);
});

test("several flags are listed together", () => {
    const { warn, advice, render } = load();
    render("throttled=0x50006");
    assert.equal(warn.textContent, "⚠ Arm frequency capped; Currently throttled. " + advice);
    render("throttled=0x50000");
    assert.equal(warn.textContent, "⚠ Under-voltage has occurred; Throttling has occurred since boot. " + advice);
});

test("an active warning goes away when the next reply is not a status", () => {
    for (const reply of ["synthetic error", "", null, undefined]) {
        const { pill, warn, render } = load();
        render("throttled=0x1");
        assert.equal(warn.hidden, false);
        render(reply);
        assert.equal(pill.textContent, "Power: status unavailable");
        assert.equal(pill.className, "aos-power-pill unknown");
        assert.equal(warn.hidden, true);
    }
});

test("a page without the pill or the warning is left alone", () => {
    for (const id of ["power-pill", "power-warn"]) {
        const { elements, render } = load();
        elements[id] = null;
        assert.doesNotThrow(() => render("throttled=0x1"));
        assert.doesNotThrow(() => render(null));
    }
});
