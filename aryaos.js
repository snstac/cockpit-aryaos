/*
 * AryaOS Site — site-wide TAK configuration Cockpit plugin.
 * Edits /etc/aryaos/aryaos-config.txt (inherited by every PyTAK gateway via
 * EnvironmentFile), installs site-wide TLS certs, restarts the sensor fleet.
 *
 * Copyright Sensors & Signals LLC https://www.snstac.com/
 * SPDX-License-Identifier: Apache-2.0
 */
/* global cockpit */
"use strict";

const CONFIG_PATH = "/etc/aryaos/aryaos-config.txt";
const TLS_DIR = "/etc/aryaos/tls";
const TLS_GROUP = "tak-certs";
// Gateways shown in the services card and restarted on save. AOS_SERVICES in
// the site config supplies non-position services. Reconcile the position
// publisher against systemd even if an older inventory names both.
const DEFAULT_SERVICES = ["cotbridge", "adsbcot", "dronecot", "gutcheck", "readsb"];

const $ = (id) => document.getElementById(id);
const configFile = cockpit.file(CONFIG_PATH, { superuser: "try" });
let configText = "";

// Operational state belongs at the top of the cockpit, ahead of configuration.
document.querySelector(".aos-main").insertBefore($("card-services"), $("card-location"));

function setStatus(el, msg, ok) {
    el.textContent = msg;
    el.className = "aos-status " + (ok ? "ok" : "err");
    if (ok) setTimeout(() => { el.textContent = ""; }, 6000);
}

