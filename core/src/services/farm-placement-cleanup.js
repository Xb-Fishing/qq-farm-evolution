'use strict';

const { decimalOf } = require('./item-amounts');
const { createFeatureJournal, isInt } = require('./feature-journal');
const catalog = require('./friend-item-catalog.json');

// The owner action on a firework lights it. Neither placing items on friends'
// farms nor clearing land pests grants permission for this action.
const switches = new Map([
  ['6011', 'farm_clear_props'], ['6012', 'farm_clear_props'],
  ['6001', 'farm_light_fireworks'], ['6002', 'farm_light_fireworks'],
]);
const schema = {
  initial: () => ({ latest: {} }),
  active: () => true,
  validate: r => r.latest && typeof r.latest === 'object' && !Array.isArray(r.latest)
    && Object.entries(r.latest).every(([id, row]) => switches.has(id) && isInt(row?.placed, 1)
      && isInt(row.expires, row.placed + 1) && ['pending', 'ack', 'done', 'rejected'].includes(row.state)),
};
const allowed = (policy, id) => policy.farm === true && policy[switches.get(id)] === true;
const sendRequest = (...args) => require('./own-quiet-priority').wrapSend(require('../utils/network').sendMsgAsync)(...args);

function createCleanup({
  dir, now = () => require('../utils/utils').getServerTimeMs(),
  policy = () => require('../models/store').getAutomation(),
  gid = () => require('../utils/network').getUserState().gid,
  ownership = () => require('./commerce-ledger').ownership(), send = sendRequest,
} = {}) {
  // Capture before AllLands. Never retarget a delayed snapshot to a later session.
  return function begin() {
    const start = now();
    const enabled = { ...policy() };
    const owner = ownership();
    const host = decimalOf(gid());
    return async (reply, ready) => {
      const rows = reply?.social_events;
      const current = () => owner.valid() && host === decimalOf(gid()) && ready()
        && now() >= start && now() - start < 10000;
      if (!host || host === '0' || !current() || !Array.isArray(rows)
        || !Array.isArray(reply.lands) || !reply.lands.some(land => land?.unlocked === true && Number(decimalOf(land.id)) > 0)) return [];
      const run = createFeatureJournal('farm-placements', {
        dir, now, ownership: () => owner,
        rpc: async (method, id) => {
          const { types } = require('../utils/proto');
          const request = types.FarmingRequest;
          const bytes = request.encode(request.fromObject({
            host_gid: host, field_3: 0, field_4: 0, social_event_item_ids: [id],
          })).finish();
          const result = await send('gamepb.plantpb.PlantService', method, bytes);
          return types.FarmingReply.decode(result.body);
        },
      });
      return run(schema, async ctx => {
        const messages = [];
        const { latest } = ctx.record;
        const at = Math.floor(ctx.now() / 1000);
        for (const [id, previous] of Object.entries(latest)) {
          if (previous.state === 'done' || rows.some(row => decimalOf(row?.item_id) === id)) continue;
          // Disappearance can also mean manual collection or expiry. Allow a
          // newer placement without attributing an uncertain result to us.
          const acknowledged = previous.state === 'ack';
          previous.state = 'done';
          ctx.save();
          if (acknowledged && previous.expires > at) messages.push(`${catalog[id].name}已不在场`);
        }
        for (const id of switches.keys()) {
          if (!allowed(enabled, id)) continue;
          // The request addresses a type, not an instance. Reject ambiguous groups.
          const matching = rows.filter(row => decimalOf(row?.item_id) === id);
          if (matching.length !== 1 || !allowed(policy(), id)) continue;
          const row = matching[0];
          const placed = Number(decimalOf(row.timestamp));
          const expires = Number(decimalOf(row.expire_time));
          const visitor = decimalOf(row.visitor_gid);
          const prev = latest[id];
          if (!visitor || visitor === '0' || !isInt(placed, 1, at) || !isInt(expires, at + 5)
            || (prev && (placed <= prev.placed || (prev.state === 'pending' && placed < prev.expires)))) continue;
          // ctx.write persists the hold before dispatch. A lost reply cannot
          // authorize another click, including after a reconnect or restart.
          latest[id] = { placed, expires, state: 'pending' };
          const result = await ctx.write('Farming', id);
          if (result.unsent) {
            if (prev) latest[id] = prev;
            else delete latest[id];
          } else if (result.rejected) {
            latest[id].state = 'rejected';
            messages.push(`${catalog[id].name}场上互动被拒绝`);
          } else {
            const rewards = result.reply?.social_event_rewards;
            const confirmed = rewards?.length === 1 && decimalOf(rewards[0].item_id) === id;
            if (confirmed) latest[id].state = 'ack';
            messages.push(catalog[id].name + (confirmed ? '等待巡田复核' : '结果待核对，已暂停重复操作'));
          }
          ctx.save();
          break;
        }
        return messages;
      }, current);
    };
  };
}

module.exports = { createCleanup, begin: createCleanup() };
