// Fixture tests for the Node-RED enable/save outcome reporting fix (ARYA-UI-06-FIX).
// No live unit is ever contacted: cockpit.spawn is fully mocked in-process and the
// dummy credential below is sent only through cockpit's .input() stdin channel, never
// as a command-line argument (asserted on every privileged spawn call below).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8');
const unit = (active, enabled, load = 'loaded') => `LoadState=${load}\nActiveState=${active}\nUnitFileState=${enabled}\n`;
const tick = () => new Promise((resolve) => setImmediate(resolve));
const DUMMY_PASSWORD = 'offline-Dummy-2468';
const HELPER = '/usr/local/sbin/aryaos-set-nodered-password';

function fixture(initialState) {
    let state = initialState;
    const calls = [];
    const els = {};
    const html = read('node-red.html');
    for (const [, attrs, id, after] of html.matchAll(/<[^>]*?([^>]*?)\bid="([^"]+)"([^>]*)>/g)) {
        els[id] = {
            hidden: /\bhidden\b/.test(attrs + after),
            disabled: /\bdisabled\b/.test(attrs + after),
            value: '',
            open: false,
            addEventListener(event, fn) { assert.equal(event, 'click'); this.click = fn; },
        };
    }
    let poll;
    const control = {
        helperError: null, enableError: null, disableError: null, duringHelper: null, postFailureState: null,
        // Models a different operator's own, independent boot-enablement write
        // landing in the exact gap between our fresh pre-read and this click's
        // own privileged enable call — the race a fresh read narrows but cannot
        // close (ARYA-UI-06 R3 finding 1). Applied the instant the enable verb
        // is invoked, before this call's own success/failure is decided.
        raceAtEnable: null,
    };
    let enableAttempted = false;
    const cockpit = {
        spawn(argv, opts) {
            argv = Array.from(argv);
            calls.push({ argv, superuser: opts?.superuser });
            if (argv[1] === 'show') {
                assert.equal(opts?.superuser, undefined, 'status reads must not request a privileged superuser');
                // Lets a test force what a post-failure `show` reports (e.g. a missing
                // UnitFileState or LoadState=not-found) without touching the real state
                // machine used by the enable/disable handlers below.
                if (enableAttempted && control.postFailureState !== null) return Promise.resolve(control.postFailureState);
                return state instanceof Error ? Promise.reject(state) : Promise.resolve(state);
            }
            assert.equal(opts?.superuser, 'require', 'mutations must request the privileged superuser');
            assert.ok(!argv.join(' ').includes(DUMMY_PASSWORD), 'the password must never appear on argv');
            if (argv[0] === HELPER) {
                const p = control.helperError
                    ? Promise.reject(new Error(control.helperError))
                    // A concurrent operator can change real state (e.g. start the unit)
                    // while our own privileged password write is still in flight.
                    : Promise.resolve().then(() => { if (control.duringHelper !== null) state = control.duringHelper; });
                p.input = (value, stream) => calls.push({ stdin: value, stream });
                return p;
            }
            if (argv[1] === 'enable') {
                assert.deepEqual(argv, ['systemctl', 'enable', '--now', 'nodered.service']);
                enableAttempted = true;
                if (control.raceAtEnable !== null) state = control.raceAtEnable;
                if (control.enableError === 'start') {
                    // Mirrors the real D-Bus fixture: EnableUnitFiles is applied before
                    // StartUnit is attempted and refused, so UnitFileState flips first.
                    // ActiveState is read from whatever it already was rather than
                    // forced to 'failed': a unit a different operator already started
                    // stays visibly 'active' here too, exactly as a real post-failure
                    // `show` would report it.
                    const activeMatch = /ActiveState=([^\n]*)/.exec(state);
                    const nextActive = activeMatch && activeMatch[1] === 'active' ? 'active' : 'failed';
                    state = unit(nextActive, 'enabled');
                    return Promise.reject(new Error('Job for nodered.service failed'));
                }
                if (control.enableError) return Promise.reject(new Error(control.enableError));
                state = unit('active', 'enabled');
                return Promise.resolve();
            }
            // The manual, explicit "Disable" button sends `--now` (operator-initiated,
            // may stop a running unit on purpose). ARYA-UI-06 R3 removed the R2
            // best-effort compensating `disable` that enableFailureNote used to try
            // after a rejected enable, because it could not tell a self-caused partial
            // write apart from a different operator's own concurrent change, and so
            // risked undoing a change this page did not make (see the R3 tests below,
            // which all assert no `disable` call happens on the failure path at all).
            // This branch exists only for the manual button and is never exercised by
            // a failure-path test here.
            assert.deepEqual(argv, ['systemctl', 'disable', '--now', 'nodered.service']);
            if (control.disableError) return Promise.reject(new Error(control.disableError));
            const activeMatch = /ActiveState=([^\n]*)/.exec(state);
            state = unit('inactive', 'disabled');
            return Promise.resolve();
        },
    };
    vm.runInNewContext(read('node-red.js'), {
        document: { getElementById: (id) => els[id] }, cockpit,
        setInterval(fn) { poll = fn; }, TextEncoder,
    });
    return {
        els, calls, control,
        fill(p = DUMMY_PASSWORD, c = p) { els.password.value = p; els.confirm.value = c; },
        // Injects a real, out-of-band state change this page's own spawn calls never
        // caused — simulating another operator's action landing between this page's
        // last poll and the moment being tested.
        raceState(s) { state = s; },
    };
}

