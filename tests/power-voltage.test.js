// Offline tests for the 5 V rail reading in aryaos.js: parseRailVolts and
// renderRailVolts. The firmware output is invented and the power-volts element is
// a fake. No firmware command, timer or network is used.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const SOURCE_PATH = process.env.ARYAOS_JS || path.join(__dirname, "..", "aryaos.js");
const SOURCE = fs.readFileSync(SOURCE_PATH, "utf8");
const START = "function parseRailVolts(";
const END = "function refreshPowerHealth(";

function load(element = { textContent: "", className: "" }) {
    for (const marker of [START, "function renderRailVolts(", END])
        assert.equal(SOURCE.split(marker).length, 2, "one extraction marker: " + marker);
    const start = SOURCE.indexOf(START);
    const end = SOURCE.indexOf(END);
    assert.ok(start < end, "extraction markers are in order");
    const context = vm.createContext({
        $(id) {
            assert.equal(id, "power-volts");
            return element;
        },
    });
    vm.runInContext(SOURCE.slice(start, end), context, { filename: SOURCE_PATH });
    return { element, parse: context.parseRailVolts, render: context.renderRailVolts };
}

// Other rails come before and after the one that matters.
const output = (reading, name = "EXT5V_V") => [
    "  3V3_SYS_V volt(9)=3.31000000V",
    `     ${name} volt(24)=${reading}V`,
    "      BATT_V volt(25)=0.00700000V",
].join("\n");

test("the reading comes from the EXT5V_V line, in any case", () => {
    const { parse } = load();
    assert.equal(parse(output("5.12345000")), 5.12345);
    assert.equal(parse(output("5.12345000", "ext5v_v")), 5.12345);
    assert.equal(parse(output("5.12345000", "Ext5V_v")), 5.12345);
    assert.equal(parse("EXT5V_V volt(24)= 5V"), 5);
});

test("the class changes at exactly 4.75 V and 4.90 V", () => {
    for (const [reading, text, cls] of [
        ["4.74000000", "5V rail 4.74 V", "bad"],
        ["4.75000000", "5V rail 4.75 V", "warn"],
        ["4.89000000", "5V rail 4.89 V", "warn"],
        ["4.90000000", "5V rail 4.90 V", "ok"],
        ["5.1", "5V rail 5.10 V", "ok"],
    ]) {
        const { element, render } = load();
        render(output(reading));
        assert.equal(element.textContent, text);
        assert.equal(element.className, "aos-power-volts " + cls, reading);
    }
});

test("the class follows the measured value, not the rounded text", () => {
    for (const [reading, text, cls] of [
        ["4.74900000", "5V rail 4.75 V", "bad"],
        ["4.89900000", "5V rail 4.90 V", "warn"],
    ]) {
        const { element, render } = load();
        render(output(reading));
        assert.equal(element.textContent, text);
        assert.equal(element.className, "aos-power-volts " + cls, reading);
    }
});

test("without a reading the result is null", () => {
    const { parse } = load();
    for (const text of ["", null, undefined, "synthetic error", "3V3_SYS_V volt(9)=3.31000000V", "EXT5V_V volt(24)=V"])
        assert.equal(parse(text), null);
});

test("a missing or unreadable reading clears the previous one", () => {
    for (const text of ["", null, undefined, "3V3_SYS_V volt(9)=3.31000000V", "EXT5V_V volt(24)=."]) {
        const { element, render } = load();
        render(output("4.70000000"));
        assert.equal(element.className, "aos-power-volts bad");
        render(text);
        assert.equal(element.textContent, "");
        assert.equal(element.className, "aos-power-volts");
    }
});

test("a page without the element is left alone", () => {
    const { render } = load(null);
    assert.doesNotThrow(() => render(output("5.00000000")));
    assert.doesNotThrow(() => render(""));
});
