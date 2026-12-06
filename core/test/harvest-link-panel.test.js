'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { vue, WEB, compileSfcModule, render, makeNode, textOf, findAll, buttonsOf, flush } = require('./activity-availability.test.js');

test('account settings binds and unbinds a small account and reloads the selected account', async () => {
  const alt = { id: 'synthetic-alt', name: '测试小号' };
  const main = { id: 'synthetic-main', name: '测试大号' };
  const altPath = `/api/accounts/${alt.id}/harvest-link`;
  const mainPath = `/api/accounts/${main.id}/harvest-link`;
  let binding = null;
  const reads = [];
  const writes = [];
  function response(url) {
    assert.ok([altPath, mainPath].includes(url));
    return { data: { ok: true, data: {
      mainAccountId: url === altPath ? binding : null,
      altAccountIds: url === mainPath && binding ? [alt.id] : [],
      eligibleMainAccountIds: url === altPath ? [main.id] : [],
    } } };
  }
  const api = {
    async get(url, { signal }) {
      reads.push({ url, signal });
      return response(url);
    },
    async put(url, body) {
      assert.equal(url, altPath);
      writes.push(body);
      binding = body.mainAccountId;
      return response(url);
    },
  };
  const hiddenModal = { __esModule: true, default: { render: () => null } };
  const AccountSettingsTab = compileSfcModule(path.join(WEB, 'src/components/settings/AccountSettingsTab.vue'), spec => {
    if (spec === 'vue') return vue;
    if (spec === 'axios') return { isAxiosError: () => false };
    if (spec === '@/api') return { __esModule: true, default: api };
    if (spec === '@/stores/account') return { getPlatformClass: () => '', getPlatformLabel: () => '' };
    if (spec === '@/components/AccountModal.vue' || spec === '@/components/ConfirmModal.vue') return hiddenModal;
    return undefined;
  });
  const root = makeNode('root');
  const button = label => buttonsOf(root).find(node => textOf(node).trim() === label);
  async function open(account) {
    const toggle = buttonsOf(root).find(node => node.props.id === `harvest-link-button-${account.id}`);
    assert.ok(toggle);
    toggle.props.onClick({ stopPropagation() {} });
    await flush();
  }

  try {
    render(vue.h(AccountSettingsTab, {
      accounts: [alt, main], accountsLoading: false, currentAccountId: null, userIsAdmin: false, stoppedAccountsCount: 2,
      showModal: false, editingAccount: null, showDeleteConfirm: false, deleteLoading: false, accountToDelete: null,
      showClearStoppedConfirm: false, clearStoppedLoading: false, refreshWxCodesLoading: false, defaultPlanApplyingId: '',
    }), root);
    assert.deepEqual(reads, []);
    await open(alt);
    assert.match(textOf(root), /当前角色：未关联/);
    assert.equal(button('保存关联').props.disabled, true);
    const [select] = findAll(root, node => node.tag === 'select');
    select.props['onUpdate:modelValue'](main.id);
    await vue.nextTick();
    assert.equal(button('保存关联').props.disabled, false);
    const [form] = findAll(root, node => node.tag === 'form');
    form.props.onSubmit({ preventDefault() {} });
    await flush();
    assert.deepEqual(writes, [{ mainAccountId: main.id }]);
    assert.match(textOf(root), /关联大号：测试大号/);

    await open(main);
    assert.equal(reads[0].signal.aborted, true);
    assert.match(textOf(root), /当前角色：大号/);
    assert.equal(button('解除关联'), undefined);
    await open(alt);
    assert.equal(reads[1].signal.aborted, true);
    assert.deepEqual(reads.map(read => read.url), [altPath, mainPath, altPath]);
    button('解除关联').props.onClick({});
    await flush();
    assert.deepEqual(writes, [{ mainAccountId: main.id }, { mainAccountId: null }]);
    assert.match(textOf(root), /当前角色：未关联/);
    assert.equal(button('解除关联'), undefined);
    await open(main);
    assert.equal(reads.at(-1).url, mainPath);
    assert.match(textOf(root), /当前角色：未关联/);
  } finally {
    render(null, root);
  }
});
