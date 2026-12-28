'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { describeFault, installProcessGuards } = require('../src/shared/process-guards');

function harness(options = {}) {
  const proc = new EventEmitter();
  const app = new EventEmitter();
  const entries = [];
  const errors = [];
  const dispose = installProcessGuards({
    processObj: proc,
    app,
    log: (event, details) => entries.push({ event, ...details }),
    error: (...args) => errors.push(args.join(' ')),
    ...options,
  });
  return { proc, app, entries, errors, dispose };
}

function stackedError(lineCount, message = 'boom') {
  const error = new Error(message);
  error.stack = [message, ...Array.from({ length: lineCount }, (_, index) => `  at frame${index} (file.js:${index}:1)`)].join('\n');
  return error;
}

test('describeFault 保留报错信息和开头 6 行堆栈', () => {
  const text = describeFault(stackedError(20));
  assert.equal(text.split('\n').length, 6);
  assert.ok(text.startsWith('boom\n  at frame0'), text);
  assert.ok(!text.includes('frame5'), '报错信息占一行，堆栈只保留前 5 帧');
});

test('describeFault 对超长内容按 2000 字截断', () => {
  const text = describeFault(stackedError(6, 'x'.repeat(5000)));
  assert.equal(text.length, 2000);
});

test('describeFault 对非 Error 原因返回可读短文本', () => {
  assert.equal(describeFault('plain text'), 'plain text');
  assert.equal(describeFault(undefined), 'undefined');
  assert.equal(describeFault(12345), '12345');
  assert.equal(describeFault(Symbol('tag')), 'Symbol(tag)');
  const circular = { name: 'loop' };
  circular.self = circular;
  assert.equal(describeFault(circular), '[object Object]');
  assert.equal(describeFault('y'.repeat(5000)).length, 2000);
});

test('未处理的 Promise 拒绝只记录日志，不再向上抛出', () => {
  const { proc, entries, errors } = harness();
  assert.doesNotThrow(() => proc.emit('unhandledRejection', new Error('orphan')));
  assert.equal(entries.length, 1);
  assert.equal(entries[0].event, 'unhandled-rejection');
  assert.ok(entries[0].detail.includes('orphan'));
  assert.deepEqual(errors, ['UNHANDLED_REJECTION ' + entries[0].detail]);
});

test('strict 模式记录后原样抛出 Error 原因', () => {
  const { proc, entries } = harness({ strict: true });
  const reason = new Error('smoke must fail loudly');
  assert.throws(() => proc.emit('unhandledRejection', reason), (thrown) => thrown === reason);
  assert.equal(entries.length, 1, '抛出前应已写入日志');
});

test('strict 模式对非 Error 原因包装成 Error 抛出', () => {
  const { proc } = harness({ strict: true });
  assert.throws(() => proc.emit('unhandledRejection', 'rejected string'), /rejected string/);
});

test('子进程异常退出写入类型、原因与退出码，正常退出不记录', () => {
  const { app, entries } = harness();
  app.emit('child-process-gone', {}, { type: 'Utility', reason: 'oom', exitCode: 1, serviceName: 'Gaia Reading MOBI/AZW3 阅读' });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].event, 'child-process-gone');
  assert.equal(entries[0].type, 'Utility');
  assert.equal(entries[0].reason, 'oom');
  assert.equal(entries[0].exitCode, 1);
  assert.equal(entries[0].serviceName, 'Gaia Reading MOBI/AZW3 阅读');
  assert.ok(entries[0].detail.includes('Utility oom exit=1'));
  app.emit('child-process-gone', {}, { type: 'Utility', reason: 'clean-exit', exitCode: 0 });
  assert.equal(entries.length, 1, 'clean-exit 不应记录');
});

test('子进程退出信息缺失或畸形时安全记录', () => {
  const { app, entries } = harness();
  assert.doesNotThrow(() => app.emit('child-process-gone', {}, undefined));
  assert.equal(entries[0].type, '');
  assert.equal(entries[0].exitCode, null);
  assert.equal(entries[0].detail, 'unknown gone exit=-');
});

test('写日志失败不影响故障登记，也不会再次抛出', () => {
  const { proc, errors } = harness({ log: () => { throw new Error('disk full'); } });
  assert.doesNotThrow(() => proc.emit('unhandledRejection', new Error('primary')));
  assert.ok(errors.some((line) => line.startsWith('PROCESS_GUARD_LOG_FAILED')), errors.join('\n'));
  assert.ok(errors.some((line) => line.startsWith('UNHANDLED_REJECTION')), errors.join('\n'));
});

test('重复登记复用同一份监听，dispose 后停止记录', () => {
  const { proc, app, entries, dispose } = harness();
  const procAgain = installProcessGuards({ processObj: proc, app, log: () => { throw new Error('不应再次登记'); } });
  assert.equal(procAgain, dispose);
  assert.equal(proc.listenerCount('unhandledRejection'), 1);
  assert.equal(app.listenerCount('child-process-gone'), 1);
  proc.emit('unhandledRejection', new Error('still logged'));
  assert.equal(entries.length, 1);
  dispose();
  assert.equal(proc.listenerCount('unhandledRejection'), 0);
  assert.equal(app.listenerCount('child-process-gone'), 0);
  proc.emit('unhandledRejection', new Error('after dispose'));
  assert.equal(entries.length, 1);
});

test('缺少 process 或 app 对象时拒绝登记', () => {
  assert.throws(() => installProcessGuards({ app: new EventEmitter(), log() {} }), /process/);
  assert.throws(() => installProcessGuards({ processObj: new EventEmitter(), log() {} }), /app/);
});

test('主进程在 ready 之前接入 process guards，冒烟模式保持严格', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
  assert.ok(main.includes("require('./shared/process-guards')"), 'main.js 应引入 shared/process-guards');
  const call = main.indexOf('installProcessGuards({');
  assert.ok(call >= 0, 'main.js 应登记 process guards');
  assert.ok(main.includes('strict: IS_SMOKE'), '冒烟测试应保持严格模式');
  assert.ok(call < main.indexOf('app.whenReady()'), '应在 app ready 之前登记，覆盖启动阶段的拒绝');
  assert.ok(call > main.indexOf('const IS_SMOKE ='), 'IS_SMOKE 是 const，登记必须写在它之后，否则启动即触发暂时性死区错误');
});
