'use strict';

const { app, BrowserWindow } = require('electron');
const { consoleMessageFromEvent } = require('../src/shared/console-message');
// 测试窗口被其他窗口完全遮挡时，Chromium 默认把页面标记为 hidden 并暂停渲染，断言会随屏幕上开着什么而漂移。
// 关掉遮挡检测后页面始终按可见处理，测试窗口不必置顶，也不抢前台。
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { JsonStore } = require('../src/shared/store');
const { makeMobi7 } = require('../tests/fixtures/mobi-image-fixture');

const project = path.join(__dirname, '..');
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'gaia-book-drop-'));
const output = path.resolve(process.env.GAIA_BOOK_DROP_OUTPUT || path.join(project, 'dist/previews/book-drop'));
fs.mkdirSync(output, { recursive: true });
app.setPath('userData', sandbox);
app.setPath('sessionData', path.join(sandbox, 'session'));
app.setAppPath(project);
BrowserWindow.prototype.show = function () { this.showInactive(); };
const stored = new JsonStore(path.join(sandbox, 'gaia-reading.json'));
const first = path.join(sandbox, '雾港来信.txt');
const existing = path.join(sandbox, '灯下旧书.txt');
const second = path.join(sandbox, '北窗随笔.txt');
const third = path.join(sandbox, '群山之间.pdf');
const bad = path.join(sandbox, '普通文件.csv');
const paragraphs = [
  '林岚在雾里听见了远处的钟声。旧邮局的门掩着，窗边放了一封落着雨点的信。',
  '灯还亮着。她沿石阶向海边走，潮水在桥墩下折回来，拍响了木船的舷板。',
  '夜色渐深，最后一艘渡船已经离开。她把信夹进手边的书，打算等到天亮再拆。',
];
const contents = '第一章 来信\n\n' + Array.from({ length: 175 }, (_, index) => paragraphs[index % paragraphs.length]).join('\n\n');
for (const file of [first, existing, second]) fs.writeFileSync(file, contents);
fs.copyFileSync(path.join(project, 'tests/fixtures/sample.pdf'), third);
fs.writeFileSync(bad, 'a,b');
stored.save({
  library: [{ path: existing, title: '灯下旧书', format: 'txt' }],
  progress: { [existing]: { page: 1, percent: 25 } },
  prefs: { theme: 'light' },
  pet: { auto: false, autoSpeech: false, autoSleep: false, readerMode: 'hidden', showFps: false },
});

let failKeep = false;
const realSave = JsonStore.prototype.save;
JsonStore.prototype.save = function (data) {
  if (failKeep && this.filePath === stored.filePath && data.library?.some((book) => book.path === first)) {
    failKeep = false;
    throw new Error('测试保存失败');
  }
  return realSave.call(this, data);
};

const report = { checks: [], screenshots: [], consoleErrors: [] };
let finished = false;
const deadline = setTimeout(() => finish(new Error('拖入图书验证超时')), 85000);
function finish(error) {
  if (finished) return;
  finished = true;
  clearTimeout(deadline);
  report.passed = !error;
  if (error) report.error = error.stack || String(error);
  fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ passed: report.passed, checks: report.checks.length, output, error: report.error }));
  app.exit(error ? 1 : 0);
}

