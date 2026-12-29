// Offline tests for the image lookup in aryaos.js: fmtGB and checkImage. The
// image names and sizes are invented, and cockpit.spawn is a fake that only
// records what it was asked to run. No image is looked up, downloaded or read.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const SOURCE_PATH = process.env.ARYAOS_JS || path.join(__dirname, "..", "aryaos.js");
const SOURCE = fs.readFileSync(SOURCE_PATH, "utf8");
const START = "function fmtGB(";
const END = "function downloadImage(";

const IMAGE = { ok: true, tag: "synthetic-1", asset: "synthetic-image.img.xz", size: 1610612736 };
const LABEL = "Image: synthetic-1 — synthetic-image.img.xz (1.50 GB)";
const FALLBACK = " (⚠ no build stamp — showing the newest release)";
const DOWNLOADED = " — already downloaded on this box.";

const settle = () => new Promise((resolve) => setImmediate(resolve));

function load(reply) {
    for (const marker of [START, "function checkImage(", END])
        assert.equal(SOURCE.split(marker).length, 2, "one extraction marker: " + marker);
    const start = SOURCE.indexOf(START);
    const end = SOURCE.indexOf(END);
    assert.ok(start < end, "extraction markers are in order");
    const elements = { "image-status": { name: "image-status" }, "image-info": { textContent: "" } };
    const statuses = [];
    const spawned = [];
    const context = vm.createContext({
        $(id) {
            assert.ok(id in elements, "unexpected element " + id);
            return elements[id];
        },
        setStatus(element, message, ok) {
            assert.equal(element, elements["image-status"]);
            statuses.push([message, ok]);
        },
        cockpit: {
            spawn(args, options) {
                spawned.push([[...args], { ...options }]);
                return reply();
            },
        },
    });
    vm.runInContext(SOURCE.slice(start, end), context, { filename: SOURCE_PATH });
    return { info: elements["image-info"], statuses, spawned, fmtGB: context.fmtGB, check: context.checkImage };
}

async function lookup(reply) {
    const page = load(reply);
    page.check();
    await settle();
    return page;
}

const answers = (data) => () => Promise.resolve(JSON.stringify(data));

test("sizes are shown in GB with two decimals", () => {
    const { fmtGB } = load(answers(IMAGE));
    assert.equal(fmtGB(1610612736), "1.50 GB");
    assert.equal(fmtGB("1610612736"), "1.50 GB");
    assert.equal(fmtGB(1073741824), "1.00 GB");
    assert.equal(fmtGB(0), "0.00 GB");
    assert.equal(fmtGB(undefined), "0.00 GB");
});

test("the lookup asks only for status, once, and is not done until the answer comes", async () => {
    const { spawned, statuses, info } = await lookup(() => new Promise(() => {}));
    assert.deepEqual(spawned, [
        [["aryaos-image-download", "--status"], { superuser: "try", err: "message" }],
    ]);
    assert.deepEqual(statuses, [["Looking up this unit's image…", true]]);
    assert.equal(info.textContent, "");
});

test("a found image shows its name and size, with each annotation on its own", async () => {
    for (const [extra, text] of [
        [{}, LABEL],
        [{ fallback: false, already_downloaded: false }, LABEL],
        [{ fallback: true }, LABEL + FALLBACK],
        [{ already_downloaded: true }, LABEL + DOWNLOADED],
        [{ fallback: true, already_downloaded: true }, LABEL + FALLBACK + DOWNLOADED],
    ]) {
        const { info, statuses, spawned } = await lookup(answers({ ...IMAGE, ...extra }));
        assert.equal(info.textContent, text);
        assert.deepEqual(statuses.slice(1), [["Ready to download.", true]]);
        assert.equal(spawned.length, 1);
    }
});

test("a failed lookup says so and never looks like a success", async () => {
    for (const [name, reply, message] of [
        ["ok is false", answers({ ...IMAGE, ok: false, error: "synthetic error" }), /^Lookup failed: synthetic error$/],
        ["ok is false without a reason", answers({ ...IMAGE, ok: false }), /^Lookup failed: lookup failed$/],
        ["ok is missing", answers({ ...IMAGE, ok: undefined }), /^Lookup failed: lookup failed$/],
        ["malformed JSON", () => Promise.resolve('{"ok":true,'), /^Lookup failed: ./],
        ["no output", () => Promise.resolve(""), /^Lookup failed: lookup failed$/],
        ["rejected with an error", () => Promise.reject(new Error("synthetic refusal")), /^Lookup failed: synthetic refusal$/],
        ["rejected with text", () => Promise.reject("synthetic text"), /^Lookup failed: synthetic text$/],
    ]) {
        const { info, statuses } = await lookup(reply);
        assert.equal(statuses.length, 2, name);
        assert.match(statuses[1][0], message, name);
        assert.equal(statuses[1][1], false, name);
        assert.equal(info.textContent, "", name);
    }
});