/* --- KEY=VALUE editing that preserves comments and unknown lines --- */
function getKey(text, key) {
    const m = text.match(new RegExp("^" + key + "=(.*)$", "m"));
    if (!m) return null;
    return m[1].replace(/^["']|["']$/g, "");
}

function setKey(text, key, value) {
    const line = key + "=" + value;
    const re = new RegExp("^#?\\s*" + key + "=.*$", "m");
    if (re.test(text)) return text.replace(re, line);
    return text.replace(/\n*$/, "\n") + line + "\n";
}

function serviceList(text) {
    const raw = getKey(text || "", "AOS_SERVICES");
    if (raw === null) return DEFAULT_SERVICES;
    return raw.trim() ? raw.trim().split(/\s+/) : [];
}

// An upgrade can precede the overlay upgrade. A saved inventory can still
// name the retired publisher, so inspect the manager before choosing one.
function resolvedServiceList(text) {
    const explicit = getKey(text || "", "AOS_SERVICES");
    const listed = serviceList(text);
    const positionInventory = listed.filter((unit) => unit === "gutcheck" || unit === "lincot");
    // An explicit inventory without either publisher deliberately excludes both.
    if (explicit !== null && !positionInventory.length) return Promise.resolve(listed);
    const units = ["gutcheck", "lincot"];
    const inspect = (unit) => Promise.all([
        cockpit.spawn(["systemctl", "show", "-p", "LoadState", "--value", unit + ".service"],
            { superuser: "try", err: "message" }).then((s) => s.trim() === "loaded", () => false),
        cockpit.spawn(["systemctl", "is-active", unit + ".service"],
            { superuser: "try", err: "message" }).then((s) => s.trim() === "active", () => false),
    ]);
    return Promise.all(units.map(inspect)).then(([gutcheck, legacy]) => {
        const selected = gutcheck[1] ? "gutcheck" : legacy[1] ? "lincot" :
            positionInventory.find((unit) => unit === "gutcheck" && gutcheck[0] ||
                unit === "lincot" && legacy[0]) ||
            (gutcheck[0] ? "gutcheck" : legacy[0] ? "lincot" : null);
        // One publisher in both the fallback table and Save-and-restart.
        return listed.filter((unit) => unit !== "gutcheck" && unit !== "lincot")
            .concat(selected ? [selected] : []);
    });
}

/* --- Config card --- */
function renderForm(text) {
    $("cot-output-url").value = getKey(text, "ARYAOS_COT_OUTPUT_URL") || "udp+wo://239.2.3.1:6969";
    const dec = getKey(text, "ARYAOS_ADSB_DECODER");
    if (dec) $("adsb-decoder").value = dec;
    $("adsb-1090-source").value = getKey(text, "ARYAOS_ADSB_1090_SOURCE") || "auto";
    $("adsb-1090-device").value = getKey(text, "ARYAOS_ADSB_1090_DEVICE") || "";
    $("uat-978-device").value = getKey(text, "ARYAOS_UAT_978_DEVICE") || "auto";
    $("tls-dont-verify").checked = (getKey(text, "PYTAK_TLS_DONT_VERIFY") || "") === "1";
    $("raw-config").value = text;
}

function collectForm(text) {
    let out = $("raw-config").value !== configText ? $("raw-config").value : text;
    out = setKey(out, "COT_URL", "udp+wo://127.0.0.1:28087");
    out = setKey(out, "ARYAOS_COT_OUTPUT_URL", $("cot-output-url").value.trim());
    if ($("adsb-decoder").value) out = setKey(out, "ARYAOS_ADSB_DECODER", $("adsb-decoder").value);
    out = setKey(out, "ARYAOS_ADSB_1090_SOURCE", $("adsb-1090-source").value);
    out = setKey(out, "ARYAOS_ADSB_1090_DEVICE", $("adsb-1090-device").value.trim());
    out = setKey(out, "ARYAOS_UAT_978_DEVICE", $("uat-978-device").value.trim() || "auto");
    if ($("tls-dont-verify").checked) out = setKey(out, "PYTAK_TLS_DONT_VERIFY", "1");
    else if (getKey(out, "PYTAK_TLS_DONT_VERIFY") !== null) out = setKey(out, "PYTAK_TLS_DONT_VERIFY", "0");
    return out;
}

function saveConfig(restart) {
    const next = collectForm(configText);
    const el = $("save-status");
    return cockpit.spawn(["/usr/local/sbin/aryaos-site-output", $("cot-output-url").value.trim()],
        { superuser: "require", err: "message" })
        .then(() => cockpit.file(CONFIG_PATH, { superuser: "require" }).replace(next))
        .then(() => {
            configText = next;
            renderForm(next);
            if (!restart) {
                setStatus(el, "Saved.", true);
                return;
            }
            return resolvedServiceList(next).then((units) => {
                if (!units.length) {
                    setStatus(el, "Saved; no sensor services to restart.", true);
                    return refreshServices();
                }
                return cockpit.spawn(["systemctl", "try-restart", "--"].concat(units),
                    { superuser: "require", err: "message" })
                    .then(() => setStatus(el, "Saved; sensor services restarted.", true))
                    .then(refreshServices);
            });
        })
        .catch((ex) => setStatus(el, "Failed: " + (ex.message || ex), false));
}

/* --- TLS card --- */
function readPem(input, label) {
    return new Promise((resolve, reject) => {
        const f = input.files && input.files[0];
        if (!f) return resolve(null);
        const r = new FileReader();
        r.onerror = () => reject(new Error("could not read " + label));
        r.onload = () => {
            const text = String(r.result);
            if (!text.includes("-----BEGIN"))
                return reject(new Error(label + " is not PEM (convert .p12 with openssl pkcs12 first)"));
            resolve(text);
        };
        r.readAsText(f);
    });
}

function installTls() {
    const el = $("tls-status");
    Promise.all([
        readPem($("tls-cert"), "client certificate"),
        readPem($("tls-key"), "client key"),
        readPem($("tls-ca"), "CA chain"),
    ]).then(([cert, key, ca]) => {
        if (!cert && !key && !ca)
            throw new Error("choose at least one PEM file");
        if ((cert && !key && !tlsConfigured("KEY")) || (key && !cert && !tlsConfigured("CERT")))
            throw new Error("client certificate and key must both be present");

        const writes = [];
        const put = (name, content, mode) => {
            const path = TLS_DIR + "/" + name;
            writes.push(() =>
                cockpit.file(path, { superuser: "require" }).replace(content)
                    .then(() => cockpit.spawn(
                        ["/bin/sh", "-c",
                         "chmod " + mode + " '" + path + "'; " +
                         "chgrp " + TLS_GROUP + " '" + path + "' 2>/dev/null || true"],
                        { superuser: "require", err: "message" })));
            return path;
        };

        let next = configText;
        if (cert) next = setKey(next, "PYTAK_TLS_CLIENT_CERT", put("client.pem", cert, "0644"));
        if (key) next = setKey(next, "PYTAK_TLS_CLIENT_KEY", put("client.key", key, "0640"));
        if (ca) next = setKey(next, "PYTAK_TLS_CLIENT_CAFILE", put("ca.pem", ca, "0644"));

        return cockpit.spawn(["mkdir", "-p", TLS_DIR], { superuser: "require", err: "message" })
            .then(() => writes.reduce((p, w) => p.then(w), Promise.resolve()))
            .then(() => cockpit.file(CONFIG_PATH, { superuser: "require" }).replace(next))
            .then(() => {
                configText = next;
                renderForm(next);
                setStatus(el, "Certificates installed. Save & restart sensors to apply.", true);
                showCurrentTls();
            });
    }).catch((ex) => setStatus(el, "Failed: " + (ex.message || ex), false));
}

function tlsConfigured(which) {
    return getKey(configText, "PYTAK_TLS_CLIENT_" + which) !== null;
}

function showCurrentTls() {
    cockpit.spawn(["ls", "-l", TLS_DIR], { superuser: "try", err: "ignore" })
        .then((out) => {
            const files = out.split("\n").filter((l) => l.includes(".pem") || l.includes(".key"));
            $("tls-current").textContent = files.length
                ? "Installed: " + files.map((l) => l.trim().split(/\s+/).pop()).join(", ")
                : "";
        })
        .catch(() => { $("tls-current").textContent = ""; });
}

/* --- TAK connection import and enrollment status --- */
function renderTakEnrollmentStatus(payload) {
    const tbody = $("tak-enrollment-table").querySelector("tbody");
    const status = payload && payload.enrollment_status ? payload.enrollment_status : {};
    const bool = (value) => value ? "yes" : "no";
    const configured = Boolean(status.configured);
    const serviceReady = Boolean(status.import_service_ready);
    const rows = [
        ["Enrollment", configured ? "configured" : "not configured"],
        ["Import service", serviceReady ? "ready" : "not ready"],
        ["TAK target", status.cot_url || "not set"],
        ["TLS material", [
            "cert " + bool(status.tls && status.tls.client_cert),
            "key " + bool(status.tls && status.tls.client_key),
            "CA " + bool(status.tls && status.tls.ca),
        ].join(", ")],
    ];
    if (status.last_updated) rows.push(["Last updated", status.last_updated]);
    if (status.detail) rows.push(["Detail", status.detail]);
    tbody.innerHTML = "";
    rows.forEach(([name, value], idx) => {
        const tr = document.createElement("tr");
        const tdName = document.createElement("td");
        const dot = document.createElement("span");
        if (idx === 0) dot.className = "aos-dot " + (configured ? "active" : "inactive");
        else if (idx === 1) dot.className = "aos-dot " + (serviceReady ? "active" : "unknown");
        else dot.className = "aos-dot unknown";
        tdName.appendChild(dot);
        tdName.appendChild(document.createTextNode(name));
        const tdValue = document.createElement("td");
        tdValue.textContent = value;
        tr.appendChild(tdName);
        tr.appendChild(tdValue);
        tbody.appendChild(tr);
    });
}

// TAK data-package / enrollment import runs through the authenticated Cockpit
// superuser backend /usr/local/sbin/aryaos-tak-dp-import — NOT the old
// unauthenticated /cgi-bin/aryaos-tak-dp-upload endpoint (which was reachable
// pre-auth from the LAN and the onboarding hotspot = TAK/CoT takeover).
function runTakImport(args, inputBytes, superuser) {
    const proc = cockpit.spawn(["aryaos-tak-dp-import"].concat(args), {
        superuser: superuser,
        binary: true,
        err: "message",
    });
    const done = (inputBytes !== null && inputBytes !== undefined) ? proc.input(inputBytes) : proc;
    return done.then((out) => {
        const text = typeof out === "string" ? out : new TextDecoder().decode(out);
        const payload = JSON.parse(text || "{}");
        if (!payload.ok) throw new Error(payload.error || "Operation failed");
        return payload;
    });
}

function refreshTakEnrollmentStatus() {
    return runTakImport(["--status"], null, "try")
        .then(renderTakEnrollmentStatus)
        .catch((ex) => {
            renderTakEnrollmentStatus({
                enrollment_status: {
                    configured: false,
                    import_service_ready: false,
                    detail: ex.message || String(ex),
                    tls: {},
                },
            });
        });
}

function importDataPackage() {
    const el = $("dp-status");
    const fileInput = $("dp-file");
    const file = fileInput && fileInput.files && fileInput.files[0];
    if (!file) {
        setStatus(el, "Choose a .zip or .dpk connection package first.", false);
        return;
    }
    el.textContent = "Importing package...";
    el.className = "aos-status";
    file.arrayBuffer()
        .then((buf) => runTakImport(["--package"], new Uint8Array(buf), "require"))
        .then((payload) => {
            const target = payload.cot_url || "TAK Server";
            setStatus(el, "Imported " + target + "; COTBridge forwarding updated.", true);
            fileInput.value = "";
            showCurrentTls();
            refreshServices();
            refreshTakEnrollmentStatus();
        })
        .catch((ex) => setStatus(el, "Import failed: " + (ex.message || ex), false));
}

function importEnrollmentUrl() {
    const el = $("dp-status");
    const input = $("dp-enrollment-url");
    const enrollmentUrl = input && input.value ? input.value.trim() : "";
    if (!enrollmentUrl) {
        setStatus(el, "Paste a tak:// enrollment URL first.", false);
        return;
    }
    if (!/^tak:\/\//i.test(enrollmentUrl)) {
        setStatus(el, "Enrollment URL must start with tak://.", false);
        return;
    }
    el.textContent = "Enrolling...";
    el.className = "aos-status";
    // Send the one-time credential over stdin so it never appears in argv or
    // process listings on the appliance.
    runTakImport(["--enroll-stdin"], enrollmentUrl, "require")
        .then((payload) => {
            const target = payload.cot_url || "TAK Server";
            setStatus(el, "Enrolled " + target + "; COTBridge forwarding updated.", true);
            input.value = "";
            showCurrentTls();
            refreshServices();
            refreshTakEnrollmentStatus();
        })
        .catch((ex) => setStatus(el, "Enrollment failed: " + (ex.message || ex), false));
}

/* --- Services card --- */
// The health collector reports every installed gateway, including disabled
// gateways outside this unit's configured role. Keep the service table scoped
// to the literal persisted capabilities, not the role name (which may have
// changed meaning across backend versions). Do not change the update path or
// the legacy AOS_SERVICES restart contract.
const SERVICE_CAPS = {
    adsb: ["readsb", "dump1090-fa", "dump978-fa", "adsbcot"],
    uat: ["dump978-fa", "adsbcot"],
    dji: ["dronecot", "dronecot-dji"],
    "wifi-rid": ["dronecot-wifi"],
    "ble-rid": ["dronecot-ble"],
    rid: ["dronecot-dronescout"],
};
const CORE_SERVICES = ["cotbridge", "gutcheck", "gpsd"];
let positionServices = new Set();

function visibleService(app) {
    // Mixed-version pages must show the publisher the running backend reports.
    if (app === "lincot") return positionServices.has("lincot") && !positionServices.has("gutcheck");
    if (CORE_SERVICES.includes(app)) return true;
    const raw = roleData && typeof roleData.capabilities === "string"
        ? roleData.capabilities : (getKey(configText, "ARYAOS_CAPABILITIES") || "");
    const caps = raw.trim().split(/\s+/).filter(Boolean);
    return caps.some((cap) => (SERVICE_CAPS[cap === "ds101" ? "rid" : cap] || []).includes(app));
}

function refreshServices() {
    cockpit.spawn(["/usr/local/sbin/aryaos-health", "--json"], {
        superuser: "try",
        err: "message",
    })
        .then((output) => {
            const payload = JSON.parse(output);
            renderServiceHealth(Array.isArray(payload.apps) ? payload.apps : []);
        })
        .catch(() => refreshServicesFallback());
}

function renderServiceHealth(apps) {
    positionServices = new Set(apps.map((item) => item.app));
    const tbody = $("svc-table").querySelector("tbody");
    tbody.innerHTML = "";
    apps.filter((item) => visibleService(item.app)).forEach((item) => {
        const tr = document.createElement("tr");
        const dot = document.createElement("span");
        const health = item.health || {};
        const state = health.state || "unknown";
        dot.className = "aos-dot " + state;
        const tdDot = document.createElement("td");
        tdDot.appendChild(dot);
        tdDot.appendChild(document.createTextNode(item.app || "unknown"));
        const tdState = document.createElement("td");
        tdState.textContent = state + (health.detail ? ": " + health.detail : "");
        tr.appendChild(tdDot);
        tr.appendChild(tdState);
        tbody.appendChild(tr);
    });
}

function refreshServicesFallback() {
    return resolvedServiceList(configText).then((units) => {
    positionServices = new Set(units);
    const tbody = $("svc-table").querySelector("tbody");
    tbody.innerHTML = "";
    units.filter(visibleService).forEach((u) => {
        const tr = document.createElement("tr");
        const dot = document.createElement("span");
        dot.className = "aos-dot unknown";
        const tdDot = document.createElement("td");
        tdDot.appendChild(dot);
        tdDot.appendChild(document.createTextNode(u));
        const tdState = document.createElement("td");
        tr.appendChild(tdDot);
        tr.appendChild(tdState);
        tbody.appendChild(tr);
        cockpit.spawn(["systemctl", "is-active", u + ".service"], { err: "ignore" })
            .then((out) => { dot.className = "aos-dot active"; tdState.textContent = out.trim(); })
            .catch((ex) => {
                const state = (ex.message || "").trim() || "not installed";
                dot.className = state === "inactive" || state === "failed" ? "aos-dot inactive" : "aos-dot unknown";
                tdState.textContent = state;
            });
    });
    });
}

/* --- Software updates card --- */
// Preferred path: the aryaos-update helper + oneshot unit shipped by
// aryaos-overlay >= 2.1 (upgrade survives a closed browser session). Older
// images fall back to plain apt under a transient systemd unit.
const UPDATE_HELPER = "/usr/local/sbin/aryaos-update";
const UPDATE_UNIT = "aryaos-update.service";
const APT_APPLY_CMD =
    "DEBIAN_FRONTEND=noninteractive apt-get -y " +
    "-o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold full-upgrade";
let updateRunning = false;
let updatePoller = null;

function updateRow(cells, muted) {
    const tr = document.createElement("tr");
    cells.forEach((text) => {
        const td = document.createElement("td");
        td.textContent = text;
        if (muted) td.className = "aos-muted-cell";
        tr.appendChild(td);
    });
    return tr;
}

function renderUpdateCheck(check) {
    const tbody = $("update-table").querySelector("tbody");
    const summary = $("update-summary");
    tbody.innerHTML = "";
    if (!check) {
        summary.textContent = "Update state unknown — check for updates.";
        $("btn-update-apply").disabled = true;
        return;
    }
    const list = Array.isArray(check.upgradable) ? check.upgradable : [];
    const when = check.checked_at ? " (checked " + check.checked_at + ")" : "";
    if (!list.length) {
        summary.textContent = "Everything is up to date" + when + ".";
        $("btn-update-apply").disabled = true;
    } else {
        summary.textContent = list.length + " update" + (list.length === 1 ? "" : "s") +
            " available" + when + ".";
        $("btn-update-apply").disabled = updateRunning;
    }
    list.slice(0, 30).forEach((p) => {
        tbody.appendChild(updateRow([p.name, (p.current || "?") + " → " + (p.candidate || "?")]));
    });
    if (list.length > 30)
        tbody.appendChild(updateRow(["…", (list.length - 30) + " more"], true));
    if (check.held && check.held.length)
        tbody.appendChild(updateRow(["held back", check.held.join(", ")], true));
}

function refreshUpdateStatus() {
    // status subcommand needs no privileges; absent helper = pre-2.1 image.
    cockpit.spawn([UPDATE_HELPER, "status"], { err: "message" })
        .then((out) => {
            const st = JSON.parse(out);
            $("update-version").textContent = st.aryaos_version ? "AryaOS " + st.aryaos_version : "";
            renderUpdateCheck(st.last_check);
            if (st.reboot_required)
                $("update-summary").textContent += " Reboot required to finish earlier updates.";
        })
        .catch(() => { $("update-version").textContent = ""; });
}

function parseAptUpgradable(out) {
    const list = [];
    out.split("\n").forEach((line) => {
        if (!line.includes("[upgradable from:")) return;
        const name = line.split("/", 1)[0];
        const parts = line.trim().split(/\s+/);
        const m = line.match(/\[upgradable from: ([^\]]+)\]/);
        list.push({ name, current: m ? m[1] : "", candidate: parts[1] || "" });
    });
    return { count: list.length, upgradable: list, held: [] };
}

function checkUpdates() {
    const el = $("update-status");
    $("btn-update-check").disabled = true;
    el.textContent = "Refreshing package lists...";
    el.className = "aos-status";
    cockpit.spawn([UPDATE_HELPER, "check"], { superuser: "require", err: "message" })
        .then((out) => {
            renderUpdateCheck(JSON.parse(out));
            setStatus(el, "Check complete.", true);
        })
        .catch((ex) => {
            if (ex.problem !== "not-found")
                throw ex;
            return cockpit.spawn(
                ["/bin/sh", "-c", "apt-get -qq update >&2 && apt list --upgradable 2>/dev/null"],
                { superuser: "require", err: "message" })
                .then((out) => {
                    renderUpdateCheck(parseAptUpgradable(out));
                    setStatus(el, "Check complete.", true);
                });
        })
        .catch((ex) => setStatus(el, "Check failed: " + (ex.message || ex), false))
        .finally(() => { $("btn-update-check").disabled = false; });
}

function showUpdateLog(unit) {
    return cockpit.spawn(
        ["journalctl", "-u", unit, "--boot", "--no-pager", "-o", "cat", "-n", "400"],
        { superuser: "try", err: "ignore" })
        .then((out) => {
            const log = $("update-log");
            log.hidden = false;
            log.textContent = out;
            log.scrollTop = log.scrollHeight;
        })
        .catch(() => { /* journal may be unreadable for this user */ });
}

function finishApply(el, ok) {
    if (updatePoller) { clearInterval(updatePoller); updatePoller = null; }
    updateRunning = false;
    $("btn-update-check").disabled = false;
    setStatus(el, ok ? "Updates installed." : "Update run failed — see log below.", ok);
    refreshUpdateStatus();
    refreshServices();
}

function pollApply(unit, el, state) {
    state.polls += 1;
    showUpdateLog(unit);
    cockpit.spawn(["systemctl", "is-active", unit], { err: "ignore" })
        .then(() => { state.sawRunning = true; })
        .catch((ex) => {
            const s = (ex.message || "").trim();
            if (s === "activating") {
                state.sawRunning = true;
            } else if (s === "failed") {
                finishApply(el, false);
            } else if (s === "inactive" && (state.sawRunning || state.polls > 10)) {
                // oneshot finished (or never observed running after ~30s)
                finishApply(el, true);
            }
        });
}

function applyUpdates() {
    if (updateRunning) return;
    const el = $("update-status");
    updateRunning = true;
    $("btn-update-apply").disabled = true;
    $("btn-update-check").disabled = true;
    el.textContent = "Installing updates (safe to leave this page)...";
    el.className = "aos-status";
    cockpit.spawn(["systemctl", "cat", UPDATE_UNIT], { err: "ignore" })
        .then(() => cockpit.spawn(["systemctl", "start", "--no-block", UPDATE_UNIT],
            { superuser: "require", err: "message" })
            .then(() => UPDATE_UNIT))
        .catch(() => cockpit.spawn(
            ["systemd-run", "--unit=aryaos-update-run", "--collect", "/bin/sh", "-c", APT_APPLY_CMD],
            { superuser: "require", err: "message" })
            .then(() => "aryaos-update-run.service"))
        .then((unit) => {
            const state = { polls: 0, sawRunning: false };
            updatePoller = setInterval(() => pollApply(unit, el, state), 3000);
        })
        .catch((ex) => {
            updateRunning = false;
            $("btn-update-check").disabled = false;
            $("btn-update-apply").disabled = false;
            setStatus(el, "Could not start update: " + (ex.message || ex), false);
        });
}

/* --- AryaOS neighbor discovery --- */
function truthy(value) {
    return value === true || value === "true" || value === "1" || value === 1;
}

function fmtAge(seconds) {
    const n = Number(seconds);
    if (!Number.isFinite(n) || n < 0) return "-";
    if (n < 60) return Math.round(n) + "s";
    if (n < 3600) return Math.round(n / 60) + "m";
    return Math.round(n / 3600) + "h";
}

function fmtNum(value, digits) {
    const n = Number(value);
    if (!Number.isFinite(n)) return null;
    return n.toFixed(digits);
}

function roleText(roles) {
    const out = [];
    if (truthy(roles && roles.adsb)) out.push("ADS-B");
    if (truthy(roles && roles.uas)) out.push("UAS");
    return out.length ? out.join(" / ") : "base";
}

function healthText(item) {
    const sys = item.system || {};
    const svc = item.services || {};
    const parts = [];
    if (sys.load1) parts.push("load " + sys.load1);
    if (sys.mem_pct) parts.push("mem " + sys.mem_pct + "%");
    if (sys.temp_c) parts.push(sys.temp_c + " C");
    const keys = Object.keys(svc);
    if (keys.length) {
        const active = keys.filter((k) => svc[k] === "active").length;
        parts.push(active + "/" + keys.length + " svc");
    }
    return parts.join(" | ") || "-";
}

function positionText(point) {
    if (!point) return "-";
    const ce = Number(point.ce);
    const le = Number(point.le);
    if (ce >= 999000 || le >= 999000) return "no fix";
    const lat = fmtNum(point.lat, 4);
    const lon = fmtNum(point.lon, 4);
    if (lat === null || lon === null) return "-";
    return lat + ", " + lon;
}

function renderNeighbors(payload) {
    const tbody = $("neighbors-table").querySelector("tbody");
    const summary = $("neighbors-summary");
    const status = $("neighbors-status");
    tbody.innerHTML = "";
    status.textContent = "";
    status.className = "aos-status";

    if (!payload || payload.ok === false) {
        summary.textContent = "Neighbor cache unavailable.";
        setStatus(status, payload && payload.error ? payload.error : "Could not load neighbors.", false);
        return;
    }

    const items = Array.isArray(payload.items) ? payload.items : [];
    summary.textContent = items.length
        ? items.length + " node" + (items.length === 1 ? "" : "s") + " heard on Mesh SA"
        : "Listening for AryaOS CoT beacons...";

    items.forEach((item) => {
        const host = item.host || {};
        const tr = document.createElement("tr");
        [
            host.name || item.uid || item.source_ip || "-",
            roleText(item.roles || {}),
            healthText(item),
            positionText(item.point || {}),
            fmtAge(item.age_s),
        ].forEach((text) => {
            const td = document.createElement("td");
            td.textContent = text;
            tr.appendChild(td);
        });
        const td = document.createElement("td");
        if (host.admin_url) {
            const a = document.createElement("a");
            a.href = host.admin_url;
            a.rel = "noopener noreferrer";
            a.textContent = "Open";
            td.appendChild(a);
        } else {
            td.textContent = "-";
        }
        tr.appendChild(td);
        tbody.appendChild(tr);
    });
}

function refreshNeighbors() {
    return fetch("/cgi-bin/aryaos-neighbors", {
        method: "GET",
        credentials: "same-origin",
        cache: "no-store",
    })
        .then((r) => r.json().then((payload) => {
            if (!r.ok || payload.ok === false) throw new Error(payload.error || ("HTTP " + r.status));
            return payload;
        }))
        .then(renderNeighbors)
        .catch((ex) => renderNeighbors({ ok: false, error: ex.message || String(ex) }));
}

/* --- Device role card --- */
let roleData = null;

const ROLE_DEFS = [
    { role: "air", label: "air — at least one manned source and one unmanned source" },
    { role: "air-manned", label: "air-manned — ADS-B, UAT, or both" },
    { role: "air-unmanned", label: "air-unmanned — Remote ID, DJI DroneID, or both" },
    { role: "relay", label: "relay — routing only" },
];

const ROLE_UNAVAILABLE = [{ role: "custom", label: "Presets unavailable" }];

// A pre-#302 backend (snstac/aryaos before 2c3363b2) lists roles but has no
// manned/unmanned presets, and its "air" is the old "adsb rid" union with no
// DJI DroneID. ROLE_DEFS' Air label would then claim DJI the box will never
// run, so on such a backend the Air label is built from the capabilities the
// backend's own air entry actually carries. Anything that can't be recovered
// exactly falls back to the original ADS-B-only label: never over-claim.
const LEGACY_AIR_LABEL = "Air — ADS-B 1090/978 aircraft";
const AIR_CAP_PARTS = [
    ["adsb", "ADS-B 1090/978 aircraft"],
    ["rid", "Remote ID"],
    ["dji", "DJI DroneID"],
];

function legacyAirLabel(data) {
    const entry = data && data.roles && data.roles.air;
    if (!entry || !data.caps) return LEGACY_AIR_LABEL;
    const { caps, exact } = capsForRoleUnits(entry.units, data.caps);
    const known = new Set(AIR_CAP_PARTS.map(([cap]) => cap));
    if (!exact || !caps.includes("adsb") || caps.some((c) => !known.has(c))) return LEGACY_AIR_LABEL;
    const parts = AIR_CAP_PARTS.filter(([cap]) => caps.includes(cap)).map(([, text]) => text);
    return "Air — " + parts.join(" + ");
}

function roleDefsFor(data) {
    if (!data || !data.roles) return ROLE_UNAVAILABLE;
    return ROLE_DEFS.map((def) => {
        if (data.roles[def.role] && (def.role !== "air" || data.roles["air-manned"])) return def;
        if (def.role === "air") return { role: "air", label: legacyAirLabel(data) };
        const alias = { "air-manned": "manned", "air-unmanned": "unmanned" }[def.role];
        return alias ? { role: alias, label: def.label } : def;
    });
}

// Order-independent, deduped capability set for exact-match comparisons.
function normCapSet(caps) {
    const arr = Array.isArray(caps) ? caps : String(caps || "").trim().split(/\s+/).filter(Boolean);
    return Array.from(new Set(arr)).sort().join(" ");
}

// A role's JSON entry lists only its systemd units, not capability keys. Per
// aryaos-role's cap_units, each capability's unit list is disjoint from every
// other capability's, so a role's capability set can be recovered exactly: a
// capability belongs to the role iff ALL of its units are in the role's unit
// list, and that recovered set is only trustworthy once its union accounts
// for every one of the role's units (nothing left unexplained).
function capsForRoleUnits(roleUnits, capsDef) {
    const unitSet = new Set(roleUnits || []);
    const caps = [];
    const covered = new Set();
    for (const [cap, def] of Object.entries(capsDef || {})) {
        const units = def.units || [];
        if (units.length && units.every((u) => unitSet.has(u))) {
            caps.push(cap);
            units.forEach((u) => covered.add(u));
        }
    }
    return { caps, exact: covered.size === unitSet.size };
}

// Build the <select> options from whichever defs apply, preserving ROLE_DEFS
// order. `supported`, when given, is the set of role keys the backend's own
// JSON reported (roleData.roles) -- options outside it are omitted rather
// than disabled, so an operator can never select a preset (e.g. manned /
// unmanned) the running aryaos-role doesn't actually implement yet.
function rebuildRoleOptions(defs, supported) {
    const select = $("role-select");
    select.innerHTML = "";
    for (const { role, label } of defs) {
        if (supported && !supported.has(role)) continue;
        const opt = document.createElement("option");
        opt.value = role;
        opt.textContent = label;
        select.appendChild(opt);
    }
}

// Pick (or synthesize) the option matching the box's actual current
// capabilities. Never guesses: if ARYAOS_CAPABILITIES doesn't exactly equal
// any preset's capability set -- e.g. a box left on legacy air ("adsb rid")
// after a backend update redefines air's capabilities -- show a synthetic
// "Custom (<caps>)" entry instead of preselecting the nearest-sounding
// preset. "custom" is not a real aryaos-role role, so Apply is disabled
// while it's selected: nothing re-applies anything until the operator
// deliberately picks a real preset.
function selectCurrentRole() {
    const select = $("role-select");
    const stale = select.querySelector('option[value="custom"]');
    if (stale) stale.remove();

    let matched = null;
    if (roleData && roleData.roles && roleData.caps) {
        const curNorm = normCapSet(roleData.capabilities);
        for (const { role } of roleDefsFor(roleData)) {
            const entry = roleData.roles[role];
            if (!entry || !select.querySelector('option[value="' + role + '"]')) continue;
            const { caps, exact } = typeof entry.capabilities === "string"
                ? { caps: entry.capabilities, exact: true }
                : capsForRoleUnits(entry.units, roleData.caps);
            if (exact && normCapSet(caps) === curNorm) {
                matched = role;
                break;
            }
        }
    }

    if (matched) {
        select.value = matched;
    } else if (roleData) {
        const opt = document.createElement("option");
        opt.value = "custom";
        opt.textContent = "Custom";
        select.insertBefore(opt, select.firstChild);
        select.value = "custom";
    }
    updateApplyEnabled();
}

function updateApplyEnabled() {
    $("btn-role-apply").disabled = $("role-select").value === "custom";
}

function renderRoleUnits() {
    const el = $("role-units");
    const role = $("role-select").value;
    if (role === "custom") {
        const current = roleData && roleData.current;
        const airRole = roleData && typeof roleData.current_preset === "string"
            && ["air", "air-manned", "air-unmanned"].includes(current);
        el.textContent = (airRole ? "Current device role: " + current + ". " : "")
            + "The configured sources do not match a preset. To switch, select a preset. Then select Apply role.";
        return;
    }
    if (!roleData || !roleData.roles || !roleData.roles[role]) {
        el.textContent = "";
        return;
    }
    const units = roleData.roles[role].units;
    el.textContent = units.length
        ? "Sensor services for this role: " + units.join(", ")
        : "No sensor services — CoT routing core only.";
}

function refreshRole() {
    cockpit.spawn(["/usr/local/sbin/aryaos-role", "list"], { superuser: "try", err: "message" })
        .then((out) => {
            roleData = JSON.parse(out);
            const supported = roleData.roles ? new Set(Object.keys(roleData.roles)) : null;
            rebuildRoleOptions(roleDefsFor(roleData), supported);
            selectCurrentRole();
            renderRoleUnits();
            refreshServices();
            refreshAntsdrHealth();
        })
        .catch(() => {
            roleData = null;
            rebuildRoleOptions(ROLE_UNAVAILABLE, null);
            updateApplyEnabled();
            $("role-units").textContent = "Role helper unavailable (needs aryaos-overlay >= 2.2).";
        });
}

function applyRole() {
    const el = $("role-status");
    const role = $("role-select").value;
    if (role === "custom") return; // synthetic entry, not a real aryaos-role role
    const label = { manned: "air-manned", unmanned: "air-unmanned" }[role] || role;
    if (!window.confirm("Apply the '" + label + "' preset? Sensor services outside this preset stop and do not start at boot."))
        return;
    const btn = $("btn-role-apply");
    btn.disabled = true;
    cockpit.spawn(["/usr/local/sbin/aryaos-role", "set", role],
        { superuser: "require", err: "message" })
        .then(() => {
            setStatus(el, "Role applied: " + role + ".", true);
            refreshRole();
        })
        .catch((ex) => {
            btn.disabled = false;
            setStatus(el, "Failed: " + (ex.message || ex), false);
        });
}

/* --- Onboarding hotspot (comitup) password card --- */
const COMITUP_CONF = "/etc/comitup.conf";

function setHotspotPassword(password) {
    const el = $("hotspot-status");
    if (password && (password.length < 8 || password.length > 63))
        return setStatus(el, "Password must be 8-63 characters (WPA2).", false);
    const file = cockpit.file(COMITUP_CONF, { superuser: "require" });
    file.read()
        .then((content) => {
            let text = content || "";
            const line = "ap_password: " + password;
            const re = /^#?\s*ap_password:.*$/m;
            if (password) {
                if (re.test(text)) text = text.replace(re, line);
                else text = text.replace(/\n*$/, "\n") + line + "\n";
            } else {
                // Comment the setting out to return to an open AP.
                text = text.replace(re, "# ap_password:");
            }
            return file.replace(text);
        })
        .then(() => cockpit.spawn(["systemctl", "try-restart", "comitup"],
            { superuser: "require", err: "message" }).catch(() => undefined))
        .then(() => {
            $("hotspot-pass").value = "";
            setStatus(el, password
                ? "Hotspot password set. Applies to the next hotspot (reboot to force)."
                : "Hotspot password removed — onboarding AP is open.", true);
        })
        .catch((ex) => setStatus(el, "Failed: " + (ex.message || ex), false));
}

/* --- DHCP-less Ethernet / MANET IPv4LL fallback --- */
function refreshIpv4ll() {
    const detail = $("ipv4ll-detail");
    cockpit.spawn(["aryaos-ipv4ll", "status", "--json"],
        { superuser: "try", err: "message" })
        .then((out) => {
            const data = JSON.parse(out || "{}");
            $("ipv4ll-enabled").checked = Boolean(data.enabled);
            const profiles = Number(data.eligible_profiles || 0);
            const pending = Array.isArray(data.pending_profiles) ? data.pending_profiles : [];
            detail.textContent = profiles + " eligible Ethernet profile" +
                (profiles === 1 ? "" : "s") + (pending.length
                    ? "; pending next activation: " + pending.join(", ")
                    : "; configuration is ready.");
        })
        .catch((ex) => {
            detail.textContent = "IPv4LL helper unavailable: " + (ex.message || ex);
        });
}

function applyIpv4ll() {
    const enabled = $("ipv4ll-enabled").checked;
    const action = enabled ? "enable" : "disable";
    const status = $("ipv4ll-status");
    setStatus(status, "Saving…", true);
    cockpit.spawn(["aryaos-ipv4ll", action],
        { superuser: "require", err: "message" })
        .then((out) => {
            setStatus(status, out.trim() || "Setting saved.", true);
            refreshIpv4ll();
        })
        .catch((ex) => setStatus(status, "Failed: " + (ex.message || ex), false));
}

/* --- Radio control & EMCON card (backed by /usr/local/sbin/aryaos-radio) --- */
function refreshRadioControl() {
    cockpit.spawn(["aryaos-radio", "ap", "status"], { superuser: "try", err: "message" })
        .then((out) => {
            const on = /\bactive\b/.test(out) && /\benabled\b/.test(out);
            const btn = $("btn-ap-toggle");
            btn.dataset.on = on ? "1" : "0";
            btn.textContent = on ? "Disable Wi-Fi hotspot" : "Enable Wi-Fi hotspot";
        }).catch(() => undefined);
    cockpit.spawn(["aryaos-radio", "silence", "status"], { superuser: "try", err: "message" })
        .then((out) => {
            const on = /emcon:\s*ON/i.test(out);
            const btn = $("btn-emcon-toggle");
            btn.dataset.on = on ? "1" : "0";
            btn.textContent = on ? "Disable EMCON (restore radios)" : "Enable EMCON (radio silence)";
        }).catch(() => undefined);
}

function toggleAP() {
    const el = $("ap-control-status");
    const on = $("btn-ap-toggle").dataset.on === "1";
    const action = on ? "off" : "on";
    setStatus(el, on ? "Disabling hotspot…" : "Enabling hotspot…", true);
    cockpit.spawn(["aryaos-radio", "ap", action], { superuser: "require", err: "message" })
        .then((out) => { setStatus(el, out.trim() || "Done.", true); refreshRadioControl(); })
        .catch((ex) => setStatus(el, "Failed: " + (ex.message || ex), false));
}

function toggleEMCON() {
    const el = $("emcon-status");
    const on = $("btn-emcon-toggle").dataset.on === "1";
    const action = on ? "off" : "on";
    if (!on && !window.confirm(
        "Enable EMCON? This rfkill-blocks Wi-Fi and Bluetooth (the box goes radio-silent). " +
        "Ethernet stays up. It persists across reboot until you disable it."))
        return;
    setStatus(el, on ? "Restoring radios…" : "Blocking radios…", true);
    cockpit.spawn(["aryaos-radio", "silence", action], { superuser: "require", err: "message" })
        .then((out) => { setStatus(el, out.split("\n")[0].trim() || "Done.", true); refreshRadioControl(); })
        .catch((ex) => setStatus(el, "Failed: " + (ex.message || ex), false));
}

/* --- Radios (RTL-SDR) card --- */
const RADIO_SERIAL_RE = /^[A-Za-z0-9:._-]{1,32}$/;

function renderRadios(payload) {
    const tbody = $("radios-table").querySelector("tbody");
    tbody.textContent = "";
    const devices = (payload && payload.devices) || [];
    if (!devices.length) {
        const tr = document.createElement("tr");
        const td = document.createElement("td");
        td.colSpan = 5;
        td.textContent = "No RTL-SDR dongles detected.";
        tr.appendChild(td);
        tbody.appendChild(tr);
        return;
    }
    devices.forEach((dev) => {
        const tr = document.createElement("tr");
        [String(dev.index), (dev.vendor + " " + dev.product).trim(), dev.serial || "-"].forEach((text) => {
            const td = document.createElement("td");
            td.textContent = text;
            tr.appendChild(td);
        });
        const tdInput = document.createElement("td");
        const input = document.createElement("input");
        input.type = "text";
        input.placeholder = "stx:1090:0";
        input.setAttribute("list", "radio-serials");
        tdInput.appendChild(input);
        tr.appendChild(tdInput);
        const tdBtn = document.createElement("td");
        const btn = document.createElement("button");
        btn.className = "aos-btn";
        btn.textContent = "Write";
        btn.addEventListener("click", () => writeRadioSerial(dev, input.value.trim(), btn));
        tdBtn.appendChild(btn);
        tr.appendChild(tdBtn);
        tbody.appendChild(tr);
    });
}

function refreshRadios() {
    const el = $("radios-status");
    cockpit.spawn(["/usr/local/sbin/aryaos-sdr", "list"], { superuser: "try", err: "message" })
        .then((out) => renderRadios(JSON.parse(out)))
        .catch((ex) => {
            renderRadios(null);
            setStatus(el, "Scan failed: " + (ex.message || ex), false);
        });
}

function writeRadioSerial(dev, serial, btn) {
    const el = $("radios-status");
    if (!RADIO_SERIAL_RE.test(serial))
        return setStatus(el, "Serial must be 1-32 chars of letters, digits, : . _ -", false);
    if (!window.confirm("Write serial '" + serial + "' to radio #" + dev.index +
        " (" + (dev.serial || "no serial") + ")? SDR services stop briefly; replug the dongle afterwards."))
        return;
    btn.disabled = true;
    cockpit.spawn(["/usr/local/sbin/aryaos-sdr", "set-serial", String(dev.index), serial],
        { superuser: "require", err: "message" })
        .then(() => {
            btn.disabled = false;
            setStatus(el, "Serial written. Replug the dongle (or reboot), then rescan.", true);
            refreshRadios();
        })
        .catch((ex) => {
            btn.disabled = false;
            setStatus(el, "Failed: " + (ex.message || ex), false);
        });
}

/* --- Support bundle card --- */
const SUPPORT_STATE = "/var/lib/aryaos/support-bundle.json";
let supportBundlePath = null;

function fmtSize(bytes) {
    if (!bytes && bytes !== 0) return "";
    if (bytes >= 1048576) return (bytes / 1048576).toFixed(1) + " MB";
    if (bytes >= 1024) return (bytes / 1024).toFixed(0) + " kB";
    return bytes + " B";
}

function renderSupportState(state) {
    if (!state || !state.path) {
        supportBundlePath = null;
        $("btn-support-download").hidden = true;
        $("support-last").textContent = "";
        return;
    }
    supportBundlePath = state.path;
    $("btn-support-download").hidden = false;
    $("support-last").textContent =
        "Last bundle: " + state.path.split("/").pop() +
        " (" + fmtSize(state.size) + ", " + (state.generated_at || "") + ")";
}

function refreshSupportState() {
    cockpit.file(SUPPORT_STATE, { superuser: "try", syntax: JSON }).read()
        .then(renderSupportState)
        .catch(() => renderSupportState(null));
}

function generateSupportBundle() {
    const el = $("support-status");
    const btn = $("btn-support-generate");
    btn.disabled = true;
    setStatus(el, "Collecting diagnostics (up to a minute)...", true);
    cockpit.spawn(["/usr/local/sbin/aryaos-support-bundle"],
        { superuser: "require", err: "message" })
        .then(() => {
            btn.disabled = false;
            setStatus(el, "Bundle ready.", true);
            refreshSupportState();
        })
        .catch((ex) => {
            btn.disabled = false;
            setStatus(el, "Failed: " + (ex.message || ex), false);
        });
}

function downloadSupportBundle() {
    const el = $("support-status");
    if (!supportBundlePath) return;
    cockpit.file(supportBundlePath, { superuser: "require", binary: true, max_read_size: 256 * 1024 * 1024 })
        .read()
        .then((data) => {
            if (!data) throw new Error("bundle not found — generate it again");
            const blob = new Blob([data], { type: "application/gzip" });
            const a = document.createElement("a");
            a.href = URL.createObjectURL(blob);
            a.download = supportBundlePath.split("/").pop();
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(a.href), 30000);
        })
        .catch((ex) => setStatus(el, "Download failed: " + (ex.message || ex), false));
}

