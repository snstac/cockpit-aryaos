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
        refreshServices: () => { context.servicesRefreshed = (context.servicesRefreshed || 0) + 1; },
        refreshAntsdrHealth: () => { context.antsdrRefreshed = (context.antsdrRefreshed || 0) + 1; },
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
        dji: { label: "DJI DroneID", units: ["dronecot-dji"] },
        "wifi-rid": { label: "Wi-Fi Remote ID", units: ["dronecot-wifi"] },
        "ble-rid": { label: "Bluetooth Remote ID", units: ["dronecot-ble"] },
        rid: { label: "Remote ID receiver", units: ["dronecot-dronescout"] },
        sik: { label: "SiK Telemetry", units: ["sikw00fcot"] },
    };
    return {
        capabilities,
        current,
        caps,
        roles: {
            multi: { units: [...caps.adsb.units, ...caps.ais.units, ...caps.dji.units, ...caps.rid.units, ...caps.sik.units] },
            air: { units: [...caps.adsb.units, ...caps.dji.units, ...caps.rid.units] },
            manned: { units: [...caps.adsb.units] },
            unmanned: { units: [...caps.dji.units, ...caps.rid.units] },
            maritime: { units: [...caps.ais.units] },
            cuas: { units: [...caps.dji.units, ...caps.rid.units, ...caps.sik.units] },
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
    };
    return {
        capabilities,
        current,
        caps,
        roles: {
            multi: { units: [...caps.adsb.units, ...caps.ais.units, ...caps.dji.units, ...caps.rid.units, ...caps.sik.units] },
            air: { units: [...caps.adsb.units, ...caps.rid.units] },
            maritime: { units: [...caps.ais.units] },
            cuas: { units: [...caps.dji.units, ...caps.rid.units, ...caps.sik.units] },
            relay: { units: [] },
        },
    };
}

test("role card offers only public presets while retaining old backend tokens", () => {
    const { run, select } = loadRoleCardModule();
    run(`roleData = ${JSON.stringify(newBackendRoleData("adsb dji rid", "air"))};
         rebuildRoleOptions(roleDefsFor(roleData), new Set(Object.keys(roleData.roles)));`);
    assert.deepEqual(select.children.map((o) => o.value), ["air", "manned", "unmanned", "relay"]);
    assert.equal(select.children[0].textContent, "Air — ADS-B 1090/978 aircraft + Remote ID + DJI DroneID");
    assert.equal(select.children[1].textContent, "air-manned — ADS-B, UAT, or both");
});

test("current air (adsb dji rid) preselects the Air preset and leaves Apply enabled", () => {
    const { run, select, applyBtn } = loadRoleCardModule();
    run(`roleData = ${JSON.stringify(newBackendRoleData("adsb dji rid", "air"))};
         rebuildRoleOptions(roleDefsFor(roleData), new Set(Object.keys(roleData.roles)));
         selectCurrentRole();`);
    assert.equal(select.value, "air");
    assert.equal(applyBtn.disabled, false);
});

test("a box stuck on legacy air (adsb rid) after #302 shows Custom, not Air, and disables Apply", () => {
    const { run, select, applyBtn, unitsEl } = loadRoleCardModule();
    // ARYAOS_ROLE was persisted as "air" before the backend redefined air's
    // capabilities; ARYAOS_CAPABILITIES is still the pre-#302 "adsb rid".
    run(`roleData = ${JSON.stringify(newBackendRoleData("adsb rid", "air"))};
         rebuildRoleOptions(roleDefsFor(roleData), new Set(Object.keys(roleData.roles)));
         selectCurrentRole();`);
    assert.equal(select.value, "custom", "must not silently preselect Air for a non-matching capability set");
    assert.equal(select.querySelector('[value="custom"]').textContent, "Custom");
    assert.equal(applyBtn.disabled, true, "Apply must be disabled so nothing re-applies without a deliberate choice");

    run("renderRoleUnits();");
    assert.match(unitsEl.textContent, /do not match a preset/);
});

