'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { vue, WEB, compileSfcModule, render, makeNode, textOf, findAll, buttonsOf, flush } = require('./activity-availability.test');

test('scheduled ripen card reads, saves and disables the selected account in Beijing time', async () => {
  const accountA = '/api/accounts/fixture-a/scheduled-ripen';
  const accountB = '/api/accounts/fixture-b/scheduled-ripen';
  const nextRunAt = Date.UTC(2026, 11, 6, 23, 10);
  const reads = [];
  const writes = [];
  const schedules = new Map([
    [accountA, { enabled: false, time: '08:00', nextRunAt: null, lastRun: null }],
    [accountB, { enabled: true, time: '07:10', nextRunAt, lastRun: {
      startedAt: Date.UTC(2026, 11, 5, 23, 10), status: 'partial', message: '已收 2 块，1 块未成熟',
    } }],
  ]);
  function response(url) {
    assert.ok(schedules.has(url));
    return { data: { ok: true, data: schedules.get(url) } };
  }
  const api = {
    async get(url, { signal }) {
      reads.push({ url, signal });
      return response(url);
    },
    async put(url, body) {
      writes.push({ url, body });
      schedules.set(url, { ...schedules.get(url), ...body, nextRunAt: body.enabled ? nextRunAt : null });
      return response(url);
    },
  };
  const ScheduledRipenCard = compileSfcModule(path.join(WEB, 'src/components/settings/ScheduledRipenCard.vue'), spec => {
    if (spec === 'vue') return vue;
    if (spec === '@/api') return { __esModule: true, default: api };
    return undefined;
  });
  const root = makeNode('root');
  const input = type => findAll(root, node => node.tag === 'input' && node.props.type === type)[0];
  const save = () => buttonsOf(root).find(node => node.props.type === 'submit');
  const mount = accountId => render(vue.h(ScheduledRipenCard, { accountId, key: accountId }), root);
  async function submit() {
    const [form] = findAll(root, node => node.tag === 'form');
    form.props.onSubmit({ preventDefault() {} });
    await flush();
  }

  try {
    mount('fixture-a');
    await flush();
    assert.deepEqual(reads.map(({ url }) => url), [accountA]);
    assert.deepEqual(writes, []);
    assert.equal(input('checkbox').checked, false);
    assert.equal(input('time').value, '08:00');
    assert.match(textOf(root), /下次执行（北京时间）\s*已关闭/);
    assert.equal(save().props.disabled, true);

    input('checkbox').props['onUpdate:modelValue'](true);
    input('time').props['onUpdate:modelValue']('07:10');
    await flush();
    assert.equal(save().props.disabled, false);
    await submit();
    assert.deepEqual(writes, [{ url: accountA, body: { enabled: true, time: '07:10' } }]);
    assert.match(textOf(root), /2026\/12\/07\s+07:10/);

    mount('fixture-b');
    await flush();
    assert.equal(reads[0].signal.aborted, true);
    assert.deepEqual(reads.map(({ url }) => url), [accountA, accountB]);
    assert.match(textOf(root), /部分完成\s*·\s*已收 2 块，1 块未成熟/);

    input('checkbox').props['onUpdate:modelValue'](false);
    await flush();
    await submit();
    assert.deepEqual(writes[1], { url: accountB, body: { enabled: false, time: '07:10' } });
    assert.match(textOf(root), /下次执行（北京时间）\s*已关闭/);
  } finally {
    render(null, root);
  }
});
