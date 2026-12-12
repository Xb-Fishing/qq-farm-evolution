const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createGameSceneCoordinator } = require('../src/runtime/game-scene-coordinator');
const { decode, encode } = require('../src/runtime/session-codec');

test('protection rejecting a scene entry before send keeps the confirmed farm scene', async () => {
  const attempts = [];
  const persisted = [];
  let recoveryScheduled = false;
  let paused = true;
  const scene = createGameSceneCoordinator({
    identity: () => ({ key: 'farm-session-fixture', connected: true, level: 30, revision: 1 }),
    profile: () => ({ policySupported: true, enabled: false }),
    encodeScene: id => id,
    save: state => persisted.push(state.scene),
    scheduleRecovery: () => { recoveryScheduled = true; },
    send: async (_service, method, body) => {
      attempts.push([method, body]);
      if (paused) {
        throw decode(encode(Object.assign(new Error('局部暂停'), {
          code: 'LOCAL_BUSINESS_PAUSED', pauseRemainMs: 1000,
        })));
      }
      return { body: Buffer.from([1]) };
    },
  });
  await assert.rejects(scene.run(() => assert.fail('scene entry did not send')), {
    code: 'LOCAL_BUSINESS_PAUSED',
  });
  assert.deepEqual(attempts, [['PlayerSceneLogin', 2]]);
  assert.deepEqual(persisted, [0, 1]);
  assert.equal(scene.snapshot().scene, 1);
  assert.equal(scene.snapshot().recoveryRequired, false);
  assert.equal(recoveryScheduled, false);
  paused = false;
  await scene.send('gamepb.itempb.ItemService', 'Bag', Buffer.alloc(0));
  assert.equal(attempts.at(-1)[0], 'Bag');
});