/* --- Backup & restore card --- */
const BACKUP_STATE = "/var/lib/aryaos/config-backup.json";
let backupPath = null;

function renderBackupState(state) {
    if (!state || !state.path) {
        backupPath = null;
        $("btn-backup-download").hidden = true;
        $("backup-last").textContent = "";
        return;
    }
    backupPath = state.path;
    $("btn-backup-download").hidden = false;
    $("backup-last").textContent =
        "Last backup: " + state.path.split("/").pop() +
        " (" + fmtSize(state.size) + (state.include_secrets ? ", with secrets" : ", no secrets") + ")";
}

function refreshBackupState() {
    cockpit.file(BACKUP_STATE, { superuser: "try", syntax: JSON }).read()
        .then(renderBackupState)
        .catch(() => renderBackupState(null));
}

function createBackup() {
    const el = $("backup-status");
    const btn = $("btn-backup-create");
    const args = ["/usr/local/sbin/aryaos-config-backup", "backup"];
    if (!$("backup-secrets").checked) args.push("--no-secrets");
    btn.disabled = true;
    setStatus(el, "Creating backup...", true);
    cockpit.spawn(args, { superuser: "require", err: "message" })
        .then(() => {
            btn.disabled = false;
            setStatus(el, "Backup created.", true);
            refreshBackupState();
        })
        .catch((ex) => {
            btn.disabled = false;
            setStatus(el, "Failed: " + (ex.message || ex), false);
        });
}

