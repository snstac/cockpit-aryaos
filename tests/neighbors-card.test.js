// Offline tests for the nearby nodes card in aryaos.js, run in a Node VM. The
// peers, addresses and coordinates are invented. fetch is a fake, so there is no
// discovery traffic, and the timers never fire.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const SOURCE_PATH = process.env.ARYAOS_JS || path.join(__dirname, "..", "aryaos.js");
const SOURCE = fs.readFileSync(SOURCE_PATH, "utf8");
const PAGE = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");

function makeNode(tag) {
    const children = [];
    return {
        tag,
        children,
        textContent: "",
        appendChild(child) { children.push(child); },
        set innerHTML(html) {
            assert.equal(html, "", "rows are built from nodes, not from markup");
            children.length = 0;
        },
    };
}

function load({ fetch } = {}) {
    const start = SOURCE.indexOf("/* --- AryaOS neighbor discovery --- */");
    const end = SOURCE.indexOf("/* --- Device role card --- */");
    const status = SOURCE.slice(SOURCE.indexOf("function setStatus"), SOURCE.indexOf("/* --- KEY=VALUE"));
    assert.ok(start !== -1 && end > start && status, "section markers are present");

    const elements = new Map();
    const tbody = makeNode("tbody");
    const context = vm.createContext({
        $(id) {
            assert.ok(PAGE.includes(`id="${id}"`), `index.html has an element with id ${id}`);
            if (!elements.has(id))
                elements.set(id, { textContent: "", className: "", querySelector: () => tbody });
            return elements.get(id);
        },
        document: { createElement: makeNode },
        fetch: fetch || (() => assert.fail("no request is expected")),
        setTimeout() {},
    });
    vm.runInContext(status + SOURCE.slice(start, end), context, { filename: SOURCE_PATH });
    return {
        context,
        tbody,
        summary: () => context.$("neighbors-summary").textContent,
        status: () => [context.$("neighbors-status").textContent, context.$("neighbors-status").className],
        rows: () => tbody.children.map((tr) => tr.children.map((td) => td.textContent)),
    };
}

const peer = (extra) => ({ uid: "SYNTHETIC-UID", age_s: 5, ...extra });

test("ages are shown in seconds, minutes or hours", () => {
    const { fmtAge } = load().context;
    for (const [seconds, text] of [
        [0, "0s"], [4.6, "5s"], ["12", "12s"], [59, "59s"], [60, "1m"], [90, "2m"], [3540, "59m"],
        [3600, "1h"], [5400, "2h"], [86400, "24h"],
        [-1, "-"], [undefined, "-"], ["soon", "-"], [Infinity, "-"],
    ])
        assert.equal(fmtAge(seconds), text, String(seconds));
});

test("a node without a known role is shown as base", () => {
    const { roleText } = load().context;
    for (const roles of [undefined, null, {}, { synthetic: true }, { adsb: false, uas: 0 }, { adsb: "yes", uas: "0" }])
        assert.equal(roleText(roles), "base", JSON.stringify(roles));
    for (const on of [true, "true", 1, "1"]) {
        assert.equal(roleText({ adsb: on, synthetic: true }), "ADS-B");
        assert.equal(roleText({ uas: on }), "UAS");
        assert.equal(roleText({ uas: on, adsb: on }), "ADS-B / UAS");
    }
});

test("health lists only what the node reported", () => {
    const { healthText } = load().context;
    assert.equal(healthText({}), "-");
    assert.equal(healthText({ system: {}, services: {} }), "-");
    assert.equal(healthText({ system: { mem_pct: 40 } }), "mem 40%");
    assert.equal(healthText({ services: { "synthetic-a": "failed", "synthetic-b": "inactive" } }), "0/2 svc");
    assert.equal(healthText({
        system: { load1: "0.5", mem_pct: 40, temp_c: 51.5 },
        services: { "synthetic-a": "active", "synthetic-b": "failed", "synthetic-c": "active" },
    }), "load 0.5 | mem 40% | 51.5 C | 2/3 svc");
});

test("a position needs a fix and two numbers", () => {
    const { positionText } = load().context;
    for (const [point, text] of [
        [undefined, "-"], [null, "-"], [{}, "-"],
        [{ lat: 1 }, "-"], [{ lon: 1 }, "-"], [{ lat: "north", lon: 1 }, "-"],
        [{ lat: 1.23456, lon: -2 }, "1.2346, -2.0000"],
        [{ lat: "1.5", lon: "2.5", ce: "10", le: "10" }, "1.5000, 2.5000"],
        [{ lat: 0, lon: 0 }, "0.0000, 0.0000"],
        [{ lat: 1, lon: 2, ce: 9999999, le: 5 }, "no fix"],
        [{ lat: 1, lon: 2, ce: 5, le: "9999999" }, "no fix"],
        [{ lat: 1, lon: 2, ce: 999000 }, "no fix"],
        [{ lat: 1, lon: 2, ce: 998999, le: 998999 }, "1.0000, 2.0000"],
    ])
        assert.equal(positionText(point), text, JSON.stringify(point));
});

