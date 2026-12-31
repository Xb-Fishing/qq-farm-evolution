'use strict';

// 只接受游戏报价中的数值字段。0 表示协议未设置营业起止时间。
function mysteryQuote(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const { npcId, itemId, itemType, itemCount, currencyId, price, originalPrice, discount, startTime, endTime } = input;
  if (![npcId, itemId, itemCount, currencyId].every(n => Number.isSafeInteger(n) && n > 0 && n <= 0x7FFFFFFF)
      || ![itemType, price, originalPrice, discount, startTime, endTime].every(n => Number.isSafeInteger(n) && n >= 0)) return null;
  const now = Date.now() / 1000;
  if (startTime > now || (endTime && endTime <= now)) return null;
  return { npcId, itemId, itemType, itemCount, currencyId, price, originalPrice, discount, startTime, endTime };
}

module.exports = { mysteryQuote };
