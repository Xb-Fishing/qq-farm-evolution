'use strict';

const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'travel-session-'));
process.env.FARM_DATA_DIR = root;
require('node:test').after(() => fs.rmSync(root, { recursive: true, force: true }));
const { createPetTravel } = require('../../src/services/pet-travel');

const friend = '3500012387';
const company = '3500045678';
const token = randomUUID();
const invite = { gid: friend, name: '同行', trip: '130001', state: 1, token, duration: 14000, minutes: 240, elapsed: 50 };

function setup(t) {
  const dir = fs.mkdtempSync(path.join(root, 'travel-team-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const now = Date.parse('2026-12-12T08:00:00Z') / 1000;
  const f = {
    dir, now, calls: [], writes: [], socket: {}, owner: 'one', blocked: new Set(), valid: true, fragments: 35,
    data: { trip: { owned: [{ dog: 90001 }, { dog: 90003 }], roster: [] },
      inventory: [{ id: 8010011, count: 3 }, { id: 70110001, count: 1 }], letters: [], companions: [] },
    GetDogInfo: { current: 90001 }, GetCardBook: { cards: [], albums: [{ book: 1, claimed: [] }] },
    List: { groups: [] }, GetMap: { cities: [] }, GetDailyQuota: { gifts: 3, requests: 1 }, GetCardInbox: { messages: [] },
    ListSentInvites: { canInvite: true, friends: [{ friend: { gid: friend, name: '小青', level: 20 }, busy: 1 },
      { friend: { gid: company, name: '小松', level: 30 }, busy: 1 }] },
    ListReceivedInvites: { invites: [{ ...invite }] },
    GetFriendCardCounts: { count: 0, friends: [{ gid: friend, count: 2, valid: true, unlocked: true },
      { gid: company, count: 0, valid: true, unlocked: true }] },
  };
  f.GetTravelInfo = { data: f.data };
  f.travel = (other, offset = -10) => {
    f.data.serial = '23';
    f.data.inviteToken = 'outgoing_example_code';
    Object.assign(f.data.trip, { start: f.now + offset, end: f.now + 14400, roster: [{ dog: 90003, state: 2 }] });
    f.data.companions = other ? [{ gid: other, role: 2, nickname: '小青' }] : [{ role: 1 }];
  };
  f.file = () => path.join(dir, 'game-actions', `${f.owner}.travel.json`);
  f.record = () => JSON.parse(fs.readFileSync(f.file(), 'utf8'));
  f.handler = async (method, input) => {
    f.calls.push(method);
    if (Object.hasOwn(f, method)) {
      await f.onRead?.(method, input);
      return structuredClone(f[method]);
    }
    f.writes.push({ method, input, record: f.record() });
    if (f.onWrite) return f.onWrite(method, input);
    if (method === 'PlaceItem') {
      f.travel(input.host);
      return structuredClone(f.GetTravelInfo);
    }
    if (method === 'SendInvite') return { token: f.data.inviteToken, trip: f.data.serial };
    throw new Error('unexpected method');
  };
  f.make = () => createPetTravel({
    dir, now: () => f.now * 1000, gold: () => ({ known: true, amount: '100000' }),
    ownership: () => {
      const { socket, owner } = f;
      return { account: owner, connection: socket, key: owner, valid: () => f.valid && socket === f.socket && owner === f.owner };
    },
    rpc: f.handler,
    permission: () => ({ quiet: Boolean(f.quiet), allows: id => !f.blocked.has(id) }),
    bag: async () => {
      await f.onRead?.('Bag');
      return { item_bag: { items: [{ id: 1010, count: f.fragments }] } };
    },
  });
  f.api = f.make();
  f.configure = async (changes, accept = true) => {
    const { revision, policy } = await f.api.panel();
    return f.api.configure({ revision, policy: { ...policy, ...changes }, acceptGold: true,
      acceptSocial: accept, acceptFragments: accept });
  };
  f.tick = () => f.api.tick(() => f.valid);
  f.action = async input => f.api.action({ stamp: (await f.api.panel()).travel.stamp, ...input });
  return f;
}

module.exports = { setup, friend, company, token, invite };
