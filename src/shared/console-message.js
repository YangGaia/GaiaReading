'use strict';

// webContents 的 console-message 事件有两种形态：
// Electron 35+ 把参数挂在 event 上，level 是字符串；更早版本用位置参数，level 是数字 0–3。
// 冒烟测试按数字等级过滤错误，这里统一成数字。
const LEVEL_NUMBERS = { debug: 0, info: 1, warning: 2, error: 3 };

function consoleMessageFromEvent(event, legacyLevel, legacyMessage) {
  const source = event && typeof event === 'object' ? event : {};
  let level;
  if (typeof source.level === 'string') level = Object.prototype.hasOwnProperty.call(LEVEL_NUMBERS, source.level) ? LEVEL_NUMBERS[source.level] : 0;
  else if (typeof source.level === 'number') level = source.level;
  else level = Number(legacyLevel);
  const message = typeof source.message === 'string' ? source.message : legacyMessage == null ? '' : String(legacyMessage);
  return { level: Number.isFinite(level) ? level : 0, message };
}

module.exports = { consoleMessageFromEvent, LEVEL_NUMBERS };
