const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8');

// This tests the shipping declarations, not just a two-name string scan.
test('public package contains only the site page, Node-RED controls, and Air-compatible assets', () => {
    const yaml = read('nfpm.yaml');
    const paths = [...yaml.matchAll(/^\s+dst: (\/usr\/share\/cockpit\/aryaos\/\S+)$/gm)].map((m) => m[1]);
    assert.deepEqual(paths.sort(), [
        'aryaos-basemap.js', 'aryaos.css', 'aryaos.js', 'index.html', 'manifest.json',
        'node-red.html', 'node-red.js',
    ].map((name) => '/usr/share/cockpit/aryaos/' + name).sort());
    const manifest = JSON.parse(read('manifest.json'));
    assert.deepEqual(manifest.tools || {}, {});
    for (const name of ['gdlcot', 'sikw00fcot', 'gutcheck', 'acarscot']) {
        assert.doesNotMatch(JSON.stringify(manifest), new RegExp(name, 'i'));
        assert.doesNotMatch(read('index.html'), new RegExp(name + '\\.html', 'i'));
        assert.doesNotMatch(yaml, new RegExp(name + '\\.html', 'i'));
    }
});

function servicesFixture(caps) {
    const source = read('aryaos.js');
    const start = source.indexOf('/* --- Services card --- */');
    const end = source.indexOf('/* --- Software updates card --- */');
    assert.ok(start >= 0 && end > start);
    const rows = [];
    const tbody = { set innerHTML(_value) { rows.length = 0; }, appendChild(row) { rows.push(row); } };
    const document = {
        createElement(tag) { return { tag, children: [], appendChild(node) { this.children.push(node); }, textContent: '' }; },
        createTextNode(text) { return { textContent: text }; },
    };
    const context = {
        cockpit: { spawn: () => Promise.resolve('inactive') },
        $: () => ({ querySelector: () => tbody }),
        document,
        roleData: null,
        configText: `ARYAOS_CAPABILITIES="${caps}"\n`,
        getKey(text, key) {
            const match = text.match(new RegExp('^' + key + '="([^"]*)"', 'm'));
            return match ? match[1] : null;
        },
        serviceList: () => ['cotbridge', 'gpscot', 'lincot', 'gpsd', 'adsbcot', 'aiscot', 'dronecot-dji'],
    };
    vm.createContext(context);
    vm.runInContext(source.slice(start, end), context);
    return {
        render(apps) { vm.runInContext(`renderServiceHealth(${JSON.stringify(apps)})`, context); return rows.map((row) => row.children[0].children[1].textContent); },
        fallback() { vm.runInContext('refreshServicesFallback()', context); return rows.map((row) => row.children[0].children[1].textContent); },
        setBackendCaps(caps) { context.roleData = { capabilities: caps }; },
    };
}

test('stock service inventory contains only Air and core gateways while explicit old values stay intact', () => {
    const source = read('aryaos.js');
    const context = {};
    vm.createContext(context);
    vm.runInContext(source.slice(source.indexOf('const DEFAULT_SERVICES ='), source.indexOf('const $ =')), context);
    vm.runInContext(source.slice(source.indexOf('function getKey('), source.indexOf('/* --- Config card --- */')), context);
    const stock = [...vm.runInContext('serviceList("")', context)];
    assert.deepEqual(stock, ['cotbridge', 'adsbcot', 'dronecot', 'lincot', 'readsb']);
    const legacy = 'AOS_SERVICES="cotbridge aiscot adsbcot ais-catcher"\n';
    assert.deepEqual([...vm.runInContext(`serviceList(${JSON.stringify(legacy)})`, context)],
        ['cotbridge', 'aiscot', 'adsbcot', 'ais-catcher']);
});

test('legacy neighbor role data renders only public Air labels', () => {
    const source = read('aryaos.js');
    const context = {};
    vm.createContext(context);
    vm.runInContext(source.slice(source.indexOf('function truthy('), source.indexOf('function healthText(')), context);
    assert.equal(vm.runInContext('roleText({ais: true})', context), 'base');
    assert.equal(vm.runInContext('roleText({adsb: true, ais: "1", uas: true})', context), 'ADS-B / UAS');
    assert.equal(vm.runInContext('roleText({adsb: true, uas: true})', context), 'ADS-B / UAS');
});

const apps = ['cotbridge', 'gpscot', 'lincot', 'gpsd', 'adsbcot', 'aiscot', 'dronecot-dji', 'sikw00fcot', 'gutcheck']
    .map((app) => ({ app, health: { state: 'disabled' } }));

test('Air service table suppresses unrelated services, including the fallback path', () => {
    const fixture = servicesFixture('adsb dji rid');
    assert.deepEqual(fixture.render(apps), ['cotbridge', 'lincot', 'gpsd', 'adsbcot', 'dronecot-dji']);
    assert.deepEqual(fixture.fallback(), ['cotbridge', 'lincot', 'gpsd', 'adsbcot', 'dronecot-dji']);
});

test('disabled in-role service stays visible, and a non-Air custom cap still filters precisely', () => {
    const fixture = servicesFixture('wifi-rid');
    const customApps = [...apps, { app: 'dronecot-wifi', health: { state: 'disabled' } }];
    assert.deepEqual(fixture.render(customApps), ['cotbridge', 'lincot', 'gpsd', 'dronecot-wifi']);
    assert.deepEqual(fixture.fallback(), ['cotbridge', 'lincot', 'gpsd']);
});

test('out-of-scope capabilities cannot expose unrelated stock rows', () => {
    const fixture = servicesFixture('ais acars sik sapient');
    assert.deepEqual(fixture.render(apps), ['cotbridge', 'lincot', 'gpsd']);
    assert.deepEqual(fixture.fallback(), ['cotbridge', 'lincot', 'gpsd']);
});

test('a UAT-only capability keeps its gateway row without exposing 1090 or maritime', () => {
    const fixture = servicesFixture('uat');
    assert.deepEqual(fixture.render(apps), ['cotbridge', 'lincot', 'gpsd', 'adsbcot']);
    assert.deepEqual(fixture.fallback(), ['cotbridge', 'lincot', 'gpsd', 'adsbcot']);
});

test('unknown role data fails closed for sensor rows rather than leaking off-role entries', () => {
    const fixture = servicesFixture('');
    assert.deepEqual(fixture.render(apps), ['cotbridge', 'lincot', 'gpsd']);
});

test('a freshly applied role overrides the stale config snapshot when rendering services', () => {
    const fixture = servicesFixture('ais');
    fixture.setBackendCaps('adsb');
    assert.deepEqual(fixture.render(apps), ['cotbridge', 'lincot', 'gpsd', 'adsbcot']);
});

test('AntSDR detail remains hidden when DJI is outside the configured role', () => {
    const source = read('aryaos.js');
    const start = source.indexOf('function renderAntsdrHealth(json)');
    const end = source.indexOf('function refreshAntsdrHealth()', start);
    assert.ok(start >= 0 && end > start);
    const card = { hidden: false };
    const elements = { 'card-antsdr': card, 'antsdr-pill': {}, 'antsdr-warn': {} };
    const context = { $: (id) => elements[id], visibleService: () => false };
    vm.createContext(context);
    vm.runInContext(source.slice(start, end), context);
    vm.runInContext('renderAntsdrHealth(\'{"status":"ok","antsdr_ip":"fixture","feed_port":52002}\')', context);
    assert.equal(card.hidden, true);
});
