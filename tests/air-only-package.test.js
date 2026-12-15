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
    for (const name of ['gdlcot', 'sikw00fcot', 'lincot', 'acarscot']) {
        assert.doesNotMatch(JSON.stringify(manifest), new RegExp(name, 'i'));
        assert.doesNotMatch(read('index.html'), new RegExp(name + '\\.html', 'i'));
        assert.doesNotMatch(yaml, new RegExp(name + '\\.html', 'i'));
    }
});

function servicesFixture(caps, fallbackUnits = ['cotbridge', 'gpscot', 'gutcheck', 'gpsd', 'adsbcot', 'aiscot', 'dronecot-dji']) {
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
        serviceList: () => fallbackUnits,
        resolvedServiceList: () => Promise.resolve(fallbackUnits),
    };
    vm.createContext(context);
    vm.runInContext(source.slice(start, end), context);
    return {
        render(apps) { vm.runInContext(`renderServiceHealth(${JSON.stringify(apps)})`, context); return rows.map((row) => row.children[0].children[1].textContent); },
        async fallback() { await vm.runInContext('refreshServicesFallback()', context); return rows.map((row) => row.children[0].children[1].textContent); },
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
    assert.deepEqual(stock, ['cotbridge', 'adsbcot', 'dronecot', 'gutcheck', 'readsb']);
    const legacy = 'AOS_SERVICES="cotbridge aiscot adsbcot ais-catcher"\n';
    assert.deepEqual([...vm.runInContext(`serviceList(${JSON.stringify(legacy)})`, context)],
        ['cotbridge', 'aiscot', 'adsbcot', 'ais-catcher']);
});

test('missing, mixed and stale inventories show and restart only the active publisher', async () => {
    const source = read('aryaos.js');
    for (const publisher of ['lincot', 'gutcheck']) {
      for (const config of [
          'OTHER=keep\n',
          'AOS_SERVICES="cotbridge lincot gutcheck adsbcot"\n',
          'AOS_SERVICES="cotbridge gutcheck adsbcot"\n',
      ]) {
        const calls = [];
        const rows = [];
        const tbody = { set innerHTML(_v) { rows.length = 0; }, appendChild(row) { rows.push(row); } };
        const ctx = {
            cockpit: {
                spawn(args) {
                    calls.push(args);
                    if (args[0] === 'systemctl' && args[1] === 'is-active')
                        return args[2] === publisher + '.service' ? Promise.resolve('active') : Promise.reject(new Error('inactive'));
                    if (args[0] === 'systemctl' && args[1] === 'show')
                        return Promise.resolve(args.at(-1) === publisher + '.service' ? 'loaded' : 'not-found');
                    return Promise.resolve('');
                },
                file() { return { replace: () => Promise.resolve() }; },
            },
            configText: config,
            roleData: { capabilities: 'adsb' },
            $: (id) => id === 'cot-output-url' ? { value: 'udp+wo://127.0.0.1:28087' } : { querySelector: () => tbody },
            document: { createElement: () => ({ children: [], appendChild(node) { this.children.push(node); } }), createTextNode: (text) => ({ textContent: text }) },
            collectForm: () => config,
            renderForm: () => {},
            setStatus: () => {},
            refreshServices: () => {},
            visibleService: () => true,
            CONFIG_PATH: '/fixture/config',
        };
        vm.createContext(ctx);
        vm.runInContext(source.slice(source.indexOf('const DEFAULT_SERVICES ='), source.indexOf('const $ =')), ctx);
        vm.runInContext(source.slice(source.indexOf('function getKey('), source.indexOf('/* --- Config card --- */')), ctx);
        vm.runInContext(source.slice(source.indexOf('function saveConfig('), source.indexOf('/* --- TLS card --- */')), ctx);
        vm.runInContext(source.slice(source.indexOf('/* --- Services card --- */'), source.indexOf('/* --- Software updates card --- */')), ctx);
        await vm.runInContext('refreshServicesFallback()', ctx);
        const shown = rows.map((row) => row.children[0].children[1].textContent);
        assert.deepEqual(shown.filter((name) => ['lincot', 'gutcheck'].includes(name)), [publisher], config);
        assert.ok(calls.some((args) => args[1] === 'show' && args.at(-1) === publisher + '.service'));
        assert.equal(vm.runInContext(`positionServices.has(${JSON.stringify(publisher)})`, ctx), true);
        assert.equal(vm.runInContext(`positionServices.has(${JSON.stringify(publisher === 'lincot' ? 'gutcheck' : 'lincot')})`, ctx), false);
        calls.length = 0;
        await vm.runInContext('saveConfig(true)', ctx);
        const restart = calls.find((args) => args[1] === 'try-restart');
        assert.ok(restart, 'save must reach restart');
        assert.ok(restart.includes(publisher));
        assert.ok(!restart.includes(publisher === 'lincot' ? 'gutcheck' : 'lincot'));
      }
    }
    const ctx = { cockpit: { spawn: () => { throw Error('explicitly excluded publisher must not be probed'); } } };
    vm.createContext(ctx);
    vm.runInContext(source.slice(source.indexOf('const DEFAULT_SERVICES ='), source.indexOf('const $ =')), ctx);
    vm.runInContext(source.slice(source.indexOf('function getKey('), source.indexOf('/* --- Config card --- */')), ctx);
    const excluded = await vm.runInContext('resolvedServiceList(\'AOS_SERVICES="cotbridge adsbcot"\\n\')', ctx);
    assert.deepEqual([...excluded], ['cotbridge', 'adsbcot']);
});

