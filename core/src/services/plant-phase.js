'use strict';

// A phase suffix starts with the current server phase. Resolving it requires
// plant configuration, never a land read or an action on the farm.
const { PlantPhase, PHASE_NAMES } = require('../config/config');
const { getPlantGrowPhases } = require('../config/gameConfig');
const { toNum, toTimeSec, getServerTimeSec } = require('../utils/utils');
const MATURE_PHASE_RECORD_ID = 19;

/**
 * 获取作物当前所处阶段。
 * 官方响应 phases 是“当前阶段 + 后续阶段”的剩余时间表，第一条就是当前阶段。
 * @param {Array} phases - 阶段列表
 * @param {boolean} debug - 是否输出调试信息
 * @param {string} label - 调试标签
 */
function getCurrentPhase(phases, debug, label, plantId = 0) {
  if (!phases || phases.length === 0) return null;
  const serverTime = getServerTimeSec();

  if (debug) {
    console.warn(`    ${label} 服务器时间=${serverTime} (${new Date(serverTime * 1000).toLocaleTimeString()})`);
    for (let i = 0; i < phases.length; i++) {
      const p = phases[i];
      const beginTime = toTimeSec(p.begin_time);
      const phaseName = getPlantGrowPhases(plantId)[toNum(p.phase) - 1]?.name
        || PHASE_NAMES[toNum(p.phase)]
        || `阶段${  p.phase}`;
      const diff = beginTime > 0 ? beginTime - serverTime : 0;
      const diffLabel = diff > 0 ? `(未来 ${diff}s)` : diff < 0 ? `(已过 ${-diff}s)` : '';
      console.warn(`    ${label}   [${i}] ${phaseName}(${p.phase}) begin=${beginTime} ${diffLabel} dry=${toTimeSec(p.dry_time)} weed=${toTimeSec(p.weeds_time)} insect=${toTimeSec(p.insect_time)}`);
    }
  }

  const converted = convertServerPhaseToClient(phases, phases[0], plantId);
  if (debug) {
    console.warn(`    ${label}   → 当前阶段: ${converted.phaseName || PHASE_NAMES[converted.phase] || converted.phase}`);
  }
  return converted;
}

/**
 * phases 是从当前阶段开始的配置后缀，因此当前配置下标等于：
 * grow_phases 总数 - 服务端剩余 phases 数。响应 phase 只表示生长中/成熟/枯死
 * 等粗状态，phase_id 是详细阶段类型，二者都不能直接作为配置数组下标。
 */
function convertServerPhaseToClient(phases, serverPhaseInfo, plantId) {
  if (!serverPhaseInfo) return null;
  const serverPhase = toNum(serverPhaseInfo.phase);
  const phaseRecordId = toNum(serverPhaseInfo.phase_id);
  const growPhases = getPlantGrowPhases(plantId);
  const remainingCount = Array.isArray(phases) ? phases.length : 0;
  const phaseIndex = growPhases.length > 0 && remainingCount > 0
    ? Math.max(0, growPhases.length - remainingCount)
    : -1;
  const configuredPhase = phaseIndex >= 0 ? growPhases[phaseIndex] : null;
  const isFinalConfiguredPhase = growPhases.length > 0 && phaseIndex === growPhases.length - 1;
  // 大多数作物成熟时 phase=6，但部分作物（例如最后阶段名为“盛开”的牵牛花）
  // 仍可能返回粗状态 2，或把详细阶段 ID 19 放进 phase。成熟阶段同时可由
  // phase_id=19 和 grow_phases 的最后一个剩余阶段确定，不能只依赖粗状态。
  const isMature = serverPhase !== PlantPhase.DEAD && (
    serverPhase === PlantPhase.MATURE ||
    serverPhase === MATURE_PHASE_RECORD_ID ||
    phaseRecordId === MATURE_PHASE_RECORD_ID ||
    (isFinalConfiguredPhase && (
      serverPhase === PlantPhase.GERMINATION ||
      serverPhase > PlantPhase.DEAD
    ))
  );
  const clientPhase = isMature ? PlantPhase.MATURE : serverPhase;
  const imagePhase = serverPhase === PlantPhase.DEAD ? PlantPhase.DEAD : phaseIndex + 1;
  const isKnownClientPhase = clientPhase >= PlantPhase.SEED && clientPhase <= PlantPhase.MATURE;
  if (!configuredPhase && serverPhase !== PlantPhase.DEAD && !isKnownClientPhase) return {
    ...serverPhaseInfo,
    phase_index: phaseIndex,
    image_phase: 0,
    server_phase: serverPhase,
    phase_record_id: phaseRecordId,
    phase: PlantPhase.UNKNOWN,
    phaseName: '未知阶段'
  };
  return {
    ...serverPhaseInfo,
    phase_index: phaseIndex,
    image_phase: configuredPhase ? imagePhase : clientPhase,
    server_phase: serverPhase,
    phase_record_id: phaseRecordId,
    phase: clientPhase,
    phaseName: serverPhase === PlantPhase.DEAD
      ? PHASE_NAMES[PlantPhase.DEAD]
      : configuredPhase && configuredPhase.name || PHASE_NAMES[clientPhase]
  };
}

module.exports = { getCurrentPhase, convertServerPhaseToClient };