test('refusal before save: helper denial never attempts enable and never claims a save', async () => {
    const f = fixture(unit('inactive', 'disabled'));
    await tick();
    f.control.helperError = 'polkit: not authorized';
    f.fill();
    await f.els.enable.click();
    assert.ok(!f.calls.some((c) => c.argv?.[1] === 'enable'), 'enable must not run after a failed password write');
    assert.ok(!f.calls.some((c) => c.argv?.[1] === 'disable'));
    assert.match(f.els.result.textContent, /Cockpit could not save the Node-RED password: polkit: not authorized\. Cockpit did not send the enable-and-start request\./);
    assert.doesNotMatch(f.els.result.textContent, /password was saved/i);
    assert.equal(f.els.password.value, '');
});

test('password-only Save failure reports only the password failure, never an enable request', async () => {
    const f = fixture(unit('inactive', 'disabled'));
    await tick();
    f.control.helperError = 'polkit: not authorized';
    f.fill();
    await f.els.save.click();
    assert.equal(f.els.result.textContent,
        'Cockpit could not save the Node-RED password: polkit: not authorized.');
    assert.doesNotMatch(f.els.result.textContent, /enable|start request/i);
    assert.ok(!f.calls.some((c) => c.argv?.[1] === 'enable'));
});

// R4 (ARYA-UI-06-FIX re-review finding, ARYA-R4): matching disabled reads do
// not prove no intervening link change, even a self-caused one — see the
// R4 section further below. This test's old literal expectation ("Boot
// enablement was not changed") asserted exactly the no-change claim that
// finding disallows, so it is intentionally revised here to the new
// two-observation wording, not kept as a verbatim prior-probe pass.
test('refusal after save: enable denied with matching before/after disabled reads reports two observations, not an unchanged claim', async () => {
    const f = fixture(unit('inactive', 'disabled'));
    await tick();
    f.control.enableError = 'Access denied';
    f.fill();
    await f.els.enable.click();
    assert.match(f.els.result.textContent, /Cockpit saved the password\. Cockpit could not complete the request to enable and start Node-RED:/);
    assert.match(f.els.result.textContent, /Access denied/);
    assert.match(f.els.result.textContent, /Before the request, Cockpit read Node-RED as disabled at boot\. Cockpit reads it as disabled at boot now\./);
    assert.doesNotMatch(f.els.result.textContent, /not changed|unchanged/i,
        'matching disabled reads must never be reported as an unchanged claim');
    assert.ok(!f.calls.some((c) => c.argv?.[1] === 'disable'), 'must not compensate when enablement reads the same both times');
    // The fix must re-read real state rather than assume nothing changed from the error alone.
    assert.ok(f.calls.filter((c) => c.argv?.[1] === 'show').length >= 2);
});