function downloadBackup() {
    const el = $("backup-status");
    if (!backupPath) return;
    cockpit.file(backupPath, { superuser: "require", binary: true, max_read_size: 256 * 1024 * 1024 })
        .read()
        .then((data) => {
            if (!data) throw new Error("backup not found — create it again");
            const blob = new Blob([data], { type: "application/gzip" });
            const a = document.createElement("a");
            a.href = URL.createObjectURL(blob);
            a.download = backupPath.split("/").pop();
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(a.href), 30000);
        })
        .catch((ex) => setStatus(el, "Download failed: " + (ex.message || ex), false));
}

function restoreBackup() {
    const el = $("backup-status");
    const input = $("restore-file");
    const file = input.files && input.files[0];
    if (!file) return setStatus(el, "Choose a backup archive to restore.", false);
    if (!window.confirm("Restore configuration from " + file.name +
        "? This overwrites the current configuration and reboots is recommended."))
        return;
    const dest = "/var/lib/aryaos/backups/" + file.name.replace(/[^A-Za-z0-9._-]/g, "_");
    const btn = $("btn-restore");
    btn.disabled = true;
    setStatus(el, "Uploading and restoring...", true);
    const reader = new FileReader();
    reader.onerror = () => { btn.disabled = false; setStatus(el, "Could not read the file.", false); };
    reader.onload = () => {
        const bytes = new Uint8Array(reader.result);
        cockpit.spawn(["mkdir", "-p", "/var/lib/aryaos/backups"], { superuser: "require", err: "message" })
            .then(() => cockpit.file(dest, { superuser: "require", binary: true }).replace(bytes))
            .then(() => cockpit.spawn(["/usr/local/sbin/aryaos-config-backup", "restore", dest, "--service"],
                { superuser: "require", err: "message" }))
            .then(() => {
                btn.disabled = false;
                setStatus(el, "Restore complete. Reboot to fully apply.", true);
            })
            .catch((ex) => {
                btn.disabled = false;
                setStatus(el, "Restore failed: " + (ex.message || ex), false);
            });
    };
    reader.readAsArrayBuffer(file);
}

