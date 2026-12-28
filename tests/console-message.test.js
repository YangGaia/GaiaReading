'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { consoleMessageFromEvent, LEVEL_NUMBERS } = require('../src/shared/console-message');

test('Electron 35+ 的事件对象形态：字符串等级映射为数字', () => {
  assert.deepEqual(LEVEL_NUMBERS, { debug: 0, info: 1, warning: 2, error: 3 });
  assert.deepEqual(consoleMessageFromEvent({ level: 'error', message: 'boom' }), { level: 3, message: 'boom' });
  assert.deepEqual(consoleMessageFromEvent({ level: 'warning', message: 'careful' }), { level: 2, message: 'careful' });
  assert.deepEqual(consoleMessageFromEvent({ level: 'info', message: 'ok' }), { level: 1, message: 'ok' });
  assert.deepEqual(consoleMessageFromEvent({ level: 'debug', message: 'trace' }), { level: 0, message: 'trace' });
});

test('旧版位置参数形态：数字等级与消息原样保留', () => {
  assert.deepEqual(consoleMessageFromEvent({}, 3, 'legacy error'), { level: 3, message: 'legacy error' });
  assert.deepEqual(consoleMessageFromEvent({}, 1, 'legacy info'), { level: 1, message: 'legacy info' });
});

test('未知字符串等级不当作错误，缺失的参数安全回退', () => {
  assert.deepEqual(consoleMessageFromEvent({ level: 'verbose', message: 'x' }), { level: 0, message: 'x' });
  assert.deepEqual(consoleMessageFromEvent({ level: 'error' }), { level: 3, message: '' });
  assert.deepEqual(consoleMessageFromEvent(undefined, undefined, undefined), { level: 0, message: '' });
  assert.deepEqual(consoleMessageFromEvent(null, 'not-a-number', 42), { level: 0, message: '42' });
});

test('事件对象优先于位置参数', () => {
  assert.deepEqual(consoleMessageFromEvent({ level: 'error', message: 'from event' }, 1, 'legacy'), { level: 3, message: 'from event' });
});

test('主进程冒烟日志按数字等级过滤错误', () => {
  const main = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'src', 'main.js'), 'utf8');
  assert.ok(main.includes("require('./shared/console-message')"), 'main.js 应使用共享的 console-message 解析');
  assert.ok(main.includes('consoleMessageFromEvent('), 'console-message 处理器应经过统一解析');
  assert.ok(main.includes("on('console-message', (event) => {"), '只声明 event 参数，避免 Electron 35+ 回退到已弃用的位置参数');
  assert.ok(main.includes('m.level >= 3'), '冒烟测试仍按数字等级 3 过滤错误');
});

test('冒烟脚本统一使用单参数的 console-message 监听', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const dir = path.join(__dirname, '..', 'scripts');
  const scripts = fs.readdirSync(dir).filter((name) => name.endsWith('-smoke.js')).map((name) => path.join(dir, name));
  const users = scripts.filter((file) => fs.readFileSync(file, 'utf8').includes("'console-message'"));
  assert.ok(users.length >= 10, '应覆盖所有冒烟脚本');
  for (const file of users) {
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(text.includes("require('../src/shared/console-message')"), path.basename(file) + ' 应引入共享解析');
    assert.ok(text.includes("'console-message', (event) =>"), path.basename(file) + ' 应使用单参数监听');
    assert.ok(!text.includes('(_event, level, message)'), path.basename(file) + ' 不应保留位置参数形态');
  }
});
