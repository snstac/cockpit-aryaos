const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');

const repo = path.resolve(__dirname, '..');
// Byte-for-byte copy of snstac/aryaos 0a4649203ce057d99ce4d595149c40af00bf44da.
// Keep the upstream verifier unchanged; it checks stock-image metadata, paths and text.
const verifier = path.join(__dirname, 'fixtures', 'verify-public-image.sh');
const verifierSha = 'abbac0602862e3568beb8bcc96d3cd1ddeb9324813a754763135a1dc2015b8c5';

function run(program, args, options = {}) {
    const result = spawnSync(program, args, { encoding: 'utf8', ...options });
    if (result.error) throw result.error;
    return result;
}

test('the actual extracted public deb passes the unmodified stock-image verifier, which rejects planted regressions', (t) => {
    for (const tool of ['nfpm', 'dpkg-deb']) {
        const probe = spawnSync(tool, ['--version'], { encoding: 'utf8' });
        if (probe.error && probe.error.code === 'ENOENT') return t.skip(`${tool} is required for the package-level check`);
        if (probe.error) throw probe.error;
        assert.equal(probe.status, 0, probe.stderr);
    }
    const crypto = require('node:crypto');
    assert.equal(crypto.createHash('sha256').update(fs.readFileSync(verifier)).digest('hex'), verifierSha);
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-public-deb-'));
    try {
        const deb = path.join(scratch, 'cockpit-aryaos_2.3.1-1_all.deb');
        const root = path.join(scratch, 'root');
        fs.mkdirSync(root);
        const build = run('nfpm', ['package', '-f', 'nfpm.yaml', '-p', 'deb', '-t', deb], {
            cwd: repo, env: { ...process.env, VERSION: '2.3.1' },
        });
        assert.equal(build.status, 0, build.stderr || build.stdout);
        const extract = run('dpkg-deb', ['--extract', deb, root]);
        assert.equal(extract.status, 0, extract.stderr);
        const control = run('dpkg-deb', ['--field', deb]);
        assert.equal(control.status, 0, control.stderr);
        const statusPath = path.join(root, 'var/lib/dpkg/status');
        fs.mkdirSync(path.dirname(statusPath), { recursive: true });
        fs.writeFileSync(statusPath, control.stdout);
        const verify = () => run('bash', [verifier, root]);
        const clean = verify();
        assert.equal(clean.status, 0, clean.stderr);

        const jsPath = path.join(root, 'usr/share/cockpit/aryaos/aryaos.js');
        const original = fs.readFileSync(jsPath);
        try {
            fs.appendFileSync(jsPath, '\n// acars fixture: forbidden text\n');
            const badText = verify();
            assert.equal(badText.status, 1, badText.stderr);
            assert.match(badText.stderr, /Unexpected operator or runtime text/);
        } finally {
            fs.writeFileSync(jsPath, original);
        }
        assert.equal(verify().status, 0);

        const badPath = path.join(root, 'usr/share/cockpit/aryaos/sapient-fixture');
        fs.writeFileSync(badPath, 'fixture');
        const pathResult = verify();
        assert.equal(pathResult.status, 1, pathResult.stderr);
        assert.match(pathResult.stderr, /Unexpected path/);
        fs.unlinkSync(badPath);

        fs.appendFileSync(statusPath, '\nPackage: acars-fixture\n');
        const metadata = verify();
        assert.equal(metadata.status, 1, metadata.stderr);
        assert.match(metadata.stderr, /Unexpected package metadata/);
    } finally {
        fs.rmSync(scratch, { recursive: true, force: true });
    }
});