/* --- Reset & decommission card --- */
function hostnameThen(cb) {
    cockpit.file("/etc/hostname").read()
        .then((h) => cb((h || "").trim()))
        .catch(() => cb(""));
}

function wireFactoryReset(hostname) {
    const input = $("reset-confirm");
    const btn = $("btn-factory-reset");
    input.addEventListener("input", () => { btn.disabled = input.value.trim() !== hostname; });
    btn.addEventListener("click", () => {
        if (input.value.trim() !== hostname) return;
        if (!window.confirm("Factory reset " + hostname + " and reboot now? The device will disconnect."))
            return;
        const el = $("reset-status");
        btn.disabled = true;
        // The wipe-network option is passed to the static service via a /run flag file.
        const pre = $("reset-wipe-network").checked
            ? cockpit.spawn(["touch", "/run/aryaos-factory-reset.wipe-network"], { superuser: "require", err: "message" })
            : Promise.resolve();
        pre.then(() => cockpit.spawn(["systemctl", "start", "--no-block", "aryaos-factory-reset.service"],
            { superuser: "require", err: "message" }))
            .then(() => setStatus(el, "Factory reset started — the device is rebooting.", true))
            .catch((ex) => { btn.disabled = false; setStatus(el, "Failed: " + (ex.message || ex), false); });
    });
}

