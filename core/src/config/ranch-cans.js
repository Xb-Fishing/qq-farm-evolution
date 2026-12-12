'use strict';

// Scene 2 MCItemInfo lists can items by bucket type and the time each adds.
const BUCKETS = [
  { id: '7003', type: 2, cans: ['80021', '80022', '80023', '80024'] },
  { id: '7004', type: 1, cans: ['80031', '80032', '80033', '80034'] },
];

// The bucket quantity is a balance in seconds, not a stack of cans.
const balances = new Set(BUCKETS.map(bucket => Number(bucket.id)));
const isRanchCanBalance = itemId => balances.has(Number(itemId));

module.exports = { BUCKETS, isRanchCanBalance };
