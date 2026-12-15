const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

// Keep aligned with the stock Air image and offline Air payload checks.
const excluded = /(?<![\w-])ais(?![\w-])|ais[-_ ]?catcher|aiscot|maritime|aprs|direwolf|\bsik\b|sikw00f|gdl90|gdlcot|bt[-_ ]pan|bluetooth.{0,4}pan|lincot|acars|sapient|spyserver|gpscot/i;
const missing = ['nfpm', 'dpkg-deb'].filter((command) =>
    spawnSync(command, ['--version']).error?.code === 'ENOENT');

test('built Debian package payload contains only public Air assets and Node-RED controls', {
    skip: missing.length ? `Missing package tools: ${missing.join(', ')}` : false,
}, (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-air-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const deb = path.join(tmp, 'cockpit.deb');
    const payload = path.join(tmp, 'payload');
    execFileSync('nfpm', ['package', '-f', 'nfpm.yaml', '-p', 'deb', '-t', deb], {
        cwd: path.join(__dirname, '..'), env: { ...process.env, VERSION: '2.3.2' },
    });
    execFileSync('dpkg-deb', ['-x', deb, payload]);
    const dir = path.join(payload, 'usr/share/cockpit/aryaos');
    const files = [];
    function walk(current) {
        for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
            const file = path.join(current, entry.name);
            const relative = path.relative(payload, file);
            assert.ok(!excluded.test(relative), `Excluded Air payload path: ${relative}`);
            if (entry.isDirectory()) {
                walk(file);
            } else {
                assert.ok(entry.isFile(), `Unexpected payload member type: ${relative}`);
                files.push(file);
                const content = fs.readFileSync(file, 'utf8');
                // The page may name the legacy service only to display it on
                // an older backend. No legacy assets/routes enter the package.
                const checked = entry.name === 'aryaos.js'
                    ? content.replace(/"lincot"/g, '') : content;
                if (entry.name === 'aryaos.js')
                    assert.equal([...content.matchAll(/"lincot"/g)].length, 8);
                const match = checked.match(excluded);
                assert.ok(!match, `Excluded Air payload term '${match?.[0]}' in ${relative}`);
            }
        }
    }
    walk(payload);
    assert.deepEqual(files.sort(), ['aryaos-basemap.js', 'aryaos.css', 'aryaos.js',
        'index.html', 'manifest.json', 'node-red.html', 'node-red.js']
        .map((name) => path.join(dir, name)).sort());
});
