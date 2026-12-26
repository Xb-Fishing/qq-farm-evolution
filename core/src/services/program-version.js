'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Z.-]+)?(?:\+[0-9A-Z.-]+)?$/i;
const STABLE_VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const CHANGELOG_LIMIT = 256 * 1024;
function parseVersion(bytes) {
    const value = JSON.parse(String(bytes)).version;
    if (typeof value !== 'string' || value.length > 80 || !VERSION.test(value)) throw new Error('program_version_invalid');
    return value;
}
function installedVersion(root) {
    try { return parseVersion(fs.readFileSync(path.join(root, 'core/package.json'), 'utf8')); }
    catch { return null; }
}
function git(root, args, timeout = 30000) {
    return new Promise((resolve, reject) => execFile('git', args, { cwd: root, timeout, encoding: 'utf8', maxBuffer: CHANGELOG_LIMIT,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }, (error, stdout) => error ? reject(new Error('version_source_unavailable')) : resolve(stdout)));
}
async function targetVersion(root, revision) {
    if (!/^[a-f0-9]{40}$/.test(revision)) throw new Error('version_revision_invalid');
    const object = `${revision}:core/package.json`;
    let bytes;
    try { bytes = await git(root, ['show', object]); }
    catch {
        // Fetch only from the origin whose identity the updater already verified.
        // No worktree, package script, request URL or caller-supplied path is executed.
        await git(root, ['fetch', '--no-tags', 'origin', revision], 60000);
        bytes = await git(root, ['show', object]);
    }
    return parseVersion(bytes);
}
function stableVersion(value) {
    return typeof value === 'string' && value.length <= 80 && STABLE_VERSION.test(value);
}
function isNewer(current, target) {
    if (!stableVersion(current) || !stableVersion(target)) return false;
    const left = current.split('.').map(BigInt);
    const right = target.split('.').map(BigInt);
    const index = left.findIndex((part, i) => part !== right[i]);
    return index !== -1 && left[index] < right[index];
}
async function targetChangelog(root, revision) {
    if (!/^[a-f0-9]{40}$/.test(revision)) throw new Error('version_revision_invalid');
    return git(root, ['show', `${revision}:docs/CHANGELOG.md`], 10000);
}
function selectChangelog(markdown, current, target) {
    if (!isNewer(current, target) || Buffer.byteLength(markdown) > CHANGELOG_LIMIT) return null;
    const sections = new Map();
    let section;
    let sectionDepth = 0;
    let fence;
    for (const line of markdown.split(/\r?\n/)) {
        const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
        if (fence) {
            if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = null;
        } else if (marker && (marker[1][0] === '~' || !marker[2].includes('`'))) {
            fence = marker[1];
        } else {
            const heading = /^ {0,3}(#{1,6})(?:[ \t]+(.*)|$)/.exec(line);
            if (heading) {
                const name = heading[2] || '';
                const version = /^v?(\d+\.\d+\.\d+)(?:\s|$)/.exec(name)?.[1];
                if (/^v?\d+\.\d+\.\d+/.test(name) || heading[1].length <= sectionDepth) {
                    section = undefined;
                    sectionDepth = 0;
                }
                if (isNewer(current, version) && (version === target || isNewer(version, target)) && !sections.has(version)) {
                    section = [];
                    sectionDepth = heading[1].length;
                    sections.set(version, section);
                }
            }
        }
        section?.push(line);
    }
    return sections.has(target) ? [...sections.values()].map(lines => lines.join('\n').trim()).join('\n\n') : null;
}
module.exports = { parseVersion, installedVersion, targetVersion, stableVersion, isNewer, targetChangelog, selectChangelog, CHANGELOG_LIMIT };
