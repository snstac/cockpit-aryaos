const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

// Minimal <select>/<option> emulation, just enough to exercise the role
// card's option-rebuild and current-selection logic the way a real DOM
// would: unknown values don't "stick" via .value=, and querySelector finds
// options by their value attribute.
function makeSelect() {
    const children = [];
    return {
        get children() {
            return children;
        },
        set innerHTML(_v) {
            children.length = 0;
            this._value = "";
        },
        appendChild(opt) {
            children.push(opt);
            if (children.length === 1) this._value = opt.value;
        },
        insertBefore(opt, ref) {
            const idx = ref ? children.indexOf(ref) : -1;
            if (idx < 0) children.unshift(opt);
            else children.splice(idx, 0, opt);
        },
        querySelector(sel) {
            const m = /\[value="([^"]*)"\]/.exec(sel);
            if (!m) return null;
            return children.find((c) => c.value === m[1]) || null;
        },
        remove(opt) {
            const idx = children.indexOf(opt);
            if (idx >= 0) children.splice(idx, 1);
        },
        get value() {
            return this._value || "";
        },
        set value(v) {
            this._value = children.some((c) => c.value === v) ? v : "";
        },
    };
}

function makeOption() {
    const opt = { value: "", textContent: "" };
    return opt;
}

// Loads the Device role card's script into a fresh vm context wired to a
// fake <select>/<button>/<div>. `let`/`const` top-level bindings in a vm
// context live in that context's global *lexical* environment, not as own
// properties of the sandbox object -- so every later interaction (setting
// roleData, calling rebuildRoleOptions, reading ROLE_DEFS, ...) must also
// go through vm.runInContext(..., context) against this same context,
// never plain `context.whatever` property access.
function loadRoleCardModule() {
    const sourcePath = process.env.ARYAOS_JS || path.join(__dirname, "..", "aryaos.js");
    const source = fs.readFileSync(sourcePath, "utf8");
    const start = source.indexOf("/* --- Device role card --- */");
    const end = source.indexOf("/* --- Onboarding hotspot");
    assert.notEqual(start, -1, "Device role card section marker is present");
    assert.notEqual(end, -1, "Onboarding hotspot section marker is present");
    const snippet = source.slice(start, end);

    const elements = new Map();
    const select = makeSelect();
    elements.set("role-select", select);
    const applyBtn = { disabled: false };
    elements.set("btn-role-apply", applyBtn);
    elements.set("role-units", { textContent: "" });

    const context = {
        $: (id) => elements.get(id),
        document: {
            createElement: (tag) => {
                assert.equal(tag, "option");
                return makeOption();
            },
        },
    };
    vm.createContext(context);
    vm.runInContext(snippet, context, { filename: sourcePath });

    const run = (code) => vm.runInContext(code, context);
    return { run, select, applyBtn, unitsEl: elements.get("role-units") };
}

// Fixture shaped like a current `aryaos-role list` (post snstac/aryaos#302:
// air = adsb+dji+rid, plus manned/unmanned components) JSON payload.
function newBackendRoleData(capabilities, current) {
    const caps = {
        adsb: { label: "ADS-B / UAT", units: ["readsb", "dump978-fa", "adsbcot", "gdlcot"] },
        ais: { label: "AIS", units: ["ais-catcher", "aiscot"] },
        acars: { label: "ACARS", units: ["acarsdec", "acarscot"] },
        dji: { label: "DJI DroneID", units: ["dronecot-dji"] },
        "wifi-rid": { label: "Wi-Fi Remote ID", units: ["dronecot-wifi"] },
        "ble-rid": { label: "Bluetooth Remote ID", units: ["dronecot-ble"] },
        rid: { label: "Remote ID receiver", units: ["dronecot-dronescout"] },
        sik: { label: "SiK Telemetry", units: ["sikw00fcot"] },
        sapient: { label: "SAPIENT C-UAS", units: ["sapientcot"] },
    };
    return {
        capabilities,
        current,
        caps,
        roles: {
            multi: { units: [...caps.adsb.units, ...caps.ais.units, ...caps.dji.units, ...caps.rid.units, ...caps.sik.units, ...caps.sapient.units] },
            air: { units: [...caps.adsb.units, ...caps.dji.units, ...caps.rid.units] },
            manned: { units: [...caps.adsb.units] },
            unmanned: { units: [...caps.dji.units, ...caps.rid.units] },
            maritime: { units: [...caps.ais.units] },
            cuas: { units: [...caps.dji.units, ...caps.rid.units, ...caps.sik.units, ...caps.sapient.units] },
            relay: { units: [] },
        },
    };
}

