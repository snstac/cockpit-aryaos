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

async function refresh() {
    if (reading || busy) return;
    reading = true;
    try {
        const output = await cockpit.spawn(['systemctl', 'show', '--all',
            '--property=LoadState,ActiveState,UnitFileState', unit], { err: 'message' });
        const props = Object.fromEntries(output.trim().split('\n').map((line) => line.split('=', 2)));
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
    try {
        if (action !== 'disable') {
            const process = cockpit.spawn(['/usr/local/sbin/aryaos-set-nodered-password'], privileged);
            process.input(password + '\n', false);
            $('password').value = '';
            $('confirm').value = '';
            await process;
        }
        if (action !== 'save') await cockpit.spawn(['systemctl', action, '--now', unit], privileged);
        result.textContent = action === 'save' ? 'Password updated.' : 'Service settings updated.';
    } catch (error) {
        result.textContent = `Could not complete the request: ${error.message || error}`;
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
