'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const main = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');

test('冒烟模式禁用遮挡检测，而不是把窗口置顶', () => {
  assert.ok(!main.includes('setAlwaysOnTop('), '测试窗口不得置顶，会遮挡正在使用电脑的人');
  assert.ok(!main.includes('moveTop('), '测试窗口不得抢到最前');
  const smokeBlock = main.slice(main.indexOf('if (IS_SMOKE) {'), main.indexOf('if (IS_SMOKE) {') + 900);
  assert.ok(main.includes("app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion')"), '应在 app ready 之前关闭遮挡检测');
  assert.ok(main.indexOf('CalculateNativeWinOcclusion') < main.indexOf('app.whenReady()'), '开关必须在 ready 之前');
});

test('冒烟窗口静音且不节流计时器，正式模式不受影响', () => {
  const windowBlock = main.slice(main.indexOf('function createWindow()'), main.indexOf('function createWindow()') + 2600);
  const smokeStart = windowBlock.indexOf('if (IS_SMOKE) {');
  const smokeEnd = windowBlock.indexOf('}', smokeStart);
  const guard = windowBlock.slice(smokeStart, smokeEnd + 1);
  assert.ok(guard.includes('mainWindow.webContents.setAudioMuted(true)'), '冒烟窗口必须静音');
  assert.ok(guard.includes('mainWindow.webContents.setBackgroundThrottling(false)'), '冒烟窗口不应因后台而节流');
  assert.equal((windowBlock.match(/setAudioMuted\(true\)/g) || []).length, 1, '静音只在冒烟分支出现一次');
});

test('所有冒烟脚本都关闭遮挡检测并静音，且不置顶', () => {
  const dir = path.join(__dirname, '..', 'scripts');
  const scripts = fs.readdirSync(dir).filter((name) => name.endsWith('-smoke.js')).map((name) => path.join(dir, name));
  // 只约束自己作为 Electron 主进程运行的脚本；portable-release-smoke.js 是启动发行 exe 的外部 Node 脚本。
  const appScripts = scripts.filter((file) => {
    const text = fs.readFileSync(file, 'utf8');
    return text.includes('webContents') && text.includes("require('electron')");
  });
  assert.ok(appScripts.length >= 11);
  for (const file of appScripts) {
    const text = fs.readFileSync(file, 'utf8');
    const name = path.basename(file);
    assert.ok(text.includes("app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion')"), name + ' 应关闭遮挡检测');
    const mainRequire = text.indexOf("require('../src/main')");
    assert.ok(mainRequire < 0 || text.indexOf('CalculateNativeWinOcclusion') < mainRequire, name + ' 开关应在加载主进程之前');
    assert.ok(text.includes('setAudioMuted(true)'), name + ' 测试窗口必须静音');
    assert.ok(!text.includes('setAlwaysOnTop('), name + ' 不得置顶');
    // import-smoke 要操作真实的系统文件选择器，必须让自己的窗口在前台，这是该脚本的设计前提。
    if (name !== 'import-smoke.js') assert.ok(!text.includes('moveTop('), name + ' 不得抢到最前');
  }
});