test("an old backend without manned/unmanned presets gets those options hidden, not disabled", () => {
    const { run, select } = loadRoleCardModule();
    run(`roleData = ${JSON.stringify(oldBackendRoleData("adsb rid", "air"))};
         rebuildRoleOptions(roleDefsFor(roleData), new Set(Object.keys(roleData.roles)));`);
    const values = select.children.map((o) => o.value);
    assert.ok(!values.includes("manned"));
    assert.ok(!values.includes("unmanned"));
    assert.deepEqual(values, ["air", "relay"]);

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

test("when aryaos-role list fails, Apply remains disabled", async () => {
    const { run, select, applyBtn } = loadRoleCardModule();
    run(`var cockpit = {spawn: () => Promise.reject(new Error("no helper"))}; refreshRole();`);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(select.children.map((o) => o.value), ["custom"]);
    assert.equal(applyBtn.disabled, true);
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

// Drives the real refreshRole() with a stubbed cockpit.spawn returning the
// given `aryaos-role list` payload, then waits for the promise chain.
async function refreshWith(run, payload) {
    run(`var cockpit = { spawn: () => Promise.resolve(${JSON.stringify(JSON.stringify(payload))}) };
         refreshRole();`);
    await new Promise((resolve) => setImmediate(resolve));
}

test("refreshRole on the earlier combined preset lists its actual sources", async () => {
    const { run, select } = loadRoleCardModule();
    await refreshWith(run, newBackendRoleData("adsb dji rid", "air"));
    assert.equal(select.querySelector('[value="air"]').textContent,
        "Air — ADS-B 1090/978 aircraft + Remote ID + DJI DroneID");
    assert.equal(select.value, "air");
});

test("refreshRole on a pre-#302 backend (no manned role) shows a legacy Air label that does not claim DJI", async () => {
    const { run, select, applyBtn } = loadRoleCardModule();
    await refreshWith(run, oldBackendRoleData("adsb rid", "air"));
    const air = select.querySelector('[value="air"]');
    assert.equal(air.textContent, "Air — ADS-B 1090/978 aircraft + Remote ID");
    assert.doesNotMatch(air.textContent, /DJI|DroneID|manned/);
    assert.deepEqual(select.children.map((o) => o.value), ["air", "relay"]);
    assert.equal(select.value, "air");
    assert.equal(applyBtn.disabled, false);
    // The shared ROLE_DEFS table itself is untouched for the next refresh.
    assert.equal(run('ROLE_DEFS.find((d) => d.role === "air").label'),
        "air — at least one manned source and one unmanned source");
});

test("legacy Air label falls back to ADS-B only when the old air entry can't be recovered exactly", () => {
    const { run } = loadRoleCardModule();
    const data = oldBackendRoleData("adsb rid", "air");
    data.roles.air.units.push("some-unknown-unit");
    assert.equal(run(`legacyAirLabel(${JSON.stringify(data)})`), "Air — ADS-B 1090/978 aircraft");
    assert.equal(run("legacyAirLabel(null)"), "Air — ADS-B 1090/978 aircraft");
});

test("legacy Air label on an ADS-B-only old air preset names ADS-B only", () => {
    const { run } = loadRoleCardModule();
    const data = oldBackendRoleData("adsb", "air");
    data.roles.air.units = [...data.caps.adsb.units];
    assert.equal(run(`legacyAirLabel(${JSON.stringify(data)})`), "Air — ADS-B 1090/978 aircraft");
});

function canonicalBackend(capabilities, current, current_preset) {
    const data = newBackendRoleData(capabilities, current);
    data.current_preset = current_preset;
    data.roles.air.capabilities = "adsb dji rid";
    data.roles["air-manned"] = { ...data.roles.manned, capabilities: "adsb" };
    data.roles["air-unmanned"] = { ...data.roles.unmanned, capabilities: "dji rid" };
    data.roles.relay.capabilities = "";
    return data;
}

test("canonical backend prefers canonical keys over aliases", async () => {
    const { run, select, applyBtn } = loadRoleCardModule();
    await refreshWith(run, canonicalBackend("adsb", "air-manned", "air-manned"));
    assert.deepEqual(select.children.map((o) => o.value), ["air", "air-manned", "air-unmanned", "relay"]);
    assert.equal(select.children[0].textContent, "air — at least one manned source and one unmanned source");
    assert.equal(select.value, "air-manned");
    assert.equal(applyBtn.disabled, false);
});

test("role refresh redraws off-role health and AntSDR details after reading new caps", async () => {
    const { run } = loadRoleCardModule();
    await refreshWith(run, canonicalBackend("adsb", "air-manned", "air-manned"));
    assert.equal(run("servicesRefreshed"), 1);
    assert.equal(run("antsdrRefreshed"), 1);
});

test("explicit backend preset caps select UAT-only without guessing from units", async () => {
    const data = canonicalBackend("uat", "air-manned", "air-manned");
    data.roles["air-manned"].capabilities = "uat";
    const { run, select, applyBtn } = loadRoleCardModule();
    await refreshWith(run, data);
    assert.deepEqual(select.children.map((o) => o.value), ["air", "air-manned", "air-unmanned", "relay"]);
    assert.match(select.querySelector('[value="air-manned"]').textContent, /UAT/);
    assert.equal(select.value, "air-manned");
    assert.equal(applyBtn.disabled, false);
});

test("a custom mixed-source setup reports air but does not select the air preset", async () => {
    const { run, select, applyBtn, unitsEl } = loadRoleCardModule();
    await refreshWith(run, canonicalBackend("uat ble-rid", "air", ""));
    assert.equal(select.value, "custom");
    assert.equal(applyBtn.disabled, true);
    assert.match(unitsEl.textContent, /^Current device role: air\./);
});