test("no peers shows the listening text and an empty table", () => {
    const card = load();
    for (const payload of [{ items: [] }, {}, { ok: true, items: "not a list" }]) {
        card.context.renderNeighbors({ items: [peer()] });
        assert.equal(card.rows().length, 1);
        card.context.renderNeighbors(payload);
        assert.equal(card.summary(), "Listening for AryaOS CoT beacons...");
        assert.deepEqual(card.rows(), []);
        assert.deepEqual(card.status(), ["", "aos-status"]);
    }
});

test("each peer gets one row, recent or old, with or without a position", () => {
    const card = load();
    card.context.renderNeighbors({ items: [
        peer({ host: { name: "synthetic-recent" }, roles: { adsb: true }, point: { lat: 1, lon: 2 }, system: { load1: 1 } }),
        peer({ host: { name: "synthetic-old" }, roles: { synthetic: true }, age_s: 3700 }),
    ] });
    assert.equal(card.summary(), "2 nodes heard on Mesh SA");
    assert.deepEqual(card.rows(), [
        ["synthetic-recent", "ADS-B", "load 1", "1.0000, 2.0000", "5s", "-"],
        ["synthetic-old", "base", "-", "-", "1h", "-"],
    ]);
    card.context.renderNeighbors({ items: [peer()] });
    assert.equal(card.summary(), "1 node heard on Mesh SA");
});

test("a peer is named by host name, then UID, then address", () => {
    const card = load();
    card.context.renderNeighbors({ items: [
        { host: { name: "synthetic-host" }, uid: "SYNTHETIC-UID", source_ip: "192.0.2.1" },
        { host: { name: "" }, uid: "SYNTHETIC-UID", source_ip: "192.0.2.1" },
        { source_ip: "192.0.2.1" },
        {},
    ] });
    assert.deepEqual(card.rows().map((r) => r[0]), ["synthetic-host", "SYNTHETIC-UID", "192.0.2.1", "-"]);
});

test("markup in a peer's fields stays plain text", () => {
    const card = load();
    const markup = "<img src=x onerror=synthetic()>";
    card.context.renderNeighbors({ items: [peer({ host: { name: markup }, system: { load1: markup } })] });
    const [tr] = card.tbody.children;
    assert.equal(tr.children[0].textContent, markup);
    assert.equal(tr.children[2].textContent, "load " + markup);
    for (const td of tr.children) assert.deepEqual(td.children, [], "no cell holds a nested element");
    card.context.renderNeighbors({ ok: false, error: markup });
    assert.equal(card.status()[0], markup);
});

test("an admin address becomes one link", () => {
    const card = load();
    card.context.renderNeighbors({ items: [peer({ host: { admin_url: "https://192.0.2.1:9090/" } })] });
    const [link, ...rest] = card.tbody.children[0].children[5].children;
    assert.deepEqual(rest, []);
    assert.equal(link.tag, "a");
    assert.equal(link.href, "https://192.0.2.1:9090/");
    assert.equal(link.rel, "noopener noreferrer");
    assert.equal(link.textContent, "Open");
});

test("an unavailable cache clears old rows and shows the reason", () => {
    const card = load();
    for (const [payload, reason] of [
        [null, "Could not load neighbors."],
        [{ ok: false }, "Could not load neighbors."],
        [{ ok: false, error: "synthetic reason", items: [peer()] }, "synthetic reason"],
    ]) {
        card.context.renderNeighbors({ items: [peer()] });
        card.context.renderNeighbors(payload);
        assert.equal(card.summary(), "Neighbor cache unavailable.");
        assert.deepEqual(card.rows(), []);
        assert.deepEqual(card.status(), [reason, "aos-status err"]);
    }
    card.context.renderNeighbors({ items: [peer()] });
    assert.deepEqual(card.status(), ["", "aos-status"], "the next good answer clears the error");
});

test("a refresh reads the local cache once and shows any failure", async () => {
    const requests = [];
    let answer;
    const card = load({ fetch: (url, options) => {
        requests.push([url, { ...options }]);
        return answer();
    } });
    const reply = (ok, status, payload) => () => Promise.resolve({ ok, status, json: () => Promise.resolve(payload) });

    answer = reply(true, 200, { ok: true, items: [peer()] });
    await card.context.refreshNeighbors();
    assert.deepEqual(requests, [
        ["/cgi-bin/aryaos-neighbors", { method: "GET", credentials: "same-origin", cache: "no-store" }],
    ]);
    assert.equal(card.rows().length, 1);

    for (const [next, reason] of [
        [reply(false, 503, {}), "HTTP 503"],
        [reply(false, 500, { error: "synthetic error" }), "synthetic error"],
        [reply(true, 200, { ok: false, error: "synthetic refusal" }), "synthetic refusal"],
        [() => Promise.reject(new Error("synthetic network error")), "synthetic network error"],
    ]) {
        answer = next;
        await card.context.refreshNeighbors();
        assert.deepEqual(card.status(), [reason, "aos-status err"]);
        assert.deepEqual(card.rows(), []);
    }
    assert.equal(requests.length, 5);
});
