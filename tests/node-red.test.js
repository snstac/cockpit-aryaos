const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const read = (name) => fs.existsSync(path.join(root, name)) ? fs.readFileSync(path.join(root, name), 'utf8') : '';
const legacy = ['aryaos', '415'].join('');

test('only the dedicated menu page contains Node-RED controls', () => {
    const manifest = JSON.parse(read('manifest.json'));
    assert.equal(manifest.menu['node-red']?.label, 'Node-RED');
    assert.equal(manifest.menu['node-red'].path, 'node-red.html');
    assert.match(read('node-red.html'), /<script src="node-red.js"/);
    assert.match(read('nfpm.yaml'), /\/usr\/share\/cockpit\/aryaos\/node-red\.html/);
    assert.match(read('nfpm.yaml'), /\/usr\/share\/cockpit\/aryaos\/node-red\.js/);
    assert.doesNotMatch(read('index.html') + read('aryaos.js'), /node-?red/i);
});

test('the retired password is absent from operator-facing plugin files', () => {
    for (const name of fs.readdirSync(root).filter((name) => /\.(html|js|json|md|css)$/i.test(name))) {
        assert.ok(!read(name).toLowerCase().includes(legacy), `${name} contains the retired password`);
    }
});

const tick = () => new Promise((resolve) => setImmediate(resolve));
function fixture(initial) {
    let state = initial;
    const calls = [], els = {}, failures = {};
    const html = read('node-red.html');
    for (const [, attrs, id, after] of html.matchAll(/<[^>]*?([^>]*?)\bid="([^"]+)"([^>]*)>/g)) {
        els[id] = { hidden: /\bhidden\b/.test(attrs + after), disabled: /\bdisabled\b/.test(attrs + after), open: false,
            addEventListener(event, fn) { assert.equal(event, 'click'); this.click = fn; } };
    }
    let poll;
    const cockpit = {
        spawn(args, opts) {
            calls.push([Array.from(args), opts?.superuser]);
            if (args[1] === 'show') {
                return state instanceof Error ? Promise.reject(state) : Promise.resolve(state);
            }
            if (args[0].endsWith('aryaos-set-nodered-password')) {
                const process = failures.password ? Promise.reject(new Error('helper failed')) : Promise.resolve();
                process.input = (input, stream) => calls.push(['stdin', input, stream]);
                return process;
            }
            if (failures.change) return Promise.reject(new Error('change failed'));
            state = args[1] === 'enable' ? unit('active', 'enabled') : unit('inactive', 'disabled');
            return Promise.resolve();
        },
    };
    assert.ok(read('node-red.js'), 'dedicated page script is missing');
    vm.runInNewContext(read('node-red.js'), { document: { getElementById: (id) => els[id] }, cockpit,
        setInterval(fn) { poll = fn; }, TextEncoder });
    return { els, calls, failures, async change(next) { state = next; await poll(); } };
}

const unit = (active, enabled, load = 'loaded') => `LoadState=${load}\nActiveState=${active}\nUnitFileState=${enabled}\n`;

test('missing unit or unreadable state offers no controls or links', async () => {
    const { els, change } = fixture(unit('inactive', '', 'not-found'));
    await tick();
    assert.equal(els.setup.hidden, true);
    assert.equal(els.links.hidden, true);
    assert.match(els.unavailable.textContent, /not installed/i);
    await change(new Error('bus unavailable'));
    assert.match(els.unavailable.textContent, /cannot read/i);
    assert.equal(els.setup.hidden, true);
});

test('disabled state gives one collapsed setup line and no launch links', async () => {
    const { els, change } = fixture(unit('inactive', 'disabled'));
    await tick();
    assert.equal(els.setup.hidden, false);
    assert.equal(els.setup.open, false);
    assert.match(els.state.textContent, /disabled.*set a password/i);
    assert.equal(els.links.hidden, true);
    await change(unit('active', 'disabled'));
    assert.equal(els.setup.open, true);
    assert.match(els.state.textContent, /running.*disabled at boot/i);
    assert.equal(els.links.hidden, false);
    await change(unit('inactive', 'disabled'));
    assert.equal(els.links.hidden, true);
    assert.equal(els.setup.open, false);
});

test('enable saves a fresh password on stdin before changing service state', async () => {
    const { els, calls, failures } = fixture(unit('inactive', 'disabled'));
    await tick();
    els.password.value = els.confirm.value = 'not-a-real-pass';
    failures.password = true;
    await els.enable.click();
    assert.ok(!calls.some(([args]) => args[1] === 'enable'));
    assert.match(els.result.textContent, /helper failed/);
    delete failures.password;
    els.password.value = els.confirm.value = 'not-a-real-pass';
    await els.enable.click();
    const writes = calls.filter(([args, privilege]) => privilege === 'require' || args === 'stdin');
    assert.deepEqual(writes.slice(-3), [
        [['/usr/local/sbin/aryaos-set-nodered-password'], 'require'],
        ['stdin', 'not-a-real-pass\n', false],
        [['systemctl', 'enable', '--now', 'nodered.service'], 'require'],
    ]);
    assert.equal(els.password.value, '');
    assert.equal(els.confirm.value, '');
    assert.equal(els.links.hidden, false);
    await els.disable.click();
    assert.ok(calls.some(([args, privilege]) => args[1] === 'disable' && args[2] === '--now' && privilege === 'require'));
    assert.equal(els.links.hidden, true);
});

test('password rotation while stopped does not start or enable the unit', async () => {
    const { els, calls } = fixture(unit('inactive', 'disabled'));
    await tick();
    els.password.value = 'not-a-real-pass';
    els.confirm.value = 'not-the-same-pass';
    await els.save.click();
    assert.match(els.result.textContent, /do not match/);
    assert.ok(!calls.some(([args]) => args[0]?.endsWith('aryaos-set-nodered-password')));
    els.password.value = els.confirm.value = 'not-a-real-pass';
    await els.save.click();
    assert.match(els.result.textContent, /password updated/i);
    assert.ok(!calls.some(([args]) => ['start', 'enable'].includes(args[1])));
});