// --- ARYA-UI-06-FIX R3: automatic compensation removed entirely ------------
// The independent re-review of R2 (t_a19d8cfa) found that even a read taken
// immediately before the mutating call cannot close the race: a different
// operator's own write can still land between that read and the privileged
// call, or while it runs, and R2's compensating `disable` could not tell that
// apart from its own partial write — so it sometimes undid the other
// operator's change (finding 1). R3's policy is that this page never
// compensates on this path at all: it only ever reports what the two reads
// actually show, using observation language, and never claims a rollback it
// did not attempt.
//
// Two R2 tests exercised exactly the now-removed compensation. They are
// CHANGED here on purpose, not kept as a verbatim prior-probe pass, because
// their old expectations required the unsafe auto-compensation this round
// removes:
//   - "a previously-disabled unit is reverted to disabled" required the old
//     `disable` call and the "reverted back to disabled" message; rewritten
//     below as "the now-enabled state is reported, never auto-reverted",
//     asserting no compensation happens and the new observation text.
//   - "an unrevertable enablement is disclosed with a recovery step" tested
//     what happens when that same (now-removed) compensating `disable` call
//     itself failed. With no compensation ever attempted, that failure mode
//     no longer exists, so the test is removed rather than adapted; this
//     comment documents the removal for the next reviewer.
//   - "R2 blocker 2" (further below) exercised the same removed call and is
//     renamed and rewritten the same way, in place, to keep its race-shape
//     coverage (a concurrent runtime start surviving the failure path).

test('R3 — start failure after unit-file change: the now-enabled state is reported, never auto-reverted', async () => {
    const f = fixture(unit('inactive', 'disabled'));
    await tick();
    f.control.enableError = 'start';
    f.fill();
    await f.els.enable.click();
    assert.match(f.els.result.textContent, /Cockpit saved the password\. Cockpit could not complete the request to enable and start Node-RED:/);
    assert.match(f.els.result.textContent, /Job for nodered\.service failed/);
    assert.doesNotMatch(f.els.result.textContent, /reverted/i, 'must never claim or attempt a rollback on this path');
    assert.match(f.els.result.textContent, /Cockpit reads Node-RED as enabled at boot now\. If you did not intend this state, disable Node-RED at boot in Cockpit Services\./);
    assert.match(f.els.result.textContent, /Cockpit Services/);
    assert.ok(!f.calls.some((c) => c.argv?.[1] === 'disable'), 'must never auto-compensate after a rejected enable');
});

// R4: the matching-enabled branch gets the same observation-only wording as
// the matching-disabled branch above, for the same reason — two equal reads
// never rule out an intervening change. The old "already enabled... remains
// enabled" wording is an intentionally revised expectation, not a kept
// verbatim prior-probe pass.
test('prior enablement: an already-enabled unit is reported via matching before/after observations, never disabled, after a failed start', async () => {
    const f = fixture(unit('inactive', 'enabled')); // stopped, but already enabled at boot
    await tick();
    f.control.enableError = 'start';
    f.fill();
    await f.els.enable.click();
    assert.match(f.els.result.textContent, /Cockpit saved the password\. Cockpit could not complete the request to enable and start Node-RED:/);
    assert.match(f.els.result.textContent, /Before the request, Cockpit read Node-RED as enabled at boot\. Cockpit reads it as enabled at boot now\./);
    assert.doesNotMatch(f.els.result.textContent, /remains enabled|unchanged/i,
        'matching enabled reads must never be reported as a "remains"/unchanged claim');
    assert.ok(!f.calls.some((c) => c.argv?.[1] === 'disable'), 'must never disable a unit that was already enabled at boot');
});