async function run(win) {
  win.setContentSize(1100, 760);
  win.webContents.setBackgroundThrottling(false);
  win.webContents.setAudioMuted(true);
  win.webContents.on('console-message', (event) => {
    const entry = consoleMessageFromEvent(event);
    if (entry.level >= 3) report.consoleErrors.push(entry.message);
  });
  const check = (label, condition) => { assert.ok(condition, label); report.checks.push(label); };
  const evaluate = (fn, arg) => win.webContents.executeJavaScript(`(${fn})(${JSON.stringify(arg)})`);
  const waitFor = async (fn, arg) => {
    for (let attempt = 0; attempt < 150; attempt++) {
      const result = await evaluate(fn, arg);
      if (result) return result;
      await new Promise((resolve) => setTimeout(resolve, 35));
    }
    assert.fail('未等到界面状态 ' + fn);
  };
  const screenshot = async (name) => {
    await new Promise((resolve) => setTimeout(resolve, 220));
    const file = path.join(output, name + '.png');
    const png = (await win.webContents.capturePage()).toPNG();
    assert.ok(png.length > 1000);
    fs.writeFileSync(file, png);
    report.screenshots.push(file);
  };
  const debuggerClient = win.webContents.debugger;
  debuggerClient.attach('1.3');
  const nativeDrag = async (files, point = { x: 450, y: 285 }, beforeDrop) => {
    const data = { items: [], files, dragOperationsMask: 1 };
    for (const type of ['dragEnter', 'dragOver']) await debuggerClient.sendCommand('Input.dispatchDragEvent', { ...point, type, data });
    if (beforeDrop) await beforeDrop();
    await debuggerClient.sendCommand('Input.dispatchDragEvent', { ...point, type: 'drop', data });
  };
  const reader = (file) => waitFor((value) => __gaiaDebug.getView() === 'reader' && state.current?.path === value && state.current.readyForReading &&
    (state.current.pdfVisiblePages?.length || state.current.paginator?.doc || state.current.rendition?.getContents().length) &&
    $('book-drop-hint').hidden, file);
  const storedBook = (file) => stored.get('library').find((book) => book.path === file);
  const noRecords = (file) => ['progress', 'bookmarks', 'annotations'].every((key) => !Object.hasOwn(stored.get(key, {}), file));

  await evaluate(() => __gaiaDebug.waitHome());
  await nativeDrag([bad]);
  await waitFor(() => !$('book-drop-status').hidden && $('book-drop-status').textContent.includes('请选择 EPUB'));
  check('不支持的文件停留在首页', await evaluate(() => __gaiaDebug.getView()) === 'home');

  await nativeDrag([existing], undefined, async () => {
    await waitFor(() => !$('book-drop-hint').hidden);
    await screenshot('drag-hint');
  });
  await reader(existing);
  await waitFor(() => __gaiaDebug.getPaginatorPage() === 1);
  check('首页拖入已在书架的书，从原页续读且不显示加入按钮', await evaluate(() => $('btn-keep-book').hidden));
  await evaluate(() => __gaiaDebug.nextPage());
  const existingPage = await waitFor(() => __gaiaDebug.getPaginatorPage() > 1 && __gaiaDebug.getPaginatorPage());
  await nativeDrag([first]);
  await reader(first);
  await waitFor(() => els.readerStatus.textContent.startsWith('进度'));
  check('从 TXT 正文 iframe 拖入新书时先保存上一册的进度', stored.get('progress')[existing].page === existingPage);
  check('新书直接临时打开，书架里没有新增条目', !storedBook(first) && await evaluate(() => !$('btn-keep-book').hidden));
  win.setContentSize(800, 600);
  await waitFor(() => {
    if (innerWidth > 805) return false;
    const button = $('btn-keep-book');
    const rect = button.getBoundingClientRect();
    return rect.right <= innerWidth && button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
  });
  check('紧凑窗口的加入书架按钮可点击', true);
  await screenshot('temporary-reading-compact');
  win.setContentSize(1100, 760);
  await waitFor(() => innerWidth >= 1090);
  await evaluate(() => waitForReaderLayoutRefresh());
  await evaluate(async () => {
    await __gaiaDebug.nextPage();
    await __gaiaDebug.nextPage();
    await __gaiaDebug.addBookmark();
    if (!__gaiaDebug.prepareCurrentPageAnnotationForTest()) throw new Error('无法定位摘录');
    document.querySelector('[data-selection-action="note"]').click();
    __gaiaDebug.setNoteEditorText('信封上的雨点是线索。');
    await __gaiaDebug.commitNoteEditor();
  });
  await evaluate(() => waitForReaderLayoutRefresh());
  await screenshot('temporary-reading');
  await evaluate(async () => {
    if (!els.annotationsPanel.hidden) togglePanel('annotations');
    await waitForReaderLayoutRefresh();
  });
  const position = await evaluate(() => __gaiaDebug.getPaginatorPage());
  await evaluate(() => __gaiaDebug.backToLibrary());
  check('临时读完离开时进度、笔记、划线和书签没有写盘', noRecords(first));
  await nativeDrag([first]);
  await reader(first);
  await waitFor(() => els.readerStatus.textContent.startsWith('进度'));
  const resumed = await evaluate(() => ({
    page: __gaiaDebug.getPaginatorPage(),
    bookmarks: __gaiaDebug.getBookmarks().length,
    note: __gaiaDebug.getAnnotations()[0]?.note,
  }));
  assert.deepEqual(resumed, { page: position, bookmarks: 1, note: '信封上的雨点是线索。' });
  report.checks.push('同次运行重新拖入可恢复原页、书签与划线笔记');

  failKeep = true;
  await evaluate(() => $('btn-keep-book').click());
  await waitFor(() => !$('btn-keep-book').disabled && $('book-drop-status').textContent.includes('测试保存失败'));
  check('加入书架保存失败时仍可重试，书架和持久记录保持原样', !storedBook(first) && noRecords(first));
  await evaluate(() => $('btn-keep-book').click());
  await waitFor(() => $('btn-keep-book').hidden && $('book-drop-status').textContent.includes('已加入书架'));
  const saved = stored.load();
  check('加入书架后在同一阅读页，进度和记录已一起保存', storedBook(first) && saved.progress[first].page === position &&
    saved.bookmarks[first].length === 1 && saved.annotations[first][0]?.note === '信封上的雨点是线索。' &&
    await evaluate((file) => state.current.path === file && __gaiaDebug.getView() === 'reader', first));

  await nativeDrag([second, third, bad], { x: 505, y: 285 });
  await waitFor(() => $('book-drop-dialog').open && $('book-drop-list').children.length === 2);
  await screenshot('multiple-books');
  await debuggerClient.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await debuggerClient.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await waitFor(() => !$('book-drop-dialog').open);
  check('取消多本选书后继续当前阅读', await evaluate((file) => state.current?.path === file && __gaiaDebug.getView() === 'reader', first));
  await nativeDrag([second, third], { x: 505, y: 285 });
  await waitFor(() => $('book-drop-dialog').open);
  await evaluate(() => $('book-drop-list').querySelectorAll('button')[1].click());
  await reader(third);
  check('多本拖入时可以选一本直接阅读 PDF，剩余书仍可选择加入', !storedBook(third) && !storedBook(second));
  await evaluate(() => __gaiaDebug.backToLibrary());
  await nativeDrag([second, third]);
  await waitFor(() => $('book-drop-dialog').open);
  await evaluate(() => $('btn-keep-dropped-books').click());
  await waitFor(() => !bookDropBusy && __gaiaDebug.getLibraryCount() === 4);
  check('多本可以批量加入，并带上其中已临时阅读的记录', storedBook(second) && storedBook(third) && stored.get('progress')[third].page === 1);

  const unkept = path.join(sandbox, '阅后即走.txt');
  fs.writeFileSync(unkept, contents);
  await nativeDrag([unkept]);
  await reader(unkept);
  await evaluate(async () => {
    await __gaiaDebug.nextPage();
    await __gaiaDebug.addBookmark();
    await __gaiaDebug.backToLibrary();
  });
  check('普通书架保存不会把其他临时书的状态写入磁盘', !storedBook(unkept) && noRecords(unkept));
  const loaded = once(win.webContents, 'did-finish-load');
  win.reload();
  await loaded;
  await evaluate(() => __gaiaDebug.waitHome());
  await nativeDrag([unkept]);
  await reader(unkept);
  check('启动新的会话后，未加入书架的书重新从首页开始', await evaluate(() =>
    __gaiaDebug.getPaginatorPage() === 0 && __gaiaDebug.getBookmarks().length === 0));
  await nativeDrag([first]);
  await reader(first);
  await waitFor(() => els.readerStatus.textContent.startsWith('进度'));
  const reopened = await evaluate(() => ({
    page: __gaiaDebug.getPaginatorPage(),
    bookmarks: __gaiaDebug.getBookmarks().length,
    notes: __gaiaDebug.getAnnotations().length,
    kept: $('btn-keep-book').hidden,
  }));
  assert.deepEqual(reopened, { page: position, bookmarks: 1, notes: 1, kept: true });
  report.checks.push('重载后拖入已加入书架的新书仍能完整续读');

  const epub = path.join(sandbox, '候鸟之夜.epub');
  fs.copyFileSync(path.join(project, 'tests/fixtures/sample.epub'), epub);
  await nativeDrag([epub]);
  await reader(epub);
  check('拖入 EPUB 使用现有阅读流程显示正文', await evaluate(() => state.current.format === 'epub' && !$('btn-keep-book').hidden));
  const mobi = makeMobi7(sandbox, '<h1>第一章</h1><p>' + '装订室和书架。'.repeat(60) + '</p>');
  await nativeDrag([mobi.path]);
  await reader(mobi.path);
  check('从 EPUB 正文 iframe 拖入 MOBI，可以直接切换格式打开正文', await evaluate(() =>
    state.current.format === 'mobi' && !$('btn-keep-book').hidden && state.current.paginator.doc.body.textContent.includes('装订室和书架')));
  assert.deepEqual(report.consoleErrors, []);
  debuggerClient.detach();
}

require('../src/main');
app.whenReady().then(async () => {
  const [win] = BrowserWindow.getAllWindows();
  if (!win) throw new Error('无法找到主窗口');
  if (win.webContents.isLoading()) await once(win.webContents, 'did-finish-load');
  await run(win);
}).then(() => finish(), finish);
