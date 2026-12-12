'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createRealtimePublisher } = require('../src/controllers/admin-realtime');
const { createAdminAccountAccess } = require('../src/controllers/admin-account-access');

for (const event of ['status:update', 'log:new', 'account-log:new']) {
  test(`${event} rechecks account access for each recipient after subscribe`, () => {
    const rooms = new Map();
    const sockets = new Map();
    const io = { sockets: { adapter: { rooms }, sockets } };
    const accounts = [{ id: 'a', username: 'first' }];
    const { canAccessAccount } = createAdminAccountAccess({
      store: { getGlobalWxConfig: () => ({}) },
      getProvider: () => ({ getAccounts: () => ({ accounts }) }),
    });
    const publish = createRealtimePublisher({
      io, canAccessAccount,
      getSocketSession: socket => {
        if (socket.failed) throw new Error('session unavailable');
        return socket.user;
      },
    });
    function subscribe(id, username, role = 'user', accountId = 'a') {
      const entries = [];
      const room = `account:${accountId}`;
      if (!rooms.has(room)) rooms.set(room, new Set());
      rooms.get(room).add(id);
      const socket = {
        data: { accountId }, entries, user: { username, role },
        leave: name => rooms.get(name).delete(id),
        emit: (name, data) => { if (name === event) entries.push(data); },
      };
      sockets.set(id, socket);
      return socket;
    }
    const user = subscribe('1', 'first');
    const expired = subscribe('2', 'admin', 'admin');
    const switched = subscribe('3', 'admin', 'admin');
    const other = subscribe('4', 'admin', 'admin', 'b');
    const lost = subscribe('5', 'admin', 'admin');
    const owner = subscribe('6', 'admin', 'super_admin');
    publish('a', event, 1);
    accounts[0].username = 'second';
    expired.user = null;
    switched.data.accountId = 'b';
    lost.failed = true;
    publish('a', event, 2);
    assert.deepEqual(user.entries, [1]);
    assert.deepEqual(expired.entries, [1]);
    assert.deepEqual(switched.entries, [1]);
    assert.deepEqual(other.entries, []);
    assert.deepEqual(lost.entries, [1]);
    assert.deepEqual(owner.entries, [1, 2]);
    assert.equal(switched.data.accountId, 'b');
    assert.equal(rooms.get('account:a').has('1'), false);
    assert.equal(rooms.get('account:a').has('2'), false);
  });
}
