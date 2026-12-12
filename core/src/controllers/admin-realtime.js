'use strict';

// Room membership can outlive a session, a role change or an account switch.
// Check the current session while delivering each delta, just as for snapshots.
// Only inspect local subscribers to this account, never scan the entire panel.
function createRealtimePublisher({ io, getSocketSession, canAccessAccount }) {
  return (accountId, event, payload) => {
    const room = `account:${accountId}`;
    const members = io.sockets.adapter.rooms.get(room);
    if (!members) return;
    for (const id of members) {
      const socket = io.sockets.sockets.get(id);
      if (socket?.data?.accountId !== accountId) continue;
      try {
        const currentUser = getSocketSession(socket);
        if (currentUser && canAccessAccount({ currentUser }, accountId)) {
          socket.emit(event, payload);
          continue;
        }
        delete socket.data.accountId;
        socket.leave(room);
        socket.emit('subscribed', { accountId: 'all', error: '账号权限已变化，请重新选择账号' });
      } catch { /* A failed lookup or a closing socket must not affect the other recipients. */ }
    }
  };
}

module.exports = { createRealtimePublisher };
