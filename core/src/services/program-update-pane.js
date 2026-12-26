'use strict';

const cp = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { parseStat } = require('../runtime/process-inspection');

const PANE_REQUIRED = 'update_requires_existing_tmux';
const shells = new Set(['bash', 'dash', 'fish', 'ksh', 'ksh93', 'mksh', 'sh', 'zsh']);
const shellFlags = /^(?:--(?:login|noprofile|norc|no-config)|-[il]+)$/;

function observe(pid) {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const info = parseStat(stat);
    if (!info || /[TtXZx]/.test(info.state)) return null;
    // Fields 6 and 7 identify the controlling session and terminal respectively.
    const [, , , session, tty] = stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/);
    return { ...info, session: Number(session), tty: Number(tty) };
}

function isPromptShell(pid) {
    const exe = fs.readlinkSync(`/proc/${pid}/exe`);
    if (!shells.has(path.basename(exe))) return false;
    const argv = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
    // tmux login shells may use a leading '-' in argv[0]. Script and command
    // invocations cannot provide the original prompt after the foreground job exits.
    return argv.pop() === '' && !!argv.shift() && argv.every(arg => shellFlags.test(arg));
}

function readPanePids() {
    const output = cp.execFileSync('tmux', ['list-panes', '-a', '-F', '#{pane_id} #{pane_pid}'], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 750, maxBuffer: 64 * 1024,
        killSignal: 'SIGKILL',
    });
    const panes = new Map();
    for (const line of output.trimEnd().split('\n')) {
        const fields = /^(%(?:0|[1-9]\d*)) ([1-9]\d*)$/.exec(line);
        if (!fields || !Number.isSafeInteger(Number(fields[2]))) throw new Error(PANE_REQUIRED);
        const [, pane, pid] = fields;
        if (panes.has(pane) && panes.get(pane) !== Number(pid)) throw new Error(PANE_REQUIRED);
        panes.set(pane, Number(pid));
    }
    return panes;
}

function resolveProgramUpdatePane(pid = process.pid) {
    try {
        if (!Number.isSafeInteger(pid) || pid < 2) throw new Error(PANE_REQUIRED);
        const panes = readPanePids();
        const bot = observe(pid);
        if (!bot?.tty || bot.pgrp <= 0 || bot.tpgid !== bot.pgrp) throw new Error(PANE_REQUIRED);

        const ancestors = new Map();
        for (let at = bot.ppid; at > 1 && !ancestors.has(at) && ancestors.size < 64;) {
            const info = observe(at);
            if (!info || info.session !== bot.session || info.tty !== bot.tty) break;
            ancestors.set(at, info);
            at = info.ppid;
        }
        const matches = [...panes].filter(([, panePid]) => panePid === pid || ancestors.has(panePid));
        if (matches.length !== 1) throw new Error(PANE_REQUIRED);
        const [[pane, shellPid]] = matches;
        const shell = ancestors.get(shellPid);
        if (!shell || shell.session !== shellPid || shell.pgrp !== shellPid
            || shell.pgrp === bot.pgrp || shell.tpgid !== bot.pgrp || !isPromptShell(shellPid)) {
            throw new Error(PANE_REQUIRED);
        }

        const currentBot = observe(pid);
        const currentShell = observe(shellPid);
        if (currentBot?.starttime === bot.starttime && currentBot.ppid === bot.ppid
            && currentBot.session === bot.session && currentBot.tty === bot.tty
            && currentBot.pgrp === bot.pgrp && currentBot.tpgid === bot.pgrp
            && currentShell?.starttime === shell.starttime && currentShell.session === bot.session
            && currentShell.tty === bot.tty && currentShell.pgrp === shellPid && currentShell.tpgid === bot.pgrp) {
            return pane;
        }
    } catch { /* Process exits and observation errors use the same public reason. */ }
    throw new Error(PANE_REQUIRED);
}

module.exports = { PANE_REQUIRED, resolveProgramUpdatePane };
