/* global cockpit */
'use strict';

const unit = 'nodered.service';
const $ = (id) => document.getElementById(id);
const setup = $('setup');
const result = $('result');
let running = false;
let busy = false;
let reading = false;

function unavailable(message) {
    setup.hidden = true;
    setup.open = false;
    $('links').hidden = true;
    $('unavailable').textContent = message;
    $('unavailable').hidden = false;
    running = false;
}

async function queryUnitState() {
    const output = await cockpit.spawn(['systemctl', 'show', '--all',
        '--property=LoadState,ActiveState,UnitFileState', unit], { err: 'message' });
    return Object.fromEntries(output.trim().split('\n').map((line) => line.split('=', 2)));
}

async function refresh() {
    if (reading || busy) return;
    reading = true;
    try {
        const props = await queryUnitState();
        if (props.LoadState === 'not-found') {
            unavailable('Node-RED is not installed. Install it before you can turn it on.');
            return;
        }
        if (!props.LoadState || !props.ActiveState) throw new Error('Incomplete service state');
        if (props.LoadState !== 'loaded' || !['enabled', 'disabled', 'enabled-runtime'].includes(props.UnitFileState)) {
            unavailable('Node-RED is installed, but its service configuration cannot be managed here. Check Cockpit Services.');
            return;
        }
        const active = props.ActiveState === 'active';
        const stopped = ['inactive', 'failed'].includes(props.ActiveState);
        const enabled = props.UnitFileState !== 'disabled';
        if (active !== running) setup.open = active;
        running = active;
        const atBoot = props.UnitFileState === 'enabled' ? 'enabled at boot' : 'disabled at boot';
        $('state').textContent = active ? `Installed · Running · ${atBoot}` : stopped
            ? `Installed · ${props.ActiveState === 'failed' ? 'Service failed' : 'Off'} · ${atBoot} — open to set a password and turn it on.`
            : `Installed · Changing service state · ${atBoot}`;
        $('links').hidden = !active;
        $('save').disabled = !active && !stopped;
        $('enable').hidden = !stopped;
        $('disable').hidden = !(active || (enabled && stopped));
        $('unavailable').hidden = true;
        setup.hidden = false;
    } catch {
        unavailable('Cannot read the Node-RED service state. Check Cockpit Services.');
    } finally {
        reading = false;
    }
}

// Resolve a `show` reply to a strict tri-state: true (confirmed enabled), false
// (confirmed disabled), or null (unknown). A load failure, a missing/blank
// UnitFileState, or any value other than the two known ones is NOT "disabled":
// treat it as unknown so a refused or incomplete read can never be read as proof
// that nothing changed. `enabled-runtime` (a runtime-only, non-persistent link)
// also resolves to unknown here on purpose: it is neither of the two persistent
// states this tri-state distinguishes, and reporting code below never needs to
// tell it apart from "unconfirmed" — both mean "do not claim to know this is
// plain disabled, and never compensate on it".
function parseEnabled(props) {
    if (!props || props.LoadState !== 'loaded') return null;
    if (props.UnitFileState === 'enabled') return true;
    if (props.UnitFileState === 'disabled') return false;
    return null;
}

async function readEnabled() {
    try {
        return parseEnabled(await queryUnitState());
    } catch {
        return null;
    }
}

