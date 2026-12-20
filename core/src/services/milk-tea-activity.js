// 仅保留 version 1 旧会话和未决材料。无活动读取、调度或写操作。
const fs = require('node:fs');
const { getDataFile } = require('../config/runtime-paths');
const { reservedMaterial, createMaterialSale, normalizeActionStateJournal, validClaims, validateCheckpoint } = require('./milk-tea-materials');

const emptyState = () => ({ nextCheckAt: 0, claims: {}, actionState: null, loaded: false });
let automaticState = emptyState();
let endedEvidence = null;
let owner = null;
let reservations = null;

function currentAccount() {
  return String(process.env.FARM_ACCOUNT_ID || 'default');
}

function readCrafts() {
  const account = currentAccount();
  // 每个 Worker 只属于一个账号，禁止把已加载的预留借给另一个账号。
  if (owner !== null && owner !== account) throw new Error('Milk material owner changed');
  if (reservations) return reservations;
  owner = account;
  const safeId = account.replace(/[^\w.-]/g, '_').slice(0, 80);
  const file = getDataFile(`milk-tea-auto-${safeId}.json`);
  const reserved = { ...automaticState.actionState?.crafts };
  try {
    if (fs.statSync(file).size > 262144) throw new Error('milk_journal_too_large');
    const ledger = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (ledger?.version !== 1 || !validClaims(ledger.claims)) throw new Error('invalid_reward_journal');
    const journal = normalizeActionStateJournal(ledger.actionState);
    for (const [uid, row] of Object.entries(journal.crafts || {})) {
      if (reserved[uid] && reserved[uid].itemId !== row.itemId) throw new Error('Conflicting milk material reservation');
      reserved[uid] = row;
    }
    if (!automaticState.loaded) {
      automaticState.claims = { ...ledger.claims, ...automaticState.claims };
      automaticState.actionState ??= ledger.actionState ?? null;
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  automaticState.loaded = true;
  reservations = reserved;
  return reserved;
}

let actionLeaseOwner = null;

function acquireLease() {
  if (actionLeaseOwner) return null;
  actionLeaseOwner = Symbol('milk-tea-action');
  return actionLeaseOwner;
}

function releaseLease(token) {
  if (token && actionLeaseOwner === token) actionLeaseOwner = null;
}

const withMilkTeaMaterialSale = createMaterialSale({ acquireLease, releaseLease, readCrafts });

if (process.env.FARM_SESSION_BUSINESS === '1') {
  const { registerBusinessState } = require('./business-state');
  registerBusinessState('services/milk-tea-activity.js', {
    version: 1,
    capture: () => ({ endedEvidence, automaticState }),
    validate: validateCheckpoint,
    restore(value) {
      endedEvidence = value.endedEvidence;
      automaticState = value.automaticState || emptyState();
      owner = currentAccount();
      reservations = null;
    },
    idle: () => actionLeaseOwner === null,
  });
}

// Pre-filter without consuming any claims. The actual sale still holds the
// lease and checks its precise set of stacks again immediately before sending.
function unreservedMilkTeaMaterials(items) {
  const reserved = readCrafts();
  return items.filter(row => !reservedMaterial(row, reserved));
}

module.exports = { withMilkTeaMaterialSale, unreservedMilkTeaMaterials };