function wireZeroize(hostname) {
    const input = $("zeroize-confirm");
    const btn = $("btn-zeroize");
    const phrase = "ERASE " + hostname;
    input.addEventListener("input", () => { btn.disabled = input.value !== phrase; });
    btn.addEventListener("click", () => {
        if (input.value !== phrase) return;
        if (!window.confirm("ZEROIZE " + hostname + "? You cannot undo Zeroize. Zeroize attempts to delete selected files and credentials and clear device identity. It requests a restart for first-boot setup. Zeroize does not guarantee secure erasure. Flash media can retain old data. Data and credentials can remain even with the default settings. Do not rely on Zeroize alone before the media leaves your control. If you keep saved networks, saved passwords can remain. A failed request to keep networks can leave that option set for a later Zeroize service run in the same boot. Saved connections and the hotspot password can remain even if you leave the checkbox clear."))
            return;
        const el = $("zeroize-status");
        btn.disabled = true;
        const pre = $("zeroize-keep-network").checked
            ? cockpit.spawn(["touch", "/run/aryaos-zeroize.keep-network"], { superuser: "require", err: "message" })
            : Promise.resolve();
        pre.then(() => cockpit.spawn(["systemctl", "start", "--no-block", "aryaos-zeroize.service"],
            { superuser: "require", err: "message" }))
            .then(() => setStatus(el, "Zeroize start request accepted. This does not confirm completion.", true))
            .catch((ex) => { btn.disabled = false; setStatus(el, "Failed: " + (ex.message || ex), false); });
    });
}

/* --- Node-RED admin password card --- */
function setNoderedPassword() {
    const el = $("nodered-status");
    const pass = $("nodered-pass").value;
    const pass2 = $("nodered-pass2").value;
    if (pass.length < 8)
        return setStatus(el, "Password must be at least 8 characters.", false);
    if (pass !== pass2)
        return setStatus(el, "Passwords do not match.", false);
    const btn = $("btn-nodered-pass");
    btn.disabled = true;
    cockpit.spawn(["/usr/local/sbin/aryaos-set-nodered-password"],
        { superuser: "require", err: "message" })
        .input(pass + "\n", false)
        .then(() => {
            btn.disabled = false;
            $("nodered-pass").value = "";
            $("nodered-pass2").value = "";
            setStatus(el, "Password updated; Node-RED restarted.", true);
        })
        .catch((ex) => {
            btn.disabled = false;
            setStatus(el, "Failed: " + (ex.message || ex), false);
        });
}

/* --- Tailscale VPN card --- */
const TAILSCALE = "/usr/bin/tailscale";
let tsLoginProc = null;

function tsButtons(state) {
    $("btn-ts-start").hidden = state !== "NoDaemon";
    $("btn-ts-connect").hidden = state === "NoDaemon" || tsLoginProc !== null;
    $("btn-ts-cancel").hidden = tsLoginProc === null;
    $("btn-ts-down").disabled = state !== "Running";
    $("btn-ts-logout").disabled = state !== "Running" && state !== "Stopped";
}

function refreshTailscale() {
    cockpit.spawn([TAILSCALE, "status", "--json"], { superuser: "try", err: "message" })
        .then((out) => {
            const st = JSON.parse(out);
            const state = st.BackendState || "Unknown";
            const ips = (st.TailscaleIPs || []).join(", ");
            const dns = st.Self && st.Self.DNSName ? st.Self.DNSName.replace(/\.$/, "") : "";
            let text;
            if (state === "Running")
                text = "Connected as " + (dns || "this node") + (ips ? " (" + ips + ")" : "");
            else if (state === "NeedsLogin")
                text = "Not logged in to a tailnet.";
            else if (state === "Stopped")
                text = "Logged in but disconnected.";
            else
                text = "Tailscale state: " + state;
            $("ts-state").textContent = text;
            $("btn-ts-connect").textContent =
                state === "Stopped" ? "Reconnect" : "Connect (get login link)";
            tsButtons(state);
        })
        .catch((ex) => {
            $("ts-state").textContent =
                "Tailscale daemon not running (" + ((ex.message || ex) + "").split("\n")[0] + ")";
            tsButtons("NoDaemon");
        });
}

function tsStartDaemon() {
    const el = $("ts-status");
    cockpit.spawn(["systemctl", "enable", "--now", "tailscaled"],
        { superuser: "require", err: "message" })
        .then(() => {
            setStatus(el, "Tailscale service started.", true);
            refreshTailscale();
        })
        .catch((ex) => setStatus(el, "Failed: " + (ex.message || ex), false));
}

function tsConnect() {
    if (tsLoginProc) return;
    const el = $("ts-status");
    const link = $("ts-login-link");
    link.textContent = "";
    const proc = cockpit.spawn([TAILSCALE, "up"], { superuser: "require", err: "out" });
    tsLoginProc = proc;
    tsButtons("NeedsLogin");
    setStatus(el, "Requesting login link...", true);
    let buf = "";
    let linkShown = false;
    proc.stream((data) => {
        buf += data;
        const m = buf.match(/https:\/\/login\.tailscale\.com\/\S+/);
        if (m && !linkShown) {
            linkShown = true;
            const a = document.createElement("a");
            a.href = m[0];
            a.target = "_blank";
            a.rel = "noopener noreferrer";
            a.textContent = m[0];
            link.textContent = "Open on any signed-in device to authorize this node: ";
            link.appendChild(a);
            setStatus(el, "Waiting for authorization...", true);
        }
    });
    proc.then(() => {
        link.textContent = "";
        setStatus(el, "Connected to tailnet.", true);
    })
        .catch((ex) => {
            if (String(ex.problem || "") !== "cancelled")
                setStatus(el, "Login failed: " + (ex.message || ex), false);
        })
        .then(() => {
            tsLoginProc = null;
            refreshTailscale();
        });
}

function tsCancelLogin() {
    if (tsLoginProc) {
        tsLoginProc.close("cancelled");
        tsLoginProc = null;
        $("ts-login-link").textContent = "";
        setStatus($("ts-status"), "Login cancelled.", true);
        refreshTailscale();
    }
}

function tsDown() {
    const el = $("ts-status");
    cockpit.spawn([TAILSCALE, "down"], { superuser: "require", err: "message" })
        .then(() => {
            setStatus(el, "Disconnected from tailnet.", true);
            refreshTailscale();
        })
        .catch((ex) => setStatus(el, "Failed: " + (ex.message || ex), false));
}

function tsLogout() {
    const el = $("ts-status");
    if (!window.confirm("Log this node out of the tailnet? It will need a new login link to rejoin."))
        return;
    cockpit.spawn([TAILSCALE, "logout"], { superuser: "require", err: "message" })
        .then(() => {
            setStatus(el, "Logged out of tailnet.", true);
            refreshTailscale();
        })
        .catch((ex) => setStatus(el, "Failed: " + (ex.message || ex), false));
}