test('success: password saved on stdin, unit enabled and started, no spurious compensation', async () => {
    const f = fixture(unit('inactive', 'disabled'));
    await tick();
    f.fill();
    await f.els.enable.click();
    assert.match(f.els.result.textContent, /^Service settings updated\.$/);
    assert.ok(!f.calls.some((c) => c.argv?.[1] === 'disable'));
    const enableCalls = f.calls.filter((c) => c.argv?.[1] === 'enable');
    assert.equal(enableCalls.length, 1);
    const stdinCalls = f.calls.filter((c) => 'stdin' in c);
    assert.deepEqual(stdinCalls, [{ stdin: DUMMY_PASSWORD + '\n', stream: false }]);
});

// --- ARYA-UI-06-FIX R2: four offline cases for the four R2 blockers ---------
// Independently re-derived from the exact-byte review at t_7d35e429 (findings:
// stale-poll undo, --now stopping a concurrent runtime, and two unknown-read
// cases falsely reported as unchanged). Each case was confirmed to fail
// against the pre-R2 candidate (patches 62/63 applied, before this file's own
// changes) before the R2 fix in node-red.js was written. Blocker 2 is kept
// here as an R3 rewrite (see the R3 section above): it exercised the R2
// compensating `disable` call that R3 removes, so its assertions changed from
// "compensation uses safe argv" to "no compensation runs at all".

// R4: same intentionally revised wording as the matching-enabled case above —
// a fresh pre-read taken after the race already shows "enabled" here, so this
// is the matching-enabled branch, not a transition; see the R4 note there.
test('R2 blocker 1 — a stale pre-click poll is not ownership: another operator enabling the unit between our last poll and our click must not be undone by a subsequently refused enable', async () => {
    const f = fixture(unit('inactive', 'disabled'));
    await tick(); // our page's own poll observes "disabled" here
    f.control.enableError = 'Access denied'; // outright refusal; our own call never touches state
    f.raceState(unit('inactive', 'enabled')); // another operator enables it after our poll, before our click
    f.fill();
    await f.els.enable.click();
    assert.match(f.els.result.textContent, /Cockpit saved the password\. Cockpit could not complete the request to enable and start Node-RED:/);
    assert.match(f.els.result.textContent, /Before the request, Cockpit read Node-RED as enabled at boot\. Cockpit reads it as enabled at boot now\./);
    assert.doesNotMatch(f.els.result.textContent, /remains enabled|unchanged/i);
    assert.ok(!f.calls.some((c) => c.argv?.[1] === 'disable'),
        'must never undo a boot-enablement change this session cannot show it made itself');
});

test('R3 (was R2 blocker 2) — a unit started by another operator during our password write is never touched by a compensating call', async () => {
    const f = fixture(unit('inactive', 'disabled'));
    await tick();
    f.control.enableError = 'start';
    f.control.duringHelper = unit('active', 'disabled'); // another operator starts it while our helper runs
    f.fill();
    await f.els.enable.click();
    assert.match(f.els.result.textContent, /Cockpit saved the password\. Cockpit could not complete the request to enable and start Node-RED:/);
    assert.doesNotMatch(f.els.result.textContent, /reverted/i, 'R3 removed the compensating disable this case used to exercise');
    assert.match(f.els.result.textContent, /Cockpit reads Node-RED as enabled at boot now\. If you did not intend this state, disable Node-RED at boot in Cockpit Services\./);
    assert.ok(!f.calls.some((c) => c.argv?.[1] === 'disable'),
        'no compensation call of any kind on this path, so the concurrently-started unit can never be stopped by it');
    // Runtime state must have survived the whole flow, including the final refresh.
    assert.match(f.els.state.textContent, /Running/);
});

