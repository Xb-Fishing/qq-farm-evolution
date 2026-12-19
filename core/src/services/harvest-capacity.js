'use strict';

const HARVEST_CAPACITY_RETRY_MS = 120_000;

function isHarvestCapacityRejection(error) {
  return error?.isServerBusinessError === true && error.serverErrorCode === 1003001
    && error.isGovernedRejection !== true && error.unknown !== true
    && /^(?:[\w.]+\.Harvest 错误: code=1003001 )?仓库已满[，,]请及时清理[。！!]?$/u.test(String(error.message || '').trim());
}

module.exports = { HARVEST_CAPACITY_RETRY_MS, isHarvestCapacityRejection };
