const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');

function setup(t) {
    const sourcePath = require.resolve('../src/services/linked-planting-reminder');
    const accounts = ['main', 'alt-a', 'alt-b'].map(id => ({ id, credentialGeneration: randomUUID() }));
    const links = new Map();
    const sent = [];
    const events = [];
    const prompts = [];
    let currentTime = 100_000;
    let reads = 0;
    let autoPlant = false;
    const workers = Object.fromEntries(accounts.map(account => [account.id, {
        startedAt: currentTime,
        credentialGeneration: account.credentialGeneration,
        status: { connection: { connected: true } },
        process: { send: msg => prompts.push(msg) },
    }]));

    function mockModule(path, exports) {
        const id = require.resolve(path);
        const previous = require.cache[id];
        require.cache[id] = { exports };
        t.after(() => { if (previous) require.cache[id] = previous; else delete require.cache[id]; });
    }

    mockModule('../src/models/store', {
        getAccounts: () => ({ accounts }),
        getHarvestLink: id => {
            reads++;
            return {
                ...(links.get(id) || {}),
                altAccountIds: [...links].filter(([, link]) => link.mainAccountId === id).map(([alt]) => alt),
            };
        },
        isAutomationOn: () => autoPlant,
    });
    mockModule('../src/services/daily-events', { recordEvent: (...args) => events.push(args) });
    mockModule('../src/utils/utils', { log: () => {} });

    t.mock.method(Date, 'now', () => currentTime);
    const previousEpoch = process.env.FARM_SESSION_EPOCH;
    delete process.env.FARM_SESSION_EPOCH;
    t.after(() => {
        delete require.cache[sourcePath];
        if (previousEpoch === undefined) delete process.env.FARM_SESSION_EPOCH;
        else process.env.FARM_SESSION_EPOCH = previousEpoch;
    });

    const service = require(sourcePath);
    const link = (alt, mainAccountId = 'main') => links.set(alt, { mainAccountId, linkId: randomUUID() });
    const observe = (ids = [12, 1], plant = false) => service.observeLinkedEmptyPlots('main', ids, plant, msg => sent.push(msg));
    const relay = (msg = sent.at(-1)) => service.relayPlantingReminder('main', msg, workers);
    return {
        service, accounts, links, workers, sent, prompts, events, link, observe, relay,
        advance: ms => { currentTime += ms; },
        getReads: () => reads,
        enablePlant: () => { autoPlant = true; },
    };
}

test('one reminder per current link and empty plot set, including a newly linked small account', t => {
    const run = setup(t);
    run.link('alt-a');
    assert.equal(run.observe(), false);
    assert.equal(run.getReads(), 0);
    run.advance(5_000);
    assert.equal(run.observe(), true);
    assert.equal(run.relay(), 1);
    assert.equal(run.relay(), 0);
    assert.equal(run.prompts[0].emptyLandCount, 2);
    assert.deepEqual(Object.keys(run.sent[0]).sort(), ['emptyLandCount', 'observedAt', 'revision', 'sourceEpoch', 'type']);
    assert.equal(run.service.receivePlantingReminder('alt-a', run.prompts[0]), true);
    assert.equal(run.service.receivePlantingReminder('alt-a', run.prompts[0]), false);
    assert.match(run.events[0][3], /好友个人信息页.*4 级.*自己仓库/);

    run.link('alt-b');
    assert.equal(run.observe([1, 12, 12]), false);
    run.advance(15_000);
    assert.equal(run.observe([12, 1]), true);
    assert.equal(run.relay(), 1);
    assert.equal(run.prompts.at(-1).altAccountId, 'alt-b');

    run.advance(1);
    assert.equal(run.observe([1, 5]), true);
    assert.equal(run.relay(), 2);
    run.advance(1);
    assert.equal(run.observe([]), false);
    assert.equal(run.observe([1, 5]), true);
    assert.equal(run.relay(), 2);
});

test('accounts without links avoid repeated reads and enabled planting suppresses sends and relay', t => {
    const run = setup(t);
    run.advance(6_000);
    assert.equal(run.observe(), false);
    assert.equal(run.observe(), false);
    assert.equal(run.getReads(), 1);
    run.link('alt-a');
    run.advance(15_000);
    assert.equal(run.observe(null), false);
    assert.equal(run.observe([0]), false);
    assert.equal(run.observe([1], true), false);
    assert.equal(run.observe(), true);
    run.enablePlant();
    assert.equal(run.relay(), 0);
    assert.deepEqual(run.prompts, []);
});

test('rerouting and replaced identities reject stale or misrouted messages', t => {
    const run = setup(t);
    run.link('alt-a');
    run.advance(6_000);
    run.observe();
    assert.equal(run.service.relayPlantingReminder('alt-a', run.sent[0], run.workers), 0);
    assert.equal(run.relay({ ...run.sent[0], observedAt: Date.now() + 1 }), 0);
    run.workers.main.startedAt = Date.now() + 1;
    assert.equal(run.relay(), 0);
    run.workers.main.startedAt = 100_000;
    assert.equal(run.relay(), 1);

    const first = run.prompts[0];
    assert.equal(run.service.receivePlantingReminder('alt-b', first), false);
    run.link('alt-a');
    assert.equal(run.service.receivePlantingReminder('alt-a', first), false);
    run.advance(15_000);
    run.observe();
    assert.equal(run.relay(), 1);
    const relinked = run.prompts.at(-1);
    run.accounts[0].credentialGeneration = randomUUID();
    assert.equal(run.service.receivePlantingReminder('alt-a', relinked), false);
    run.accounts[0].credentialGeneration = relinked.mainCredentialGeneration;
    run.accounts[1].credentialGeneration = randomUUID();
    assert.equal(run.service.receivePlantingReminder('alt-a', relinked), false);
    run.accounts[1].credentialGeneration = relinked.credentialGeneration;
    run.advance(30_001);
    assert.equal(run.service.receivePlantingReminder('alt-a', relinked), false);
    assert.equal(run.relay(), 0);
    assert.deepEqual(run.events, []);
});

test('persistent business epochs bound delivery, and an unqueued target can retry', t => {
    const run = setup(t);
    run.link('alt-a');
    run.advance(6_000);
    const source = run.workers.main;
    const target = run.workers['alt-a'];
    for (const [record, epoch] of [[source, 'main-epoch'], [target, 'alt-epoch']]) {
        Object.assign(record.process, { persistentSession: true, controlConnected: true, businessInitialized: true });
        record.sessionFacts = { game: { connected: true }, business: { ready: true, epoch } };
    }

    process.env.FARM_SESSION_EPOCH = 'old-epoch';
    run.observe();
    assert.equal(run.relay(), 0);
    process.env.FARM_SESSION_EPOCH = 'main-epoch';
    run.advance(15_000);
    target.process.send = () => false;
    run.observe();
    assert.equal(run.relay(), 0);
    target.process.send = msg => run.prompts.push(msg);
    run.advance(15_000);
    run.observe();
    assert.equal(run.relay(), 1);

    process.env.FARM_SESSION_EPOCH = 'wrong-alt-epoch';
    assert.equal(run.service.receivePlantingReminder('alt-a', run.prompts[0]), false);
    process.env.FARM_SESSION_EPOCH = 'alt-epoch';
    assert.equal(run.service.receivePlantingReminder('alt-a', run.prompts[0]), true);
});
