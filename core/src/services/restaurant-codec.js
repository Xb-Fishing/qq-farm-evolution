'use strict';

const protobuf = require('protobufjs');
const path = require('node:path');

// Keep scene-specific messages out of the farm's global activity decoder.
const base = `syntax = "proto3";
message Empty {}
message Item { int64 id = 1; int64 count = 2; int64 expire_time = 3; bool is_locked = 9; }
message DishSlot {
  int64 slot_id = 1; optional bool unlocked = 2; int32 slot_type = 3;
  int64 dish_id = 4; int64 remaining = 5; int64 capacity = 6;
}
message DishSlots { repeated DishSlot main_slot = 1; repeated DishSlot side_slot = 2; }
message Profile { string name = 1; int64 level = 2; int64 exp = 3; int64 created_at = 4; }
message Forecast { int64 sell_out_at_ms = 1; }
message Trash { int64 trash_id = 1; }
message Social { repeated Trash trashes = 2; bool can_clean_trash = 4; }
message Restaurant {
  Profile profile = 1; int32 status = 2; DishSlots dish_slots = 4;
  repeated bytes open_orders = 5; Forecast business_forecast = 10; Social social = 12;
}
message GetRestaurantReply { Restaurant restaurant = 1; }
message GetBagRequest { int32 global_scene_id = 1; }
message GetBagReply { repeated Item physical_items = 1; repeated Item virtual_items = 2; int32 global_scene_id = 5; }
message CleanTrashRequest { int64 host_gid = 1; optional bytes trash_ids = 2; }
message CleanTrashReply { repeated Trash trashes = 1; repeated Item rewards = 2; int64 cleaned_count = 3; }
`;
let root;
function lookup(name) {
  if (!root) {
    const source = [base, require('./restaurant-menu').schema, require('./restaurant-events').schema,
      require('./restaurant-social').schema, require('./restaurant-staff').schema].join('\n');
    const parsed = protobuf.parse(source, { keepCase: true }).root;
    parsed.loadSync(path.join(__dirname, '../proto/taskpb.proto'), { keepCase: true });
    root = parsed.resolveAll();
  }
  const task = /^(?:TaskInfo|ClaimTaskReward|ClaimDailyReward)(?:Reply|Request)$/.test(name);
  return root.lookupType(task ? `gamepb.taskpb.${name}` : name);
}

function encode(name, payload = {}) {
  const type = lookup(name);
  return type.encode(type.fromObject(payload)).finish();
}

function decode(name, body) {
  if (!(body instanceof Uint8Array) || body.length > 4 * 1024 * 1024) throw new Error('餐厅回包无效');
  const type = lookup(name);
  return type.toObject(type.decode(body), { longs: String, arrays: true, objects: true });
}

module.exports = { encode, decode };
