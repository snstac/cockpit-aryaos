// Offline tests for showGpsDetail in aryaos.js, the line under the map that sums
// up the fix. The reports are invented and the loc-gps element is a fake. Only
// this function runs, in a fresh Node VM without gpsd, timers or a network.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const SOURCE_PATH = process.env.ARYAOS_JS || path.join(__dirname, "..", "aryaos.js");
const SOURCE = fs.readFileSync(SOURCE_PATH, "utf8");
const START = "function showGpsDetail(";
const END = "function showLocation(";

function load(element = { textContent: "stale", hidden: true }) {
    for (const marker of [START, END])
        assert.equal(SOURCE.split(marker).length, 2, "one extraction marker: " + marker);
    const start = SOURCE.indexOf(START);
    const end = SOURCE.indexOf(END);
    assert.ok(start < end, "extraction markers are in order");
    const context = vm.createContext({
        $(id) {
            assert.equal(id, "loc-gps");
            return element;
        },
    });
    vm.runInContext(SOURCE.slice(start, end), context, { filename: SOURCE_PATH });
    return { element, show: context.showGpsDetail };
}

function shown(tpv, sky) {
    const { element, show } = load();
    show(tpv, sky);
    assert.equal(element.hidden, false);
    return element.textContent;
}

const FIX = { mode: 3, altHAE: 123.6, altMSL: 98.2, hdop: 7.77, speed: 1.26 };
const SKY = { uSat: 9, nSat: 14, hdop: 0.86 };

test("a 3D fix shows every field, rounded for display", () => {
    assert.equal(shown(FIX, SKY), "3D fix · 9/14 sats · HDOP 0.9 · 124 m · 1.3 m/s");
});

test("height above the ellipsoid and the satellite report's HDOP win", () => {
    const text = shown(FIX, SKY);
    assert.doesNotMatch(text, /98 m/);
    assert.doesNotMatch(text, /HDOP 7\.8/);
});

test("a 2D fix falls back to the position report's HDOP and sea-level height", () => {
    const tpv = { mode: 2, altMSL: 98.2, hdop: 7.77 };
    assert.equal(shown(tpv, { uSat: 4, nSat: 11 }), "2D fix · 4/11 sats · HDOP 7.8 · 98 m");
    assert.equal(shown(tpv, null), "2D fix · HDOP 7.8 · 98 m");
    assert.equal(shown(tpv), "2D fix · HDOP 7.8 · 98 m");
});

test("zero satellites used and an unknown number seen are both shown", () => {
    assert.equal(shown({ mode: 3 }, { uSat: 0 }), "3D fix · 0/? sats");
    assert.equal(shown({ mode: 3 }, { uSat: 0, nSat: 0 }), "3D fix · 0/0 sats");
});

test("zero is a reading, not a missing field", () => {
    const tpv = { mode: 3, altHAE: 0, altMSL: 98.2, hdop: 7.77, speed: 0 };
    assert.equal(shown(tpv, { hdop: 0 }), "3D fix · HDOP 0.0 · 0 m · 0.0 m/s");
});

test("fields that no report carries are left out", () => {
    assert.equal(shown({ mode: 3 }, { nSat: 14 }), "3D fix");
    assert.equal(shown({ mode: 2, speed: 12 }, {}), "2D fix · 12.0 m/s");
    assert.equal(shown({ mode: 3, altHAE: 123.6 }), "3D fix · 124 m");
});

test("losing the fix clears and hides the line, even with a satellite report", () => {
    for (const sky of [undefined, SKY]) {
        const { element, show } = load();
        show(FIX, SKY);
        assert.equal(element.hidden, false);
        show(null, sky);
        assert.equal(element.textContent, "");
        assert.equal(element.hidden, true);
    }
});

test("a page without the element is left alone", () => {
    const { show } = load(null);
    assert.doesNotThrow(() => show(FIX, SKY));
    assert.doesNotThrow(() => show(null));
});
