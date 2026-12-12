'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

for (const project of ['core', 'web']) {
  test(`${project} standalone install matches the declared dependencies`, () => {
    const read = file => JSON.parse(fs.readFileSync(path.resolve(__dirname, '../..', project, file), 'utf8'));
    const manifest = read('package.json');
    const lock = read('package-lock.json');
    for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
      const declared = manifest[field] || {};
      assert.deepEqual(lock.packages[''][field] || {}, declared, field);
      for (const [name, range] of Object.entries(declared)) {
        const entry = lock.packages[`node_modules/${name}`];
        assert.ok(entry, name);
        if (/^\d+\.\d+\.\d+$/.test(range)) assert.equal(entry.version, range, name);
      }
    }
  });
}
