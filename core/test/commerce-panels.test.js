'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createPanelCache } = require('../src/services/commerce-panels');

function fixture() {
  const cache = createPanelCache('cooling down');
  const owner = { key: 'synthetic', connection: {}, valid: () => true };
  const read = (load, key = 'catalog', current = owner) => cache.read(key, current, 60_000, load);
  return { cache, owner, read };
}

test('a retired in-flight quote can neither displace a new quote nor cool down the next read', async () => {
  for (const fail of [false, true]) {
    const { cache, read } = fixture();
    let resolve;
    let reject;
    const first = new Promise((accept, refuse) => { resolve = accept; reject = refuse; });
    let calls = 0;
    const prior = read(() => { calls++; return first; });
    const second = read(() => { calls++; });
    await Promise.resolve();
    assert.equal(calls, 1);
    cache.clear();
    assert.equal(await read(() => 'new price'), 'new price');
    assert.equal(cache.idle(), false);
    if (fail) reject(new Error('late disconnect'));
    else resolve('old price');
    await Promise.all([prior, second].map(p => assert.rejects(p, fail ? /late disconnect/ : /商品已更新/)));
    assert.equal(cache.idle(), true);
    assert.equal(await read(() => assert.fail('unexpected load')), 'new price');
  }
});

test('a synchronous loader failure respects cooldown without affecting another listing or login', async () => {
  const { cache, owner, read } = fixture();
  const load = () => { throw new Error('source offline'); };
  await assert.rejects(read(load), /source offline/);
  assert.equal(cache.idle(), true);
  await assert.rejects(read(load), /cooling down/);
  assert.equal(await read(() => 'stock', 'other'), 'stock');
  assert.equal(await read(() => 'online', 'catalog', { ...owner, connection: {} }), 'online');
});

test('a restored worker never serves an unidentified old price, and invalid owners cannot read cached prices', async () => {
  const { cache, owner, read } = fixture();
  await read(() => 11);
  const state = cache.snapshot();
  assert.equal(state.catalog.value, 11);
  cache.restore(state);
  assert.equal(await read(() => 13), 13);
  await assert.rejects(read(() => 14, 'catalog', { ...owner, valid: () => false }), /账号连接已变更/);
});

test('peek only returns a completed, unexpired quote for a valid matching owner and connection', async () => {
  const { cache, owner, read } = fixture();
  assert.equal(cache.peek('catalog', owner), undefined);
  let resolve;
  const pending = read(() => new Promise(accept => { resolve = accept; }));
  await Promise.resolve();
  assert.equal(cache.peek('catalog', owner), undefined);
  resolve('active quote');
  await pending;
  assert.equal(cache.peek('catalog', { ...owner }), 'active quote');
  assert.equal(cache.peek('catalog', { ...owner, key: 'another account' }), undefined);
  assert.equal(cache.peek('catalog', { ...owner, connection: {} }), undefined);
  assert.equal(cache.peek('catalog', { ...owner, valid: () => false }), undefined);
  assert.equal(cache.peek('another shelf', owner), undefined);
  await cache.read('expired', owner, 0, () => 'stale quote');
  assert.equal(cache.peek('expired', owner), undefined);
  await assert.rejects(read(() => { throw new Error('offline'); }, 'cooling down'), /offline/);
  assert.equal(cache.peek('cooling down', owner), undefined);
  cache.restore(cache.snapshot());
  assert.equal(cache.peek('catalog', owner), undefined);
  await read(() => 'replacement quote');
  cache.clear();
  assert.equal(cache.peek('catalog', owner), undefined);
});

test('peek rejects a quote whose recorded owner is no longer valid', async () => {
  const { cache, owner, read } = fixture();
  let valid = true;
  await read(() => 'quote', 'catalog', { ...owner, valid: () => valid });
  valid = false;
  assert.equal(cache.peek('catalog', owner), undefined);
});
