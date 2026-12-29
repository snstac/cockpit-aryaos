// Offline tests for locBestTpv and locSky in aryaos.js, which pick the position
// and the satellite report out of gpsd's newline-delimited JSON. Every report is
// invented. Only these two functions run, in a fresh Node VM without a DOM,
// timers, subprocesses or a network.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const SOURCE_PATH = process.env.ARYAOS_JS || path.join(__dirname, "..", "aryaos.js");
const SOURCE = fs.readFileSync(SOURCE_PATH, "utf8");
const START = "function locBestTpv(";
const END = "function showGpsDetail(";

function load() {
    for (const marker of [START, "function locSky(", END])
        assert.equal(SOURCE.split(marker).length, 2, "one extraction marker: " + marker);
    const start = SOURCE.indexOf(START);
    const end = SOURCE.indexOf(END);
    assert.ok(start < end, "extraction markers are in order");
    const context = vm.createContext({});
    vm.runInContext(SOURCE.slice(start, end), context, { filename: SOURCE_PATH });
    // Compare plain copies: the VM's objects have another realm's prototypes.
    const plain = (value) => (value === null ? null : { ...value });
    return {
        best: (out) => plain(context.locBestTpv(out)),
        sky: (out) => plain(context.locSky(out)),
    };
}

const tpv = (tag, mode, lat = 1, lon = 2) => ({ class: "TPV", tag, mode, lat, lon });
const lines = (...reports) => reports
    .map((report) => (typeof report === "string" ? report : JSON.stringify(report))).join("\n");

const VERSION = { class: "VERSION", release: "synthetic" };
const MALFORMED = '{"class":"TPV","mode":3,"lat":9,';

test("the last of the best fixes is chosen from a mixed stream", () => {
    const { best } = load();
    const last = tpv("second-3d", 3, 5, 6);
    assert.deepEqual(best(lines(
        VERSION, "", "   ", MALFORMED,
        tpv("no-fix", 1), tpv("2d", 2),
        tpv("first-3d", 3, 3, 4),
        { class: "SKY", mode: 3, lat: 7, lon: 8 },
        last, "", "not json",
    )), last);
});

test("a lower mode never replaces a 3D fix, before or after it", () => {
    const { best } = load();
    const fix = tpv("3d", 3, 5, 6);
    for (const lower of [tpv("none", 0), tpv("no-fix", 1), tpv("2d", 2)]) {
        assert.deepEqual(best(lines(fix, lower)), fix);
        assert.deepEqual(best(lines(lower, fix)), fix);
    }
});

test("a 2D fix is used when there is nothing better", () => {
    const { best } = load();
    const last = tpv("second-2d", 2, 5, 6);
    assert.deepEqual(best(lines(tpv("first-2d", 2), last, tpv("no-fix", 1))), last);
});

test("a report without a coordinate is not a position, whatever its mode", () => {
    const { best } = load();
    const fix = tpv("2d", 2);
    for (const missing of [
        { class: "TPV", mode: 3, lon: 2 },
        { class: "TPV", mode: 3, lat: 1 },
        { class: "TPV", mode: 3, lat: null, lon: 2 },
        { class: "TPV", mode: 3, lat: 1, lon: null },
    ]) {
        assert.equal(best(lines(missing)), null);
        assert.deepEqual(best(lines(fix, missing)), fix);
    }
});

test("zero is a valid latitude and longitude", () => {
    const { best } = load();
    for (const fix of [tpv("equator", 3, 0, 2), tpv("meridian", 3, 1, 0), tpv("both", 3, 0, 0)])
        assert.deepEqual(best(lines(tpv("earlier", 3), fix)), fix);
});

test("there is no position in an empty stream or one with no eligible fix", () => {
    const { best } = load();
    for (const out of ["", "\n  \n", undefined, null])
        assert.equal(best(out), null);
    assert.equal(best(lines(
        VERSION, MALFORMED, tpv("none", 0), tpv("no-fix", 1),
        { class: "TPV", lat: 1, lon: 2 },
        { class: "SKY", mode: 3, lat: 1, lon: 2 },
    )), null);
});

test("the last satellite report is kept when other lines follow it", () => {
    const { sky } = load();
    const last = { class: "SKY", tag: "second", uSat: 0, nSat: 4 };
    assert.deepEqual(sky(lines(
        VERSION, { class: "SKY", tag: "first", uSat: 9, nSat: 12 }, "", last,
        tpv("3d", 3), "", '{"class":"SKY","uSat":', VERSION,
    )), last);
});

test("there is no satellite report when none is present", () => {
    const { sky } = load();
    for (const out of ["", undefined, null, lines(VERSION, tpv("3d", 3), '{"class":"SKY",', "")])
        assert.equal(sky(out), null);
});
