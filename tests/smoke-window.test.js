'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('冒烟模式把窗口置顶，避免被其他窗口遮挡后暂停渲染', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
  const block = main.search(/if \(IS_SMOKE\) \{\s*\/\/ 冒烟断言依赖 rAF/);
  assert.ok(block > 0, '应存在冒烟模式的置顶分支');
  assert.ok(block > main.indexOf("mainWindow.once('ready-to-show', () => mainWindow.show())"), '置顶逻辑应位于窗口创建之后');
  const slice = main.slice(block, block + 600);
  assert.ok(slice.includes("mainWindow.setAlwaysOnTop(true, 'screen-saver')"), '冒烟窗口应始终置顶');
  assert.ok(slice.includes('mainWindow.moveTop()'), '冒烟窗口应移到最前');
  const showCount = (main.match(/ready-to-show/g) || []).length;
  assert.ok(showCount >= 2, 'show 与置顶各自监听 ready-to-show');
  // 正式模式不能置顶：setAlwaysOnTop 只允许出现在 IS_SMOKE 分支里。
  const alwaysOnTopCalls = main.split('setAlwaysOnTop(').length - 1;
  assert.equal(alwaysOnTopCalls, 1, 'setAlwaysOnTop 只在冒烟分支调用一次');
});
