'use strict';

const { createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { decimalOf } = require('./item-amounts');

const SERVICE = 'gamepb.restaurantpb.RestaurantStaffService';
const ROLES = ['厨师', '服务员', '安保'];
const TARGETS = ['hireCook', 'hireServer', 'hireGuard'];
const HOURS = [6, 12, 24];
const COIN = '1034';

// Staff profiles and shop profiles have different field numbers. Only the
// presence of a candidate's shop and employer is needed for eligibility.
const schema = `
message StaffPerson { int64 gid = 1; string name = 2; int32 source = 5; }
message StaffMember {
  int64 staff_id = 1; StaffPerson profile = 2; int32 job = 3; int64 end_at = 5;
  int64 cfg_id = 7; int64 employment_id = 9;
}
message StaffLimit { int32 job = 1; int64 count = 2; int64 max = 3; }
message StaffRoster { repeated StaffMember staffs = 1; int64 max_staffs = 2; repeated StaffLimit quotas = 3; }
message StaffOverview { StaffRoster employer_state = 1; }
message StaffPrice { int64 tier_id = 1; optional int64 wage = 2; int64 hire_sec = 3; }
message StaffCandidate {
  StaffPerson target = 1; optional bytes shop = 2; int32 state = 4; int64 end_at = 5; optional bytes employer_shop = 6;
  repeated StaffPrice hire_costs = 7; int32 working_job = 8; int64 cfg_id = 9;
}
message StaffCandidates { repeated StaffCandidate candidates = 1; }
message StaffTarget {
  int32 source = 1; int64 target_id = 2; int64 tier_id = 3; int32 job = 4;
  optional string ark_token = 5; int64 cfg_id = 6;
}
message StaffHireRequest { repeated StaffTarget targets = 1; }
message StaffHireResult { int32 source = 1; int64 gid = 2; int64 code = 3; StaffMember staff = 4; }
message StaffHireReply { repeated StaffHireResult results = 1; Item total_cost = 2; }
`;

const digest = fields => createHash('sha256').update(JSON.stringify(fields)).digest('hex');
const natural = n => Number.isSafeInteger(n) && n >= 0;
const zero = x => x === undefined || decimalOf(x) === '0';
const positive = x => /^[1-9]/.test(decimalOf(x));
function amount(raw) {
  const n = Number(decimalOf(raw) || Number.NaN);
  return natural(n) ? n : Number.NaN;
}

function millis(raw) {
  const t = amount(raw);
  return t < 100000000000 ? t * 1000 : t;
}

function wageLimit({ policy, coins, automatic, deferBalance }) {
  const { dailyCoins, remainingCoins, reserveCoins, hireMaxCoins } = policy;
  if (![dailyCoins, remainingCoins, reserveCoins].every(natural) || (!deferBalance && !natural(coins))) return -1;
  // While re-reading the roster, shortlist within the policy only. The actual
  // wallet is mandatory at dispatch, immediately after the second salary check.
  const budget = Math.max(0, Math.min(dailyCoins, remainingCoins, deferBalance ? dailyCoins : coins - reserveCoins));
  if (!automatic) return budget;
  return natural(hireMaxCoins) ? Math.min(budget, hireMaxCoins) : -1;
}

// The server frees a seat. Reaching a previous end time locally cannot
// remove an employee from the authoritative list or create another slot.
function rosterOf(state, ctx, rows) {
  const capacity = amount(state?.max_staffs);
  const staff = state?.staffs;
  if (!(capacity > 0) || !Array.isArray(staff) || staff.length > capacity || !Array.isArray(state.quotas)) return;
  const occupied = new Set();
  const assignments = new Map();
  const counts = [0, 0, 0];
  for (const member of staff) {
    const { job, cfg_id, profile } = member;
    if (!ROLES[job - 1]) return;
    const system = positive(cfg_id) && zero(profile?.gid);
    const player = positive(profile?.gid) && zero(cfg_id);
    if (!system && !player) return;
    if (profile?.source !== undefined && (system ? profile.source !== 1 : ![2, 3].includes(profile.source))) return;
    const identity = system ? `1:${cfg_id}` : `2:${profile.gid}`;
    if (occupied.has(identity)) return;
    occupied.add(identity);
    counts[job - 1]++;
    const end = millis(member.end_at);
    assignments.set(identity, { job, end });
    const detail = end > ctx.now() ? `剩余 ${Math.ceil((end - ctx.now()) / 60000)} 分钟`
      : end > 0 ? '等待餐厅更新名额' : '餐厅未列出到期时间';
    rows.push({ label: `${ROLES[job - 1]} · ${nameOf(profile, system)}`, detail, status: '在岗' });
  }
  const roles = [];
  const verifiedJobs = new Set();
  for (const [index, count] of counts.entries()) {
    const job = index + 1;
    const quota = state.quotas.filter(q => q.job === job);
    if (quota.length !== 1 || amount(quota[0].count ?? 0) !== count) continue;
    const max = amount(quota[0].max ?? 0);
    // For cooks and servers a zero job limit leaves the total capacity in force.
    if (!natural(max) || (max ? count > max : job === 3 && count > 0)) continue;
    verifiedJobs.add(job);
    if (max ? count === max : job === 3) continue;
    const target = ctx.policy[TARGETS[index]];
    if (ctx.automatic && (!natural(target) || target > 20 || count >= target)) continue;
    roles.push({ job, count, max });
  }
  return { capacity, occupied, assignments, roles, verifiedJobs, used: staff.length };
}

function nameOf(person, system) {
  const name = person?.name?.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim().slice(0, 36);
  return name || (system ? '系统员工' : '好友员工');
}

function candidateId(c) {
  if (c?.target?.source === 1 && positive(c.cfg_id)) return `1:${c.cfg_id}`;
  if (positive(c?.target?.gid)) return `2:${c.target.gid}`;
}

function allowed(ctx, candidate) {
  const { target, working_job: fixed = 0 } = candidate;
  if (candidate.state !== 1 || candidate.employer_shop !== undefined || !Array.isArray(candidate.hire_costs)
    || !(millis(candidate.end_at ?? 0) <= ctx.now())) return false;
  if (target.source === 1)
    return !!ROLES[fixed - 1] && positive(candidate.cfg_id) && zero(target.gid) && candidate.shop === undefined;
  return target.source === 2 && zero(candidate.cfg_id) && positive(target.gid)
    && positive(ctx.gid) && decimalOf(target.gid) !== decimalOf(ctx.gid)
    && (!ctx.automatic || ctx.policy.hireFriends === true)
    && ctx.canHireFriend?.(decimalOf(target.gid)) === true;
}

function offers(ctx, roster, candidates, rows) {
  const actions = [];
  const ceiling = wageLimit(ctx);
  const seen = new Map();
  for (const c of candidates) {
    const id = candidateId(c);
    if (id) seen.set(id, seen.has(id) ? null : c);
  }
  for (const [id, candidate] of seen) {
    if (!candidate || roster.occupied.has(id) || !allowed(ctx, candidate)) continue;
    const source = candidate.target.source;
    const staffTarget = id.slice(2);
    const name = nameOf(candidate.target, source === 1);
    const fixed = candidate.working_job ?? 0;
    const prices = candidate.hire_costs;
    for (const [i, hours] of HOURS.entries()) {
      if (ctx.automatic && ctx.policy.hireHours !== hours) continue;
      const tier = i + 1;
      const matches = prices.filter(q => amount(q.tier_id) === tier);
      if (matches.length !== 1 || !Object.hasOwn(matches[0], 'wage')) continue;
      const cost = amount(matches[0].wage);
      const seconds = amount(matches[0].hire_sec);
      if (!natural(cost) || seconds !== hours * 3600) continue;
      for (const { job, max, count } of roster.roles) {
        if (fixed && fixed !== job) continue;
        const role = ROLES[job - 1];
        const detail = `雇佣${source === 1 ? '系统员工' : '好友'}「${name}」担任${role}，${hours} 小时，薪资 ${cost} 美食金币。`;
        const row = { label: `${name} · ${role}`, detail, status: '额度不足' };
        if (cost <= ceiling) {
          const key = `hire:${digest([ctx.gid, id, job, tier, cost])}`;
          actions.push({ kind: 'hire', label: '雇佣', key, cost, detail, source, staffTarget, job, tier, seconds,
            fixed, max, count, capacity: roster.capacity, used: roster.used });
          row.actionKey = key;
          row.status = '可雇佣';
        }
        rows.push(row);
      }
    }
  }
  return actions.sort((a, b) => a.cost - b.cost || a.source - b.source);
}

async function read(ctx) {
  delete ctx.staffOccupants;
  delete ctx.staffRoster;
  const rows = [];
  if (ctx.shopUnconfirmed || (ctx.automatic && (ctx.policy.enabled !== true || ctx.policy.hire !== true)))
    return { rows, actions: [] };
  const reply = await ctx.rpc(SERVICE, 'GetEmployOverview', 'Empty', 'StaffOverview', {});
  const roster = rosterOf(reply?.employer_state, ctx, rows);
  if (!roster) return { rows, actions: [], note: '未读到完整的员工与岗位名额，请刷新核对。' };
  ctx.staffOccupants = roster.occupied;
  ctx.staffRoster = roster;
  const { capacity, used, roles } = roster;
  const summary = `在岗 ${used}/${capacity} 人。`;
  if (used === capacity || !roles.length) return { rows, actions: [], note: `${summary}当前无可用岗位。` };
  const list = await ctx.rpc(SERVICE, 'GetStaffCandidates', 'Empty', 'StaffCandidates', {});
  ctx.refreshStaffScope?.();
  const actions = offers(ctx, roster, list?.candidates || [], rows);
  const note = actions.length ? '仅显示可核实的系统员工与范围内好友。' : '暂无可雇佣的员工，请核对候选资格和美食金币额度。';
  return { rows, actions, note: summary + note };
}

function matchesStaff(action, result) {
  const { staffTarget, source, job } = action;
  const employee = result.staff;
  const person = employee?.profile;
  if (employee?.job !== job || (person?.source !== undefined && person.source !== source)) return false;
  if (source === 1) {
    return positive(employee.staff_id) && decimalOf(employee.cfg_id) === staffTarget
      && zero(result.gid) && zero(person?.gid);
  }
  const gids = [result.gid, person?.gid].filter(n => !zero(n));
  return (positive(employee.staff_id) || positive(employee.employment_id)) && zero(employee.cfg_id)
    && gids.length > 0 && gids.every(gid => decimalOf(gid) === staffTarget);
}

function receipt(ctx, action, reply, submittedAt) {
  const paid = reply?.total_cost;
  // A proto3 Item omits a zero count. Only an explicit zero wage can match it.
  const chargedCoins = decimalOf(paid?.id) === COIN ? amount(paid.count ?? 0) : Number.NaN;
  const priced = paid === undefined ? action.cost === 0 : chargedCoins === action.cost;
  const one = reply?.results?.length === 1 ? reply.results[0] : undefined;
  if (one && one.source === action.source) {
    // Only a single, identified refusal without charge or staff releases its reservation.
    if (amount(one.code) > 0 && !one.staff && !paid && one.source === 2 && decimalOf(one.gid) === action.staffTarget)
      return { confirmed: false, rejected: true, message: '该好友本次未受雇，未扣费。' };
    // A proto3 success code can be omitted. The actual hire, employee identity,
    // expiration and quoted salary must still all be present and consistent.
    if (zero(one.code) && priced && matchesStaff(action, one)) {
      const hiredUntil = millis(one.staff.end_at);
      const now = ctx.now();
      // Allow the network round trip and rounding of server timestamps to seconds.
      const started = hiredUntil - action.seconds * 1000;
      if (hiredUntil > now && started >= submittedAt - 1000 && started <= now + 1000) {
        const role = ROLES[action.job - 1];
        const source = action.source === 1 ? '系统员工' : '好友';
        return { confirmed: true, hiredUntil,
          message: `已雇佣${source}担任${role}，${action.seconds / 3600} 小时，扣费 ${action.cost} 美食金币。` };
      }
    }
  }
  return { confirmed: false, chargedCoins: natural(chargedCoins) ? chargedCoins : 0, costUnclear: true,
    message: '雇佣结果或扣费未确认，请先核对在岗员工和美食金币。' };
}

async function perform(ctx, action) {
  const fresh = await read(ctx);
  ctx.assertCurrent();
  if (!fresh.actions.some(q => isDeepStrictEqual(q, action))
    || (action.source === 2 && ctx.canHireFriend?.(action.staffTarget) !== true)) {
    throw Object.assign(new Error('员工、岗位或工资已变化，请重新确认。'), {
      code: 'RESTAURANT_QUOTE_CHANGED', isLocalRequestRejection: true, outcome: 'not_sent',
    });
  }
  const { source, staffTarget, tier, job } = action;
  const target = { source, tier_id: tier, job, [source === 1 ? 'cfg_id' : 'target_id']: staffTarget };
  const submittedAt = ctx.now();
  const reply = await ctx.send(SERVICE, 'HireStaff', 'StaffHireRequest', 'StaffHireReply', { targets: [target] });
  return receipt(ctx, action, reply, submittedAt);
}

module.exports = { schema, read, perform };
