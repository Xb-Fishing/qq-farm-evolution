const test = require('node:test');
const assert = require('node:assert/strict');
const { getPlantBySeedId, getItemById, getPlantById } = require('../src/config/gameConfig');

test('December crops resolve from seed to plant, footprint and ordinary or golden fruit', () => {
  for (const seed of [20533, 20441, 21159, 21394, 21467, 22990, 26024, 26086, 29007, 29010, 29011]) {
    const plant = getPlantBySeedId(seed);
    assert.equal(getItemById(seed).name, plant.name + '种子');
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
