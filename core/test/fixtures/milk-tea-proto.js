// Only historical tests load the retired messages. Do not mutate the live registry.
const fs = require('node:fs');
const path = require('node:path');
const protobuf = require('protobufjs');
const live = require('../../src/utils/proto');
const types = Object.create(live.types);
let root;

async function loadProto() {
  await live.loadProto();
  if (root) return;
  // Preserve explicit scalar defaults (slot zero, false, etc.) just like live.
  const base = live.getRoot();
  const isolated = new base.constructor();
  isolated.addJSON(base.toJSON().nested);
  const retired = fs.readFileSync(path.join(__dirname, 'milk-tea.proto'), 'utf8');
  protobuf.parse(retired, isolated, { keepCase: true });
  isolated.resolveAll();
  for (const name of ['MilkTeaGetGroupReply', 'MilkTeaOperateRequest', 'MilkTeaOperateReply']) {
    types[name] = isolated.lookupType('gamepb.milkteapb.' + name);
  }
  root = isolated;
}

module.exports = { loadProto, types, getRoot: () => root };