test('R2 blocker 3 — a post-failure read missing UnitFileState is reported as unknown, never as unchanged', async () => {
    const f = fixture(unit('inactive', 'disabled'));
    await tick();
    f.control.enableError = 'Access denied';
    f.control.postFailureState = 'LoadState=loaded\nActiveState=inactive\n'; // UnitFileState line absent
    f.fill();
    await f.els.enable.click();
    assert.match(f.els.result.textContent, /Cockpit saved the password\. Cockpit could not complete the request to enable and start Node-RED:/);
    assert.match(f.els.result.textContent, /Cockpit cannot confirm if Node-RED starts at boot\. Check the status above or run "systemctl status nodered\.service" before you assume it stays off at boot\./);
    assert.doesNotMatch(f.els.result.textContent, /boot enablement was not changed/i,
        'a missing field must never be read as proof nothing changed');
    assert.ok(!f.calls.some((c) => c.argv?.[1] === 'disable'));
});

test('R2 blocker 4 — a post-failure read reporting LoadState=not-found is reported as unknown, never as unchanged', async () => {
    const f = fixture(unit('inactive', 'disabled'));
    await tick();
    f.control.enableError = 'Access denied';
    f.control.postFailureState = 'LoadState=not-found\nActiveState=inactive\nUnitFileState=\n';
    f.fill();
    await f.els.enable.click();
    assert.match(f.els.result.textContent, /Cockpit saved the password\. Cockpit could not complete the request to enable and start Node-RED:/);
    assert.match(f.els.result.textContent, /Cockpit cannot confirm if Node-RED starts at boot\. Check the status above or run "systemctl status nodered\.service" before you assume it stays off at boot\./);
    assert.doesNotMatch(f.els.result.textContent, /boot enablement was not changed/i,
        'an unrecognized/not-found read must never be read as proof nothing changed');
    assert.ok(!f.calls.some((c) => c.argv?.[1] === 'disable'));
});

// --- ARYA-UI-06-FIX R3: findings from the independent R2 re-review (t_a19d8cfa) --
// 1) a fresh pre-read still leaves a race window right up to the mutating call
//    itself; this page must never guess who changed the observed state.
// 2) a known-disabled post-state must never be read as "unchanged" unless the
//    pre-state is ALSO known and equal — a missing pre-state or a known
//    enabled-to-disabled transition are both real observations, not "no
//    change". These two cases were the independent reviewer's new probe
//    findings (its tests 7 and 8); both are reproduced here with this file's
//    own fixture.

test('R3 finding 1 — an operator-owned enable landing between our fresh pre-read and our own write is never undone', async () => {
    const f = fixture(unit('inactive', 'disabled'));
    await tick(); // our own last poll (and the fresh pre-read below) observe disabled
    f.control.enableError = 'Access denied'; // our own call is refused outright, with no write of its own
    f.control.raceAtEnable = unit('inactive', 'enabled'); // a different operator's own enable lands as ours is attempted
    f.fill();
    await f.els.enable.click();
    assert.match(f.els.result.textContent, /Cockpit saved the password\. Cockpit could not complete the request to enable and start Node-RED:/);
    assert.doesNotMatch(f.els.result.textContent, /reverted/i);
    assert.match(f.els.result.textContent, /Cockpit reads Node-RED as enabled at boot now\. If you did not intend this state, disable Node-RED at boot in Cockpit Services\./);
    assert.ok(!f.calls.some((c) => c.argv?.[1] === 'disable'),
        'a fresh pre-read narrows the race window but cannot close it; this call must never guess and compensate');
});