/* --- init --- */
configFile.watch((content) => {
    configText = content || "";
    renderForm(configText);
    refreshServices();
    showCurrentTls();
    refreshTakEnrollmentStatus();
    refreshNeighbors();
});
$("btn-save").addEventListener("click", () => saveConfig(true));
$("btn-save-only").addEventListener("click", () => saveConfig(false));
$("btn-tls-upload").addEventListener("click", installTls);
$("btn-dp-upload").addEventListener("click", importDataPackage);
$("btn-enrollment-import").addEventListener("click", importEnrollmentUrl);
$("btn-tak-refresh").addEventListener("click", refreshTakEnrollmentStatus);
$("btn-neighbors-refresh").addEventListener("click", refreshNeighbors);
$("btn-update-check").addEventListener("click", checkUpdates);
$("btn-update-apply").addEventListener("click", applyUpdates);
$("btn-support-generate").addEventListener("click", generateSupportBundle);
$("btn-support-download").addEventListener("click", downloadSupportBundle);
$("btn-nodered-pass").addEventListener("click", setNoderedPassword);
$("btn-radios-refresh").addEventListener("click", refreshRadios);
$("role-select").addEventListener("change", () => { renderRoleUnits(); updateApplyEnabled(); });
$("btn-role-apply").addEventListener("click", applyRole);
$("btn-hotspot-save").addEventListener("click", () => setHotspotPassword($("hotspot-pass").value));
$("btn-hotspot-clear").addEventListener("click", () => {
    if (window.confirm("Remove the hotspot password? The onboarding AP will be open."))
        setHotspotPassword("");
});
$("btn-ipv4ll-apply").addEventListener("click", applyIpv4ll);
refreshIpv4ll();
$("btn-ap-toggle").addEventListener("click", toggleAP);
$("btn-emcon-toggle").addEventListener("click", toggleEMCON);
refreshRadioControl();
$("btn-ts-refresh").addEventListener("click", refreshTailscale);
$("btn-ts-start").addEventListener("click", tsStartDaemon);
$("btn-ts-connect").addEventListener("click", tsConnect);
$("btn-ts-cancel").addEventListener("click", tsCancelLogin);
$("btn-ts-down").addEventListener("click", tsDown);
$("btn-ts-logout").addEventListener("click", tsLogout);
$("btn-backup-create").addEventListener("click", createBackup);
$("btn-backup-download").addEventListener("click", downloadBackup);
$("btn-restore").addEventListener("click", restoreBackup);
$("backup-secrets").addEventListener("change", () => {
    $("backup-secrets-warn").hidden = !$("backup-secrets").checked;
});

/* --- OS image backup: pull down this box's own .img.xz --- */
function fmtGB(bytes) {
    return (Number(bytes || 0) / 1073741824).toFixed(2) + " GB";
}
function checkImage() {
    const el = $("image-status");
    setStatus(el, "Looking up this unit's image…", true);
    cockpit.spawn(["aryaos-image-download", "--status"], { superuser: "try", err: "message" })
        .then((out) => {
            const d = JSON.parse(out || "{}");
            if (!d.ok) throw new Error(d.error || "lookup failed");
            const warn = d.fallback ? " (⚠ no build stamp — showing the newest release)" : "";
            $("image-info").textContent =
                `Image: ${d.tag} — ${d.asset} (${fmtGB(d.size)})${warn}` +
                (d.already_downloaded ? " — already downloaded on this box." : "");
            setStatus(el, "Ready to download.", true);
        })
        .catch((ex) => setStatus(el, "Lookup failed: " + (ex.message || ex), false));
}
function downloadImage() {
    const el = $("image-status");
    setStatus(el, "Downloading ~1.5 GB to the box — this takes a few minutes…", true);
    $("btn-image-download").disabled = true;
    cockpit.spawn(["aryaos-image-download"], { superuser: "require", err: "message" })
        .then((out) => {
            const d = JSON.parse((out || "{}").trim().split("\n").pop());
            if (!d.ok) throw new Error(d.error || "download failed");
            setStatus(el, `Saved ${d.path} (${fmtGB(d.size)})${d.cached ? " — already present" : ""}. ` +
                "Copy it off the box, then re-flash from it.", true);
        })
        .catch((ex) => setStatus(el, "Download failed: " + (ex.message || ex), false))
        .finally(() => { $("btn-image-download").disabled = false; });
}
$("btn-image-check").addEventListener("click", checkImage);
$("btn-image-download").addEventListener("click", downloadImage);
hostnameThen((h) => { wireFactoryReset(h); wireZeroize(h); });
refreshUpdateStatus();
refreshSupportState();
refreshRadios();
refreshRole();
refreshTailscale();
refreshBackupState();
setInterval(refreshNeighbors, 8000);

/* --- Location chip: offline North America base map + live position ---
 * Base geometry ships in aryaos-basemap.js (window.ARYAOS_BASEMAP); the marker
 * is projected with the same Web-Mercator transform so it lands exactly. No
 * map tiles are fetched — this works fully offline / in EMCON. */
const LOC_NS = "http://www.w3.org/2000/svg";
const LOC_W = 1000, LOC_H = 640;
let locMapBuilt = false;

function locMercY(lat) {
    return Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI / 180) / 2));
}
function locProject(lon, lat) {
    const bm = window.ARYAOS_BASEMAP;
    const b = bm.bbox, minLon = b[0], minLat = b[1], maxLon = b[2], maxLat = b[3];
    const y0 = locMercY(maxLat), y1 = locMercY(minLat);
    const x = (lon - minLon) / (maxLon - minLon) * LOC_W;
    const y = (locMercY(lat) - y0) / (y1 - y0) * LOC_H;
    return [x, y];
}
function locInView(lon, lat) {
    const b = window.ARYAOS_BASEMAP.bbox;
    return lon >= b[0] && lon <= b[2] && lat >= b[1] && lat <= b[3];
}
function buildLocationMap() {
    if (locMapBuilt) return;
    const bm = window.ARYAOS_BASEMAP, box = $("loc-map");
    if (!bm || !box) return;
    const svg = document.createElementNS(LOC_NS, "svg");
    svg.setAttribute("viewBox", "0 0 " + LOC_W + " " + LOC_H);
    svg.setAttribute("preserveAspectRatio", "xMidYMid meet");
    svg.setAttribute("class", "aos-map-svg");
    const land = document.createElementNS(LOC_NS, "g");
    land.setAttribute("class", "aos-map-land");
    for (const ring of bm.rings) {
        const poly = document.createElementNS(LOC_NS, "polygon");
        poly.setAttribute("points", ring.map((p) => {
            const xy = locProject(p[0], p[1]);
            return xy[0].toFixed(1) + "," + xy[1].toFixed(1);
        }).join(" "));
        land.appendChild(poly);
    }
    svg.appendChild(land);
    const marker = document.createElementNS(LOC_NS, "g");
    marker.id = "loc-marker";
    marker.setAttribute("class", "aos-map-marker");
    marker.style.display = "none";
    const halo = document.createElementNS(LOC_NS, "circle");
    halo.setAttribute("class", "aos-map-halo"); halo.setAttribute("r", "18");
    const dot = document.createElementNS(LOC_NS, "circle");
    dot.setAttribute("class", "aos-map-dot"); dot.setAttribute("r", "8");
    marker.appendChild(halo); marker.appendChild(dot);
    svg.appendChild(marker);
    box.insertBefore(svg, box.firstChild);
    locMapBuilt = true;
}
function locBestTpv(out) {
    let best = null, bestMode = 1;
    (out || "").split("\n").forEach((line) => {
        line = line.trim();
        if (!line) return;
        let o;
        try { o = JSON.parse(line); } catch (e) { return; }
        if (o.class !== "TPV" || o.lat == null || o.lon == null) return;
        const mode = Number(o.mode || 0);
        if (mode >= 2 && mode >= bestMode) { bestMode = mode; best = o; }
    });
    return best;
}
/* Satellite / DOP quality from the gpsd SKY report (nerdy GPS). */
function locSky(out) {
    let sky = null;
    (out || "").split("\n").forEach((line) => {
        line = line.trim();
        if (!line) return;
        let o;
        try { o = JSON.parse(line); } catch (e) { return; }
        if (o.class === "SKY") sky = o;
    });
    return sky;
}
/* Render the nerdy GPS line: fix, sats used/seen, HDOP, speed, altitude. */
function showGpsDetail(tpv, sky) {
    const el = $("loc-gps");
    if (!el) return;
    if (!tpv) { el.textContent = ""; el.hidden = true; return; }
    const parts = [];
    const mode = Number(tpv.mode || 0);
    parts.push(mode >= 3 ? "3D fix" : mode >= 2 ? "2D fix" : "no fix");
    if (sky && sky.uSat != null) parts.push(sky.uSat + "/" + (sky.nSat != null ? sky.nSat : "?") + " sats");
    const hdop = (sky && sky.hdop != null) ? sky.hdop : tpv.hdop;
    if (hdop != null) parts.push("HDOP " + Number(hdop).toFixed(1));
    if (tpv.altHAE != null || tpv.altMSL != null)
        parts.push((Number(tpv.altHAE != null ? tpv.altHAE : tpv.altMSL)).toFixed(0) + " m");
    if (tpv.speed != null) parts.push((Number(tpv.speed)).toFixed(1) + " m/s");
    el.textContent = parts.join(" · ");
    el.hidden = false;
}
function showLocation(lat, lon, source) {
    const coordsEl = $("loc-coords"), srcEl = $("loc-source"), emptyEl = $("loc-map-empty");
    const marker = $("loc-marker");
    if (lat == null || lon == null || !Number.isFinite(lat) || !Number.isFinite(lon)) {
        if (marker) marker.style.display = "none";
        if (emptyEl) { emptyEl.textContent = "No position available"; emptyEl.style.display = ""; }
        if (coordsEl) coordsEl.textContent = "—";
        if (srcEl) srcEl.textContent = source || "";
        return;
    }
    buildLocationMap();
    const inView = locInView(lon, lat);
    const m = $("loc-marker");
    if (m) {
        const xy = locProject(lon, lat);
        m.setAttribute("transform", "translate(" + xy[0].toFixed(1) + " " + xy[1].toFixed(1) + ")");
        m.style.display = "";
    }
    if (emptyEl) emptyEl.style.display = "none";
    if (coordsEl) coordsEl.textContent = fmtNum(lat, 4) + ", " + fmtNum(lon, 4);
    if (srcEl) srcEl.textContent = source + (inView ? "" : " — off the North America map");
}
function locStaticFallback() {
    const lat = parseFloat(getKey(configText, "STATIC_LAT"));
    const lon = parseFloat(getKey(configText, "STATIC_LON"));
    if (Number.isFinite(lat) && Number.isFinite(lon) && !(lat === 0 && lon === 0))
        showLocation(lat, lon, "Configured position (no GPS fix)");
    else
        showLocation(null, null, "No GPS fix and no configured position.");
}
function refreshLocation() {
    buildLocationMap();
    // gpspipe starts with VERSION/DEVICE/WATCH, then emits TPV/SKY. Eight
    // reports retain both position and satellite detail while avoiding the
    // extra reporting cycles that made an already-fixed receiver look slow.
    cockpit.spawn(["gpspipe", "--json", "-n", "8"], { err: "message" })
        .then((out) => {
            const t = locBestTpv(out);
            if (!t) { showGpsDetail(null); locStaticFallback(); return; }
            showLocation(t.lat, t.lon, t.mode >= 3 ? "GPS fix (3D)" : "GPS fix (2D)");
            showGpsDetail(t, locSky(out));
        })
        .catch(() => { showGpsDetail(null); locStaticFallback(); });
}
$("btn-loc-refresh").addEventListener("click", refreshLocation);
buildLocationMap();
refreshLocation();
setInterval(refreshLocation, 15000);