// Fixture shaped like a pre-#302 `aryaos-role list`: no manned/unmanned
// keys, and air is still the old "adsb rid" union (no DJI DroneID).
function oldBackendRoleData(capabilities, current) {
    const caps = {
        adsb: { label: "ADS-B / UAT", units: ["readsb", "dump978-fa", "adsbcot", "gdlcot"] },
        ais: { label: "AIS", units: ["ais-catcher", "aiscot"] },
        dji: { label: "DJI DroneID", units: ["dronecot-dji"] },
        rid: { label: "Remote ID receiver", units: ["dronecot-dronescout"] },
        sik: { label: "SiK Telemetry", units: ["sikw00fcot"] },
        sapient: { label: "SAPIENT C-UAS", units: ["sapientcot"] },
    };
    return {
        capabilities,
        current,
        caps,
        roles: {
            multi: { units: [...caps.adsb.units, ...caps.ais.units, ...caps.dji.units, ...caps.rid.units, ...caps.sik.units, ...caps.sapient.units] },
            air: { units: [...caps.adsb.units, ...caps.rid.units] },
            maritime: { units: [...caps.ais.units] },
            cuas: { units: [...caps.dji.units, ...caps.rid.units, ...caps.sik.units, ...caps.sapient.units] },
            relay: { units: [] },
        },
    };
}

test("role card lists Air/Manned/Unmanned before the legacy presets, in G's order", () => {
    const { run, select } = loadRoleCardModule();
    run(`roleData = ${JSON.stringify(newBackendRoleData("adsb dji rid", "air"))};
         rebuildRoleOptions(ROLE_DEFS, new Set(Object.keys(roleData.roles)));`);
    assert.deepEqual(select.children.map((o) => o.value), ["air", "manned", "unmanned", "maritime", "cuas", "multi", "relay"]);
    assert.equal(select.children[0].textContent, "Air — manned + unmanned (ADS-B/UAT + Remote ID + DJI DroneID)");
});

test("current air (adsb dji rid) preselects the Air preset and leaves Apply enabled", () => {
    const { run, select, applyBtn } = loadRoleCardModule();
    run(`roleData = ${JSON.stringify(newBackendRoleData("adsb dji rid", "air"))};
         rebuildRoleOptions(ROLE_DEFS, new Set(Object.keys(roleData.roles)));
         selectCurrentRole();`);
    assert.equal(select.value, "air");
    assert.equal(applyBtn.disabled, false);
});

test("a box stuck on legacy air (adsb rid) after #302 shows Custom, not Air, and disables Apply", () => {
    const { run, select, applyBtn, unitsEl } = loadRoleCardModule();
    // ARYAOS_ROLE was persisted as "air" before the backend redefined air's
    // capabilities; ARYAOS_CAPABILITIES is still the pre-#302 "adsb rid".
    run(`roleData = ${JSON.stringify(newBackendRoleData("adsb rid", "air"))};
         rebuildRoleOptions(ROLE_DEFS, new Set(Object.keys(roleData.roles)));
         selectCurrentRole();`);
    assert.equal(select.value, "custom", "must not silently preselect Air for a non-matching capability set");
    assert.equal(select.querySelector('[value="custom"]').textContent, "Custom (adsb rid)");
    assert.equal(applyBtn.disabled, true, "Apply must be disabled so nothing re-applies without a deliberate choice");

    run("renderRoleUnits();");
    assert.match(unitsEl.textContent, /adsb rid/);
});

test("an old backend without manned/unmanned presets gets those options hidden, not disabled", () => {
    const { run, select } = loadRoleCardModule();
    run(`roleData = ${JSON.stringify(oldBackendRoleData("adsb rid", "air"))};
         rebuildRoleOptions(ROLE_DEFS, new Set(Object.keys(roleData.roles)));`);
    const values = select.children.map((o) => o.value);
    assert.ok(!values.includes("manned"));
    assert.ok(!values.includes("unmanned"));
    assert.deepEqual(values, ["air", "maritime", "cuas", "multi", "relay"]);

    // And the still-matching legacy "air" (adsb rid) preset is correctly
    // preselected on this older backend -- only the new-backend definition
    // of air should ever land on Custom.
    run("selectCurrentRole();");
    assert.equal(select.value, "air");
});

test("capsForRoleUnits recovers unmanned's capability set (dji + rid) from its units alone", () => {
    const { run } = loadRoleCardModule();
    const result = run(`capsForRoleUnits(
        ["dronecot-dji", "dronecot-dronescout"],
        { adsb: { units: ["readsb", "adsbcot"] }, dji: { units: ["dronecot-dji"] }, rid: { units: ["dronecot-dronescout"] } }
    )`);
    assert.deepEqual([...result.caps].sort(), ["dji", "rid"]);
    assert.equal(result.exact, true);
});

test("when aryaos-role list fails entirely, the dropdown degrades to the five legacy presets", () => {
    const { run, select } = loadRoleCardModule();
    run("rebuildRoleOptions(LEGACY_FALLBACK_DEFS, null);");
    assert.deepEqual(select.children.map((o) => o.value), ["multi", "air", "maritime", "cuas", "relay"]);
    assert.equal(select.querySelector('[value="air"]').textContent, "Air — ADS-B 1090/978 aircraft");
});

test("applyRole() is a no-op for the synthetic custom entry", () => {
    const sourcePath = process.env.ARYAOS_JS || path.join(__dirname, "..", "aryaos.js");
    const source = fs.readFileSync(sourcePath, "utf8");
    assert.match(
        source,
        /function applyRole\(\) \{\s*const el = \$\("role-status"\);\s*const role = \$\("role-select"\)\.value;\s*if \(role === "custom"\) return;/,
        "applyRole must bail out before confirm()/spawn() for the custom entry"
    );
});
