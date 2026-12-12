'use strict';

// Package inspection must not load the updater, publisher, or preload code.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
function read(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }
function within(root, relative) {
    if (typeof relative !== 'string' || !relative || path.isAbsolute(relative) || relative.split(/[\\/]/).some(p => !p || p === '.' || p === '..')) throw new Error('overlay_path_invalid');
    const target = path.resolve(root, relative);
    if (!target.startsWith(path.resolve(root) + path.sep)) throw new Error('overlay_path_invalid');
    return target;
}
function walk(root, prefix = '') {
    return fs.readdirSync(path.join(root, prefix), { withFileTypes: true }).filter(e => !e.name.startsWith('.fuse')).flatMap(e => {
        const file = path.join(prefix, e.name);
        if (e.isDirectory()) return walk(root, file);
        if (!e.isFile()) throw new Error('overlay_non_regular');
        return [file];
    });
}
function verifyPackage(root) {
    const manifestFile = path.join(root, 'manifest.json');
    if (!fs.lstatSync(manifestFile).isFile() || fs.realpathSync(manifestFile) !== manifestFile) {
        throw new Error('overlay_manifest_invalid');
    }
    // Verify and identify the same bytes even if the registered link changes.
    const bytes = fs.readFileSync(manifestFile);
    const manifest = JSON.parse(bytes.toString('utf8'));
    if (manifest.version !== 1 || manifest.localOnly !== true || !Array.isArray(manifest.modules) || !Array.isArray(manifest.assets)) throw new Error('overlay_manifest_invalid');
    const paths = new Set(['manifest.json']);
    for (const entry of [...manifest.modules.map(m => ({ file: m.override, sha256: m.sha256 })), ...manifest.assets,
        { file: 'acceptance.json', sha256: manifest.acceptanceSha256 }, { file: 'preload.cjs', sha256: manifest.privatePreloadSha256 }]) {
        const full = within(root, entry.file);
        const relative = path.relative(root, full);
        if (paths.has(relative)) throw new Error('overlay_duplicate_path');
        paths.add(relative);
        if (!fs.lstatSync(full).isFile() || fs.realpathSync(full) !== full || sha(fs.readFileSync(full)) !== entry.sha256) throw new Error('overlay_content_drift');
    }
    const acceptance = read(path.join(root, 'acceptance.json'));
    const full = acceptance.state === 'passed' && acceptance.checks?.join(',') === 'backend,frontend';
    const release = acceptance.kind === 'published-release' && acceptance.state === 'published';
    if ((!full && !release) || acceptance.fingerprint !== manifest.sourceFingerprint) throw new Error('overlay_acceptance_invalid');
    return { manifest, digest: sha(bytes) };
}

module.exports = { sha, read, within, walk, verifyPackage };
