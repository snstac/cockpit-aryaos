// Values that an operator types are saved exactly as typed. "$$", "$&" and
// similar are special in a String.replace() replacement text, so these tests run
// setKey and setHotspotPassword from aryaos.js with them. The code runs in a Node
// VM, the values are invented, and Cockpit is a fake that stores nothing.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const SOURCE_PATH = process.env.ARYAOS_JS || path.join(__dirname, "..", "aryaos.js");
const SOURCE = fs.readFileSync(SOURCE_PATH, "utf8");
const VALUES = ["synthetic$$pass", "$$$$$$$$", "synthetic$&pass", "$`synthetic$'", "synthetic$1$2", "synthetic$pass", "synthetic\\n"];

function section(from, to) {
    const start = SOURCE.indexOf(from);
    const end = SOURCE.indexOf(to, start);
    assert.ok(start !== -1 && end !== -1, "section markers are present: " + from);
    return SOURCE.slice(start, end);
}

test("setKey saves a value exactly as typed", () => {
    const context = vm.createContext({});
    vm.runInContext(section("function getKey", "function serviceList"), context, { filename: SOURCE_PATH });
    for (const value of VALUES) {
        for (const line of ["KEY=old", "#KEY=old"])
            assert.equal(context.setKey(`A=1\n${line}\nB=2\n`, "KEY", value), `A=1\nKEY=${value}\nB=2\n`);
        assert.equal(context.setKey("A=1\n", "KEY", value), `A=1\nKEY=${value}\n`);
    }
});

test("a hotspot password is saved exactly as typed", async () => {
    for (const password of VALUES) {
        for (const [before, after] of [
            ["ap_name: q\nap_password: old-synthetic\nweb: q\n", `ap_name: q\nap_password: ${password}\nweb: q\n`],
            ["ap_name: q\n# ap_password: old-synthetic\n", `ap_name: q\nap_password: ${password}\n`],
            ["ap_name: q\n", `ap_name: q\nap_password: ${password}\n`],
        ]) {
            const saved = [];
            const context = vm.createContext({
                $: () => ({}),
                setStatus() {},
                cockpit: {
                    file: () => ({
                        read: () => Promise.resolve(before),
                        replace: (text) => { saved.push(text); return Promise.resolve(); },
                    }),
                    spawn: () => Promise.resolve(""),
                },
            });
            vm.runInContext(section("/* --- Onboarding hotspot", "/* --- DHCP-less"), context, { filename: SOURCE_PATH });
            context.setHotspotPassword(password);
            await new Promise((resolve) => setImmediate(resolve));
            assert.deepEqual(saved, [after]);
        }
    }
});
