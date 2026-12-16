'use strict';

// 兼容旧调用方。退役动作不再导入活动读取、编码或发送模块。
async function runManualSeasonWishAction() {
  throw Object.assign(new Error('秋祈良愿/快乐不独享已随 S4 轮换下架退役，停止操作'), {
    code: 'SEASON_WISH_RETIRED', business: true,
  });
}

module.exports = { runManualSeasonWishAction };
