const { types } = require('../utils/proto');
const network = require('../utils/network');
const { getItemById, getItemImageById } = require('../config/gameConfig');
const config = require('../gameConfig/SolarCalendar.json');
const SERVICE = 'gamepb.solartermspb.SolarTermsV2Service';
let busy = false;
const connections = new WeakMap();
let sequence = 0;
// A regular Worker can replace its socket without replacing the Worker.
function calendarConnection(socket) {
  if (socket?.readyState !== 1) return null;
  if (!connections.has(socket)) connections.set(socket, ++sequence);
  return connections.get(socket);
}
function reject(code, message) { throw Object.assign(new Error(message), { code: `FESTIVAL_${code}`, business: true }); }
function guard(deps, connection) {
  if ((deps.getConnection || network.getWs)() !== connection) reject('CONNECTION_CHANGED', '连接已变更，请重新查询');
  if (!(deps.isReady || (() => network.isConnected()))()) reject('NOT_READY', '账号未连接');
}
async function rpc(method, input, deps) {
  const request = types[`${method}Request`];
  const { body } = await (deps.sendMsgAsync || network.sendMsgAsync)(SERVICE, method, request.encode(request.create(input)).finish());
  return types[`${method}Reply`].decode(body);
}
function rewards(rows) {
  if (!Array.isArray(rows) || rows.length > 30 || !rows.every(row => Number.isSafeInteger(Number(row?.id))
    && Number(row.id) > 0 && /^[1-9]\d{0,18}$/.test(String(row.count))
    && BigInt(String(row.count)) <= 9223372036854775807n)) return [];
  if (new Set(rows.map(row => Number(row.id))).size !== rows.length) return [];
  return rows.map(row => ({
    id: Number(row.id), count: String(row.count), name: getItemById(Number(row.id))?.name || '未知物品', image: getItemImageById(Number(row.id)),
  }));
}
function calendarDto(raw) {
  if (!Object.hasOwn(raw, 'server_time') || !(Number(raw.server_time) > 0)) reject('NO_STATE', '节日签到状态不完整，请稍后重新查询');
  const now = Number(raw.server_time);
  const validRows = (rows, limit) => Array.isArray(rows) && rows.length <= limit
    && rows.every(x => Number.isSafeInteger(Number(x?.id)) && Number(x.id) > 0)
    && new Set(rows.map(x => Number(x.id))).size === rows.length;
  if (!Number.isSafeInteger(now) || now > 10000000000 || !validRows(raw.events ?? [], 50) || !validRows(raw.seasons ?? [], 10))
    reject('NO_STATE', '节令编号或状态时间不完整，请重新查询');
  return {
    serverTime: now, defaultEventId: Number(raw.default_event_id || 0),
    events: (raw.events || []).slice(0, 50).map(row => {
      const entry = config.events.find(item => item.id === Number(row.id));
      const options = entry?.answer?.split(';') || [];
      const open = Number(row.window_status) === 2 && Number.isSafeInteger(Number(row.open_start_time))
        && Number.isSafeInteger(Number(row.open_end_time)) && Number(row.open_start_time) > 0
        && Number(row.open_start_time) <= now && now < Number(row.open_end_time) && Number(row.open_end_time) <= 10000000000;
      const direct = rewards(row.rewards);
      const question = rewards(row.question_rewards);
      return { id: Number(row.id), name: entry?.name || '节令活动', description: entry?.description || '',
        startTime: Number(row.open_start_time), endTime: Number(row.open_end_time), open,
        directClaimed: row.direct_claimed === true, quizClaimed: row.quiz_claimed === true, quizWrongToday: row.quiz_wrong_today === true,
        question: entry?.question || '', options, wrongOptions: (row.wrong_options || []).map(Number),
        rewards: direct, questionRewards: question,
        canClaim: open && row.direct_claimed !== true && direct.length > 0,
        canAnswer: open && !!entry?.question && options.length > 1 && (!row.question_rewards?.length || question.length > 0) && row.quiz_claimed !== true && row.quiz_wrong_today !== true,
      };
    }),
    // Static configuration is useful when a game/account version has not yet
    // published a row. Missing dynamic state never grants eligibility.
    missingEvents: config.events.filter(entry => !(raw.events || []).some(row => Number(row.id) === entry.id)).map(entry => ({
      id: entry.id, name: entry.name, description: entry.description || '',
      question: entry.question || '', options: entry.answer?.split(';') || [],
      stateAvailable: false, canClaim: false, canAnswer: false,
    })),
    seasons: (raw.seasons || []).slice(0, 10).map(row => ({ id: Number(row.id),
      name: config.seasons.find(item => item.id === Number(row.id))?.name || '季度图鉴',
      litCount: Number(row.lit_count || 0), totalCount: Number(row.total_count || 0), rewards: rewards(row.rewards),
      claimed: row.reward_claimed === true, canClaim: row.reward_claimable === true && row.reward_claimed !== true && rewards(row.rewards).length > 0,
    })),
  };
}
async function getSolarCalendar(deps = {}) {
  if (deps.managed) return rewardsManager().panel(deps);
  const connection = (deps.getConnection || network.getWs)(); guard(deps, connection);
  const raw = await rpc('GetSolarTermsV2', {}, deps); guard(deps, connection);
  return calendarDto(raw);
}
async function operateSolarCalendar(action, input = {}, deps = {}) {
  if (deps.managed) return rewardsManager().action(action, input, deps);
  if (!['claim', 'answer', 'season'].includes(action)) reject('INPUT', '未知的节日操作');
  if (!Number.isSafeInteger(input.id) || input.id <= 0) reject('INPUT', '请选择当前活动');
  if (busy) reject('BUSY', '节日操作进行中，请稍后再试');
  busy = true;
  try {
    const connection = (deps.getConnection || network.getWs)(); guard(deps, connection);
    const state = deps.freshState || await getSolarCalendar(deps); guard(deps, connection);
    const target = (action === 'season' ? state.seasons : state.events).find(row => row.id === input.id);
    if (!target || !(action === 'answer' ? target.canAnswer : target.canClaim)) reject('INELIGIBLE', '当前不满足领取或答题条件，请重新查询');
    if (action !== 'season' && Math.floor((deps.now || Date.now)() / 1000) >= target.endTime) reject('ENDED', '本期活动已结束');
    const params = { id: input.id };
    if (action === 'answer') {
      const index = input.optionIndex;
      if (input.expectedQuestion !== target.question || !Number.isInteger(index) || index < 0 || index >= target.options.length || target.wrongOptions.includes(index)) reject('ANSWER_CHANGED', '题目或选项已变化，请重新选择');
      params.option_index = index;
    }
    const method = { claim: 'ClaimSolarTermsV2', answer: 'AnswerSolarTerms', season: 'ClaimSolarSeason' }[action];
    guard(deps, connection);
    deps.beforeSend?.(action, target);
    let reply;
    try { reply = await rpc(method, params, deps); }
    catch (err) {
      const failure = require('./operation-error-meta').classifyWriteFailure(err);
      if (failure.unsent) return { ok: false, outcome: 'unsent', message: '请求未发出，奖励仍保留' };
      if (failure.rejected) return { ok: false, outcome: 'rejected', message: '服务器拒绝本次操作，请重新查询资格' };
      return { ok: false, outcome: 'unknown', message: '未收到完整回执，本次操作不会重发' };
    }
    guard(deps, connection);
    const updated = action === 'season' ? reply.updated_season : reply.updated_event;
    const granted = rewards(reply.rewards);
    const confirmed = action === 'claim' ? updated?.direct_claimed === true && granted.length > 0
      : action === 'season' ? updated?.reward_claimed === true && granted.length > 0
        : reply.correct === true ? updated?.quiz_claimed === true && granted.length > 0
          : updated?.quiz_wrong_today === true;
    if (!updated || Number(updated.id) !== input.id || !confirmed) return { ok: false, outcome: 'unknown', message: '回包未确认结果，请重新查询核对，不会自动重试' };
    if (deps.beforeSend && (action !== 'answer' || reply.correct === true)) {
      const expected = action === 'answer' ? target.questionRewards : target.rewards;
      const signature = list => list.map(x => x.id + '/' + x.count).sort().join(',');
      // Earlier quiz windows can expose a question without preview rewards.
      // Only a manual answer can reach that case. Still require a real grant.
      if (expected.length && signature(expected) !== signature(granted))
        return { ok: false, outcome: 'unknown', message: '回执物品与原奖励不一致，本次操作不会重发' };
    }
    if (granted.length > 0 && (action !== 'answer' || reply.correct === true))
      require('./automation-observability').logActivityAction(`solar_${action}`, granted.length);
    return { ok: true, correct: action === 'answer' ? reply.correct === true : undefined, rewards: granted, message: action === 'answer' ? (reply.correct ? '回答正确，奖励已领取' : '本次回答不正确，请按活动规则稍后再试') : '奖励已领取' };
  } finally { busy = false; }
}
let manager;
function rewardsManager() {
  if (!manager) manager = require('./festival-rewards').createFestivalRewards({ getSolarCalendar, operateSolarCalendar });
  return manager;
}
module.exports = {
  getSolarCalendar, operateSolarCalendar, calendarDto, calendarConnection,
  nextAt: () => rewardsManager().nextAt(network.getWs()),
  patrol: current => rewardsManager().patrol(current, network.getWs()),
};