/* --- Power health: decode `vcgencmd get_throttled` and warn on under-voltage ---
 * The Pi 5 wants a 5V/5A (27W) supply; on a weaker one (e.g. a big GaN charger
 * that only does 5V/3A) it browns out under SDR + CPU load. Bit meanings match
 * /usr/local/sbin/get_throttled.sh. No superuser needed if pi is in `video`. */
const THROTTLE_LABELS = {
    0: "Under-voltage detected",
    1: "Arm frequency capped",
    2: "Currently throttled",
    3: "Soft temperature limit active",
    16: "Under-voltage has occurred",
    17: "Arm frequency capping has occurred",
    18: "Throttling has occurred",
    19: "Soft temperature limit has occurred",
};
const POWER_FIX = "The Raspberry Pi 5 needs a 5V/5A (27 W) USB-C PD supply. " +
    "High-wattage GaN chargers often provide only 5V/3A, which browns out under SDR + CPU load.";
function decodeThrottle(hex) {
    const v = parseInt(hex, 16) || 0;
    const active = [], past = [];
    [0, 1, 2, 3].forEach((b) => { if (v & (1 << b)) active.push(THROTTLE_LABELS[b]); });
    [16, 17, 18, 19].forEach((b) => { if (v & (1 << b)) past.push(THROTTLE_LABELS[b]); });
    return { active, past };
}
function renderPowerHealth(text) {
    const pill = $("power-pill"), warn = $("power-warn");
    if (!pill || !warn) return;
    if (!text || !/throttled=0x/i.test(text)) {
        pill.textContent = "Power: status unavailable";
        pill.className = "aos-power-pill unknown";
        warn.hidden = true;
        return;
    }
    const d = decodeThrottle(text.split("=")[1]);
    if (d.active.length) {
        pill.textContent = "Power: under-voltage / throttled";
        pill.className = "aos-power-pill bad";
        warn.className = "aos-power-warn bad";
        warn.textContent = "⚠ " + d.active.join("; ") + ". " + POWER_FIX;
        warn.hidden = false;
    } else if (d.past.length) {
        pill.textContent = "Power: warning since boot";
        pill.className = "aos-power-pill warn";
        warn.className = "aos-power-warn warn";
        warn.textContent = "⚠ " + d.past.join("; ") + " since boot. " + POWER_FIX;
        warn.hidden = false;
    } else {
        pill.textContent = "Power: OK";
        pill.className = "aos-power-pill ok";
        warn.hidden = true;
    }
}
/* Live input 5V-rail voltage (vcgencmd pmic_read_adc EXT5V_V) — the most direct
 * supply-margin measure: ~5.0V under load is healthy; sag toward the ~4.63V
 * under-voltage trip means a marginal supply/cable. Not on all firmware. */
function parseRailVolts(text) {
    const m = (text || "").match(/EXT5V_V.*?=\s*([\d.]+)/i);
    return m ? parseFloat(m[1]) : null;
}
function renderRailVolts(text) {
    const el = $("power-volts");
    if (!el) return;
    const v = parseRailVolts(text);
    if (v == null || !isFinite(v)) { el.textContent = ""; el.className = "aos-power-volts"; return; }
    let cls = "ok";
    if (v < 4.75) cls = "bad"; else if (v < 4.9) cls = "warn";
    el.textContent = "5V rail " + v.toFixed(2) + " V";
    el.className = "aos-power-volts " + cls;
    el.title = "Input 5V rail (vcgencmd pmic_read_adc EXT5V_V). ~5.0 V is healthy; " +
        "below 4.75 V is marginal — expect brownouts under load. Best checked under load.";
}
function refreshPowerHealth() {
    cockpit.spawn(["sh", "-c", "vcgencmd get_throttled; echo '==='; vcgencmd pmic_read_adc EXT5V_V 2>/dev/null || true"],
        { superuser: "try", err: "message" })
        .then((out) => {
            const parts = (out || "").split("===");
            renderPowerHealth((parts[0] || "").trim());
            renderRailVolts((parts[1] || "").trim());
        })
        .catch(() => { renderPowerHealth(null); renderRailVolts(null); });
}
$("btn-loc-refresh").addEventListener("click", refreshPowerHealth);
refreshPowerHealth();
setInterval(refreshPowerHealth, 15000);

/* --- Safe mode: brownout / crash-loop fail-safe banner + restore controls ---
 * Reads `aryaos-safe-mode status`; when the box has latched safe mode (USB
 * peripherals off, sensors withheld), show a prominent banner and let the admin
 * hot-restore or restore-and-reboot. */
function renderSafeMode(out) {
    const banner = $("safe-mode-banner");
    if (!banner) return;
    const on = /safe-mode:\s*ON/i.test(out || "");
    banner.hidden = !on;
    if (on) {
        const m = (out || "").match(/reason:\s*(.+)/i);
        $("safe-mode-reason").textContent = m ? m[1].trim() : "";
    }
}
function refreshSafeMode() {
    cockpit.spawn(["aryaos-safe-mode", "status"], { superuser: "try", err: "message" })
        .then(renderSafeMode)
        .catch(() => { const b = $("safe-mode-banner"); if (b) b.hidden = true; });
}
function exitSafeMode(reboot) {
    const st = $("safe-mode-status");
    setStatus(st, reboot ? "Clearing safe mode and rebooting…" : "Restoring — re-powering USB and sensors…", true);
    $("btn-safe-restore").disabled = true;
    $("btn-safe-restore-reboot").disabled = true;
    cockpit.spawn(["aryaos-safe-mode", "off"].concat(reboot ? ["--reboot"] : []),
        { superuser: "require", err: "message" })
        .then(() => { if (!reboot) { setStatus(st, "Restored — USB re-powered, sensors restarting.", true); refreshSafeMode(); } })
        .catch((ex) => setStatus(st, "Failed: " + (ex.message || ex), false))
        .finally(() => {
            if (!reboot) { $("btn-safe-restore").disabled = false; $("btn-safe-restore-reboot").disabled = false; }
        });
}
$("btn-safe-restore").addEventListener("click", () => exitSafeMode(false));
$("btn-safe-restore-reboot").addEventListener("click", () => {
    if (window.confirm("Reboot the box to restore from safe mode?")) exitSafeMode(true);
});
refreshSafeMode();
setInterval(refreshSafeMode, 15000);

/* --- AntSDR (DJI DroneID) feed health ---
 * An AntSDR E200 (alphafox02 firmware) pushes DJI DroneID to dronecot over
 * Ethernet (:52002); its USB-serial is only the config console. `aryaos-antsdr
 * -health --json` reports whether the SDR is reachable and the feed socket is
 * established. The card stays hidden on boxes with no AntSDR (status "down"). */
function renderAntsdrHealth(json) {
    const card = $("card-antsdr"), pill = $("antsdr-pill"), warn = $("antsdr-warn");
    if (!card || !pill || !warn) return;
    if (!visibleService("dronecot-dji")) { card.hidden = true; return; }
    let d = null;
    try { d = json ? JSON.parse(json) : null; } catch (e) { d = null; }
    if (!d || d.status === "down") { card.hidden = true; return; }  // no AntSDR here
    card.hidden = false;
    if (d.status === "ok") {
        pill.textContent = "AntSDR: DroneID feed active (" + d.antsdr_ip + " → :" + d.feed_port + ")";
        pill.className = "aos-power-pill ok";
        warn.hidden = true;
    } else {  // degraded: reachable but no feed
        pill.textContent = "AntSDR: reachable, no DroneID feed";
        pill.className = "aos-power-pill warn";
        warn.className = "aos-power-warn warn";
        warn.textContent = "⚠ " + d.antsdr_ip + " is up but not pushing DroneID on :" +
            d.feed_port + ". Normal if no DJI drone is in range; if one is present the AntSDR " +
            "app may be stalled — open the console with aryaos-antsdr-console (login root/analog).";
        warn.hidden = false;
    }
}
function refreshAntsdrHealth() {
    cockpit.spawn(["aryaos-antsdr-health", "--json", "--quiet"], { superuser: "try", err: "message" })
        .then(renderAntsdrHealth)
        .catch(() => renderAntsdrHealth(null));
}
$("btn-antsdr-refresh").addEventListener("click", refreshAntsdrHealth);
refreshAntsdrHealth();
setInterval(refreshAntsdrHealth, 15000);