// Called only after the password was saved but `systemctl enable --now` rejected.
// `wasEnabled` is a read taken immediately before THIS click's own enable call
// (see change()) — the closest this page can get to "right before". A concurrent
// operator can still write between that read and the privileged enable call
// itself, or while the call is in flight, so even a fresh read narrows the race
// window without closing it.
//
// Policy: this function never acts on what it observes, and never compensates
// (no `systemctl enable`/`disable` call of any kind from here). Comparing a
// before-read and an after-read can show what boot-enablement now reads, but it
// cannot show WHO changed it, or whether anything changed in between at all:
// our own call half-applying its link before the overall request failed, a
// different operator's own independent change in the same window, and no
// intervening change at all can all read back identically here. So every
// branch below reports only the two observed states, in plain comparison
// language — including the two cases where both reads come back the same
// value, which are reported as two matching observations, never as an
// "unchanged" or "no intervening change" claim: matching reads do not rule out
// an intervening change, even one this page's own half-applied write caused
// (ARYA-UI-06 R3/R4 finding). When the observed result is enabled and an
// operator decides it should not be, they are pointed at Cockpit Services to
// change it themselves.
async function enableFailureNote(wasEnabled) {
    const nowEnabled = await readEnabled();
    if (nowEnabled === null) {
        return 'Cockpit cannot confirm if Node-RED starts at boot. Check the status above or run ' +
            '"systemctl status nodered.service" before you assume it stays off at boot.';
    }
    if (nowEnabled === false) {
        if (wasEnabled === false) {
            // Both reads are known and agree on "disabled". Report exactly
            // that — two matching observations — never a claim that nothing
            // happened in between: a self-caused or another operator's
            // intervening flip back to the same value reads identically.
            return 'Before the request, Cockpit read Node-RED as disabled at boot. Cockpit reads it as disabled at boot now.';
        }
        // wasEnabled is true or unknown: a known-disabled post-state alone never
        // proves nothing changed, so this is reported as an observation, not as
        // "unchanged".
        return wasEnabled === true
            ? 'Before the request, Cockpit read Node-RED as enabled at boot. Cockpit reads it as disabled at boot now.'
            : 'Cockpit could not confirm if Node-RED was enabled at boot before the request. Cockpit reads it as disabled at boot now.';
    }
    // nowEnabled === true
    if (wasEnabled === true) {
        // Both reads are known and agree on "enabled" — the same observation
        // policy as the matching-disabled case above: two matching reads
        // reported plainly, never a "remains"/"unchanged" claim that implies
        // nothing could have happened between them.
        return 'Before the request, Cockpit read Node-RED as enabled at boot. Cockpit reads it as enabled at boot now.';
    }
    // wasEnabled is false or unknown: boot enablement is now observed enabled,
    // but this request's own enable call did not succeed, so nothing here shows
    // this request is the reason (a different operator may have enabled it in
    // the same window). Never guess, and never act automatically — only an
    // operator who can see the full picture should decide whether to turn it
    // back off, and only through an explicit action of their own.
    return 'Cockpit reads Node-RED as enabled at boot now. ' +
        'If you did not intend this state, disable Node-RED at boot in Cockpit Services.';
}

async function change(action) {
    if (busy || reading || setup.hidden) return;
    if (action === 'disable' ? $('disable').hidden : action === 'enable' ? $('enable').hidden : $('save').disabled) return;
    const password = $('password').value;
    if (action !== 'disable') {
        if ([...password].length < 8 || new TextEncoder().encode(password).length > 72 || /[\r\n\0]/.test(password)) {
            result.textContent = 'Use at least 8 characters, no line breaks, and at most 72 bytes.';
            return;
        }
        if (password !== $('confirm').value) {
            result.textContent = 'Passwords do not match.';
            return;
        }
    }
    busy = true;
    for (const id of ['save', 'enable', 'disable']) $(id).disabled = true;
    $('links').hidden = true;
    result.textContent = 'Working…';
    const privileged = { superuser: 'require', err: 'message' };
    let saved = false;
    let wasEnabled = null;
    try {
        if (action !== 'disable') {
            const process = cockpit.spawn(['/usr/local/sbin/aryaos-set-nodered-password'], privileged);
            process.input(password + '\n', false);
            $('password').value = '';
            $('confirm').value = '';
            await process;
            saved = true;
        }
        if (action === 'enable') {
            // Read current boot-enablement right before the mutating call. This
            // narrows the race window compared with any earlier cached read, but
            // does not close it (see enableFailureNote): another operator can
            // still change boot-enablement after this read, or while the enable
            // call below is in flight.
            wasEnabled = await readEnabled();
        }
        if (action !== 'save') await cockpit.spawn(['systemctl', action, '--now', unit], privileged);
        result.textContent = action === 'save' ? 'Password updated.' : 'Service settings updated.';
    } catch (error) {
        const detail = error.message || error;
        if (action === 'enable' && saved) {
            const note = await enableFailureNote(wasEnabled);
            result.textContent = `Cockpit saved the password. Cockpit could not complete the request to enable and start Node-RED: ${detail}. ${note}`;
        } else if (action !== 'disable' && !saved) {
            result.textContent = action === 'save'
                ? `Cockpit could not save the Node-RED password: ${detail}.`
                : `Cockpit could not save the Node-RED password: ${detail}. Cockpit did not send the enable-and-start request.`;
        } else {
            result.textContent = `Could not complete the request: ${detail}`;
        }
    } finally {
        busy = false;
        $('enable').disabled = false;
        $('disable').disabled = false;
        await refresh();
    }
}

$('save').addEventListener('click', () => change('save'));
$('enable').addEventListener('click', () => change('enable'));
$('disable').addEventListener('click', () => change('disable'));
refresh();
setInterval(refresh, 3000);
