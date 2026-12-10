'use strict';

const QQ_FRIEND_LIST_BATCH_SIZE = 35;
const AUTO_BATCHES_PER_TURN = 3;

// Only unfinished scans use this wake. A mature target has its own deadline.
function nextRosterPageAt(now) { return now + 2000 + Math.floor(Math.random() * 2001); }

module.exports = { QQ_FRIEND_LIST_BATCH_SIZE, AUTO_BATCHES_PER_TURN, nextRosterPageAt };
