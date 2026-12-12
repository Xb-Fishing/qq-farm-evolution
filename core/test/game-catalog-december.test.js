const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { auditBagSeedCoverage } = require('../src/services/seed-catalog-audit');
const { getPlantBySeedId, getItemById, getPlantById, getSeedImageBySeedId, getSeedImageByName, getItemImageById } = require('../src/config/gameConfig');

test('December crops resolve from seed to plant, footprint and ordinary or golden fruit', () => {
  for (const seed of [20533, 20441, 21159, 21394, 21467, 22990, 26024, 26086, 29007, 29010, 29011]) {
    const plant = getPlantBySeedId(seed);
    assert.equal(getItemById(seed).name, `${plant.name}种子`);
    assert.equal(plant.size, 1);
    assert.equal(getItemById(plant.fruit.id).name, plant.name);
    if (plant.mutant_effect_plant) {
      const golden = getPlantById(Number(plant.mutant_effect_plant.split(':')[1]));
      assert.equal(getItemById(golden.fruit.id).type, 17);
    }
  }
  assert.equal(getPlantBySeedId(26084).size, 1);
  assert.equal(getPlantBySeedId(29003).size, 2);
  assert.equal(getPlantBySeedId(29999), undefined);
});

test('seed packets match the crop asset and label and cover inventory without concealing unknown seeds', () => {
  const base = path.resolve(__dirname, '../src/gameConfig/seed_badges');
  const packs = fs.readdirSync(base).filter(file => file.endsWith('.svg'));
  const names = new Set();
  assert.ok(packs.length >= 11);
  for (const file of packs) {
    const id = Number(file.split('_')[0]);
    const item = getItemById(id);
    assert.equal(file, `${id}_${item.asset_name}.svg`);
    const asset = fs.readFileSync(path.join(base, file), 'utf8');
    assert.match(asset, /width="128" height="128" viewBox="0 0 128 128"/);
    assert.ok(asset.includes(`<title>${item.name}</title>`));
    assert.doesNotMatch(asset, /<script|<image|href=|on\w+\s*=|<foreignObject|url\(/i);
    const url = getSeedImageBySeedId(id);
    assert.ok(url === `/seed-badges/${file}` || url.startsWith('/game-config/seed_images_named/'));
    assert.equal(getItemImageById(id), url);
    assert.ok(getSeedImageByName(item.name));
    assert.deepEqual(auditBagSeedCoverage([{ id, count: 1 }], [{ seedId: id }]).issues, []);
    names.add(url);
  }
  assert.equal(names.size, packs.length);
  assert.equal(getSeedImageBySeedId(29999), '');
  assert.equal(getItemImageById(29999), '');
  assert.ok(auditBagSeedCoverage([{ id: 29999, count: 1 }], [{ seedId: 29999 }]).issues
    .some(issue => issue.kind === 'seed_icon_missing'));
});
