'use strict';

// The current growth track has one level milestone every two levels from
// 66 to 90. A facility objective measures that building, not the player.
const goals = new Map();
for (const [moduleType, name, ids] of [
    [6, '窝', [300018, 300035, 300052, 300071, 300090, 300102, 300116, 300131, 300144]],
    [7, '棚', [300055, 300062, 300069, 300081, 300096, 300109, 300126, 300139, 300152]],
    [8, '牧草机', [300023, 300039, 300057, 300076, 300093, 300106, 300121, 300136, 300149]],
]) {
    ids.forEach((id, i) => goals.set(String(id), { moduleType, name, target: i + 2 }));
}
const milestones = [300129, 300132, 300134, 300137, 300140, 300142, 300145, 300147, 300150, 300153, 300155, 300157, 300159];
const levelCap = 66 + (milestones.length - 1) * 2;
milestones.forEach((id, i) => goals.set(String(id), { target: 66 + i * 2 }));

function objective(row, id, total) {
    const goal = goals.get(id);
    if (!goal || row.task_type !== 4 || total !== String(goal.target)) return;
    if (row.group != null && !['0', '2001'].includes(String(row.group))) return;
    const { moduleType, name, target } = goal;
    if (moduleType) {
        if (row.desc && row.desc !== name + '升级至' + target + '级' && row.desc !== name + '升至' + target + '级') return;
        return { upgradeFacilityModuleType: moduleType, upgradeFacilityLevel: target };
    }
    if (row.desc === '等级提升至' + target + '级') return { ranchLevelTarget: target };
}

function confirmedLevel(tasks, unlocks) {
    const active = tasks?.filter(row => row.ranchLevelTarget && row.unlocked && !row.claimed);
    if (active?.length !== 1) return null;
    const [row] = active;
    const level = Number(row.progress);
    // Progress can be capped by the objective. Never use the goal itself.
    if (!Number.isSafeInteger(level) || level < 66 || level > row.ranchLevelTarget) return null;
    if (unlocks?.next && level >= unlocks.next.level) return null;
    return level;
}

module.exports = { objective, confirmedLevel, levelCap };