test('empty inventory shows no publisher and save does not restart an empty target', async () => {
    const source = read('aryaos.js');
    const config = 'AOS_SERVICES=""\n';
    const calls = [];
    const rows = [];
    const tbody = { set innerHTML(_v) { rows.length = 0; }, appendChild(row) { rows.push(row); } };
    const ctx = {
        cockpit: {
            spawn(args) {
                calls.push(args);
                if (args[1] === 'show') return Promise.resolve(args.at(-1) === 'lincot.service' ? 'loaded' : 'not-found');
                if (args[1] === 'is-active') return args[2] === 'lincot.service' ? Promise.resolve('active') : Promise.reject(Error('inactive'));
                return Promise.resolve('');
            },
            file() { return { replace: () => Promise.resolve() }; },
        },
        configText: config, roleData: { capabilities: 'adsb' },
        $: (id) => id === 'cot-output-url' ? { value: 'udp+wo://127.0.0.1:28087' } : { querySelector: () => tbody },
        document: { createElement: () => ({ children: [], appendChild(node) { this.children.push(node); } }), createTextNode: (text) => ({ textContent: text }) },
        collectForm: () => config, renderForm: () => {}, setStatus: () => {},
        refreshServices: () => {}, visibleService: () => true, CONFIG_PATH: '/fixture/config',
    };
    vm.createContext(ctx);
    vm.runInContext(source.slice(source.indexOf('const DEFAULT_SERVICES ='), source.indexOf('const $ =')), ctx);
    vm.runInContext(source.slice(source.indexOf('function getKey('), source.indexOf('/* --- Config card --- */')), ctx);
    vm.runInContext(source.slice(source.indexOf('function saveConfig('), source.indexOf('/* --- TLS card --- */')), ctx);
    vm.runInContext(source.slice(source.indexOf('/* --- Services card --- */'), source.indexOf('/* --- Software updates card --- */')), ctx);
    await vm.runInContext('refreshServicesFallback()', ctx);
    assert.deepEqual(rows.map((row) => row.children[0].children[1].textContent).filter((name) => ['lincot', 'gutcheck'].includes(name)), []);
    assert.equal(vm.runInContext('positionServices.size', ctx), 0);
    calls.length = 0;
    await vm.runInContext('saveConfig(true)', ctx);
    assert.equal(calls.some((args) => args[1] === 'try-restart'), false);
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

const apps = ['cotbridge', 'gpscot', 'gutcheck', 'gpsd', 'adsbcot', 'aiscot', 'dronecot-dji', 'sikw00fcot', 'lincot']
    .map((app) => ({ app, health: { state: 'disabled' } }));

test('Air service table suppresses unrelated services, including the fallback path', async () => {
    const fixture = servicesFixture('adsb dji rid');
    assert.deepEqual(fixture.render(apps), ['cotbridge', 'gutcheck', 'gpsd', 'adsbcot', 'dronecot-dji']);
    assert.deepEqual(await fixture.fallback(), ['cotbridge', 'gutcheck', 'gpsd', 'adsbcot', 'dronecot-dji']);
});

test('disabled in-role service stays visible, and a non-Air custom cap still filters precisely', async () => {
    const fixture = servicesFixture('wifi-rid');
    const customApps = [...apps, { app: 'dronecot-wifi', health: { state: 'disabled' } }];
    assert.deepEqual(fixture.render(customApps), ['cotbridge', 'gutcheck', 'gpsd', 'dronecot-wifi']);
    assert.deepEqual(await fixture.fallback(), ['cotbridge', 'gutcheck', 'gpsd']);
});

test('out-of-scope capabilities cannot expose unrelated stock rows', async () => {
    const fixture = servicesFixture('ais acars sik sapient');
    assert.deepEqual(fixture.render(apps), ['cotbridge', 'gutcheck', 'gpsd']);
    assert.deepEqual(await fixture.fallback(), ['cotbridge', 'gutcheck', 'gpsd']);
});

test('a UAT-only capability keeps its gateway row without exposing 1090 or maritime', async () => {
    const fixture = servicesFixture('uat');
    assert.deepEqual(fixture.render(apps), ['cotbridge', 'gutcheck', 'gpsd', 'adsbcot']);
    assert.deepEqual(await fixture.fallback(), ['cotbridge', 'gutcheck', 'gpsd', 'adsbcot']);
});

test('unknown role data fails closed for sensor rows rather than leaking off-role entries', () => {
    const fixture = servicesFixture('');
    assert.deepEqual(fixture.render(apps), ['cotbridge', 'gutcheck', 'gpsd']);
});

test('a freshly applied role overrides the stale config snapshot when rendering services', () => {
    const fixture = servicesFixture('ais');
    fixture.setBackendCaps('adsb');
    assert.deepEqual(fixture.render(apps), ['cotbridge', 'gutcheck', 'gpsd', 'adsbcot']);
});

test('older backend keeps LINCOT visible in health and fallback views', async () => {
    const older = apps.filter((item) => item.app !== 'gutcheck');
    const fixture = servicesFixture('adsb', ['cotbridge', 'gpscot', 'lincot', 'gpsd', 'adsbcot']);
    assert.deepEqual(fixture.render(older), ['cotbridge', 'gpsd', 'adsbcot', 'lincot']);
    assert.deepEqual(await fixture.fallback(), ['cotbridge', 'lincot', 'gpsd', 'adsbcot']);
});

test('new backend does not show stale LINCOT beside GutCheck', () => {
    const fixture = servicesFixture('adsb');
    assert.deepEqual(fixture.render(apps), ['cotbridge', 'gutcheck', 'gpsd', 'adsbcot']);
});

test('unknown fallback inventory does not invent a position publisher', async () => {
    const fixture = servicesFixture('adsb', ['cotbridge', 'gpsd', 'adsbcot']);
    assert.deepEqual(await fixture.fallback(), ['cotbridge', 'gpsd', 'adsbcot']);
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
