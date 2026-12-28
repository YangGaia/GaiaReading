'use strict';

const MAX_STACK_LINES = 6;
const MAX_DETAIL_LENGTH = 2000;

// 同一个 process 对象只登记一次，重复调用返回同一个 dispose。
const installed = new WeakMap();

/** 把任意 rejection 原因整理成适合写日志的短文本：保留报错信息与开头几行堆栈。 */
function describeFault(reason) {
  if (reason instanceof Error) {
    const lines = String(reason.stack || reason.message).split(/\r?\n/);
    return lines.slice(0, MAX_STACK_LINES).join('\n').slice(0, MAX_DETAIL_LENGTH);
  }
  let text;
  try {
    text = typeof reason === 'string' ? reason : JSON.stringify(reason);
  } catch {
    text = null;
  }
  return String(text || reason).slice(0, MAX_DETAIL_LENGTH);
}

/**
 * 登记主进程级别的故障：未处理的 Promise 拒绝与 utilityProcess 子进程异常退出。
 *
 * 登记 unhandledRejection 监听后，Node 不再把它升级为 uncaughtException，
 * 一次漏接的拒绝只留下一条日志，而不会中断正在进行的阅读。
 * strict 为 true（冒烟测试）时记录后原样抛出，保持测试的严格性。
 *
 * @param {{ processObj: NodeJS.Process, app: Electron.App, log: Function, error?: Function, strict?: boolean }} options
 * @returns {() => void} dispose，移除全部监听
 */
function installProcessGuards({ processObj, app, log, error = console.error, strict = false }) {
  if (!processObj || typeof processObj.on !== 'function') throw new TypeError('installProcessGuards 需要 process 对象');
  if (!app || typeof app.on !== 'function') throw new TypeError('installProcessGuards 需要 app 对象');
  if (installed.has(processObj)) return installed.get(processObj);

  const report = (event, details) => {
    try {
      if (typeof log === 'function') log(event, details);
    } catch (logError) {
      // 写日志失败不能二次触发故障，退化到错误输出。
      error('PROCESS_GUARD_LOG_FAILED', logError && logError.message);
    }
    // 日志事件沿用 logImport 的连字符命名，控制台标签沿用现有的大写下划线命名。
    error(event.toUpperCase().replace(/-/g, '_'), details.detail || '');
  };

  const onUnhandledRejection = (reason) => {
    report('unhandled-rejection', { detail: describeFault(reason) });
    if (strict) throw reason instanceof Error ? reason : new Error(describeFault(reason));
  };

  const onChildProcessGone = (_event, details) => {
    const info = details && typeof details === 'object' ? details : {};
    if (info.reason === 'clean-exit') return;
    report('child-process-gone', {
      type: String(info.type || ''),
      reason: String(info.reason || ''),
      exitCode: Number.isInteger(info.exitCode) ? info.exitCode : null,
      serviceName: String(info.serviceName || ''),
      name: String(info.name || ''),
      detail: `${info.type || 'unknown'} ${info.reason || 'gone'} exit=${info.exitCode ?? '-'} ${info.serviceName || info.name || ''}`.trim(),
    });
  };

  processObj.on('unhandledRejection', onUnhandledRejection);
  app.on('child-process-gone', onChildProcessGone);
  const dispose = () => {
    processObj.removeListener('unhandledRejection', onUnhandledRejection);
    app.removeListener('child-process-gone', onChildProcessGone);
    installed.delete(processObj);
  };
  installed.set(processObj, dispose);
  return dispose;
}

module.exports = { describeFault, installProcessGuards };