test('R3 finding 2a — a pre-read that could not be confirmed plus a known-disabled post-state is an observation, never "unchanged"', async () => {
    const f = fixture(unit('inactive', 'disabled'));
    await tick();
    f.control.enableError = 'Access denied';
    f.raceState('LoadState=loaded\nActiveState=inactive\n'); // our own fresh pre-read gets no UnitFileState line
    f.control.postFailureState = unit('inactive', 'disabled'); // the post-failure read resolves disabled
    f.fill();
    await f.els.enable.click();
    assert.match(f.els.result.textContent, /Cockpit saved the password\. Cockpit could not complete the request to enable and start Node-RED:/);
    assert.doesNotMatch(f.els.result.textContent, /boot enablement was not changed/i,
        'a missing pre-state must never let a known disabled post-state be called unchanged');
    assert.match(f.els.result.textContent, /Cockpit could not confirm if Node-RED was enabled at boot before the request\. Cockpit reads it as disabled at boot now\./);
    assert.ok(!f.calls.some((c) => c.argv?.[1] === 'disable'));
});

test('R3 finding 2b — a known-enabled pre-state plus a known-disabled post-state is a reported transition, never "unchanged"', async () => {
    const f = fixture(unit('inactive', 'enabled')); // already enabled at boot
    await tick();
    f.control.enableError = 'Access denied'; // our own call never writes anything
    f.control.raceAtEnable = unit('inactive', 'disabled'); // a different operator disables it in the same window
    f.fill();
    await f.els.enable.click();
    assert.match(f.els.result.textContent, /Cockpit saved the password\. Cockpit could not complete the request to enable and start Node-RED:/);
    assert.doesNotMatch(f.els.result.textContent, /boot enablement was not changed/i,
        'a known enabled-to-disabled transition must never be called unchanged');
    assert.match(f.els.result.textContent, /Before the request, Cockpit read Node-RED as enabled at boot\. Cockpit reads it as disabled at boot now\./);
    assert.ok(!f.calls.some((c) => c.argv?.[1] === 'disable'));
});

// --- Runtime-only (enabled-runtime) boot enablement ------------------------
// A non-persistent, runtime-only link (set with `systemctl enable --runtime`)
// resolves to the page's own "unknown" tri-state (parseEnabled), which never
// authorizes compensation — so it survives a failed enable attempt in both of
// these cases exactly like any other unconfirmed read, never collapsed to
// "plain disabled" and never assumed "restored to persistent" either.

test('R3 — a runtime-only link is left untouched by an enable attempt that fails outright with no write', async () => {
    const f = fixture(unit('inactive', 'enabled-runtime'));
    await tick();
    f.control.enableError = 'Access denied';
    f.fill();
    await f.els.enable.click();
    assert.match(f.els.result.textContent, /Cockpit saved the password\. Cockpit could not complete the request to enable and start Node-RED:/);
    assert.doesNotMatch(f.els.result.textContent, /reverted/i);
    assert.doesNotMatch(f.els.result.textContent, /boot enablement was not changed/i);
    assert.match(f.els.result.textContent, /Cockpit cannot confirm if Node-RED starts at boot\. Check the status above or run "systemctl status nodered\.service" before you assume it stays off at boot\./);
    assert.ok(!f.calls.some((c) => c.argv?.[1] === 'disable'));
});

test('R3 — a partial unit-file write over a runtime-only link is reported honestly, never silently treated as restored or reverted', async () => {
    const f = fixture(unit('inactive', 'enabled-runtime'));
    await tick();
    f.control.enableError = 'start'; // EnableUnitFiles applies (persistent 'enabled') before StartUnit fails
    f.fill();
    await f.els.enable.click();
    assert.match(f.els.result.textContent, /Cockpit saved the password\. Cockpit could not complete the request to enable and start Node-RED:/);
    assert.doesNotMatch(f.els.result.textContent, /reverted/i);
    assert.doesNotMatch(f.els.result.textContent, /boot enablement was not changed/i);
    assert.match(f.els.result.textContent, /Cockpit reads Node-RED as enabled at boot now\. If you did not intend this state, disable Node-RED at boot in Cockpit Services\./);
    assert.ok(!f.calls.some((c) => c.argv?.[1] === 'disable'));
});
