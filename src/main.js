'use strict';

const { app, BrowserWindow, dialog, ipcMain, Menu, protocol, net, safeStorage, screen, shell, utilityProcess } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const JSZip = require('jszip');
const { pathToFileURL } = require('url');
const { ImportQueue } = require('./shared/import-queue');
const { scanBookFolder } = require('./shared/book-metadata');
const { bookFileStat, sameBookFileStat, inspectBookFile, describeDroppedBooks } = require('./shared/book-files');
const { keepBookWithRecords } = require('./shared/book-import');
const { assertRelocationTarget, relocateBookRecords } = require('./shared/book-relocation');
const { decodeTxt } = require('./shared/txt-utils');
const { JsonStore } = require('./shared/store');
const { prepareDataFile } = require('./shared/data-upgrade');
const { MobiSessions } = require('./shared/mobi-sessions');
const { repairEpubBuffer } = require('./shared/epub-repair');
const GaiaAi = require('./shared/ai');
const { AiModelCache } = require('./shared/ai-model-cache');
const { AiSecretStore } = require('./shared/ai-secrets');
const Lookup = require('./shared/lookup');
const { installProcessGuards } = require('./shared/process-guards');
const { consoleMessageFromEvent } = require('./shared/console-message');

app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
protocol.registerSchemesAsPrivileged([
  { scheme: 'bgm', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
]);

const SUPPORTED_EXT = ['.epub', '.pdf', '.txt', '.mobi', '.azw3'];
const IS_SMOKE = process.argv.includes('--smoke-test');
const DEBUG_OPEN_INDEX = process.argv.indexOf('--debug-open');
const DEBUG_OPEN_PATH = DEBUG_OPEN_INDEX >= 0 ? process.argv[DEBUG_OPEN_INDEX + 1] : null;
const SHOT_DIR_INDEX = process.argv.indexOf('--shot-dir');
const SHOT_DIR = SHOT_DIR_INDEX >= 0 ? process.argv[SHOT_DIR_INDEX + 1] : null;

if (IS_SMOKE) {
  app.setPath('userData', path.join(app.getPath('temp'), 'gaia-reading-smoke-' + process.pid));
  // 冒烟断言依赖 rAF 与计时器持续运行。默认情况下窗口被其他窗口完全遮挡时 Chromium 会把页面标记为 hidden
  // 并暂停渲染，结果就会取决于当时屏幕上开着什么。关掉“遮挡检测”后页面始终按可见处理，
  // 测试窗口不必置顶、也不抢前台，不影响正在使用这台电脑的人。此开关只在 app ready 前设置一次。
  app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
}

if (SHOT_DIR) {
  const shotDataDir = path.join(app.getPath('temp'), 'gaia-reading-shot-' + process.pid);
  app.setPath('userData', shotDataDir);
  const realState = path.join(app.getPath('appData'), 'gaia-reading', 'gaia-reading.json');
  if (fs.existsSync(realState)) {
    fs.mkdirSync(shotDataDir, { recursive: true });
    fs.copyFileSync(realState, path.join(shotDataDir, 'gaia-reading.json'));
    console.log('SHOT_USES_REAL_LIBRARY');
  }
}

// 尽早登记：启动阶段漏接的 Promise 拒绝只写日志，不升级为会让整个应用退出的未捕获异常；冒烟模式保持严格。
installProcessGuards({ processObj: process, app, log: logImport, strict: IS_SMOKE });

let mainWindow = null;
let dictionaryWindow = null;
let dictionarySessionSecured = false;
let store = null;
let importQueue = null;
let mobiSessions = null;
const repairedEpubCache = new Map();
const aiChatRequests = new Map();

function aiSecretFile() {
  return path.join(app.getPath('userData'), 'gaia-ai-key.bin');
}

function searchIndexCacheFile(filePath) {
  const id = crypto.createHash('sha256').update(String(filePath || '')).digest('hex');
  return path.join(app.getPath('userData'), 'search-index', id + '.json');
}

function readSearchIndex(filePath) {
  try {
    const stat = fs.statSync(filePath);
    const cached = JSON.parse(fs.readFileSync(searchIndexCacheFile(filePath), 'utf8'));
    if (!cached || cached.version !== 1 || !Array.isArray(cached.sections)) return null;
    if (cached.size !== stat.size || Math.trunc(cached.mtimeMs) !== Math.trunc(stat.mtimeMs)) return null;
    return cached.sections;
  } catch (error) {
    return null;
  }
}

function writeSearchIndex(filePath, sections) {
  const stat = fs.statSync(filePath);
  const safeSections = (Array.isArray(sections) ? sections : []).map((section, index) => ({
    id: String(section && section.id != null ? section.id : index),
    title: String(section && section.title || '正文').slice(0, 500),
    text: String(section && section.text || ''),
    locator: section && section.locator && typeof section.locator === 'object' ? section.locator : {},
  }));
  const cachePath = searchIndexCacheFile(filePath);
  fs.mkdirSync(path.dirname(cachePath), { recursive: true });
  fs.writeFileSync(cachePath, JSON.stringify({
    version: 1,
    size: stat.size,
    mtimeMs: Math.trunc(stat.mtimeMs),
    sections: safeSections,
  }));
  return true;
}

// API Key 明文只在主进程内存中存在；磁盘上永远是通过 safeStorage 加密后的字节。
// app ready 后开始异步加载，不阻塞窗口创建；需要密钥的 IPC 处理器和写入队列都先等待 aiSecretsReady。
let aiSecrets = null;
let aiSecretsReady = Promise.resolve();

function readAiSecrets() {
  return aiSecrets ? aiSecrets.read() : {};
}

function readAiSecret(profileId) {
  return aiSecrets ? aiSecrets.get(profileId) : '';
}

function writeAiSecret(profileId, value) {
  return aiSecrets ? aiSecrets.update(profileId, value) : Promise.resolve();
}

function migrateLegacyAiProfile() {
  let legacy;
  try { legacy = GaiaAi.normalizeConfig(store ? store.get('aiConfig', GaiaAi.DEFAULT_CONFIG) : GaiaAi.DEFAULT_CONFIG); }
  catch (error) { legacy = GaiaAi.normalizeConfig(GaiaAi.DEFAULT_CONFIG); }
  const profile = GaiaAi.normalizeProfile({
    id: 'profile-legacy',
    name: (GaiaAi.PROVIDERS[legacy.provider] || GaiaAi.PROVIDERS.custom).label,
    ...legacy,
  });
  const profiles = { activeId: profile.id, items: [profile] };
  if (store) store.set('aiProfiles', profiles);
  try {
    const secrets = readAiSecrets();
    const legacyScope = GaiaAi.secretScopeKey(legacy);
    const hadLegacySecret = Object.prototype.hasOwnProperty.call(secrets, legacyScope);
    if (secrets[legacyScope] && !secrets[profile.id]) secrets[profile.id] = secrets[legacyScope];
    if (hadLegacySecret) {
      delete secrets[legacyScope];
      if (aiSecrets) void aiSecrets.apply(secrets).catch((error) => console.warn('AI_KEY_MIGRATION_FAILED', error.message));
    }
  } catch (error) {
    console.warn('AI_KEY_MIGRATION_FAILED', error.message);
  }
  return profiles;
}

function getAiProfiles() {
  const stored = store ? store.get('aiProfiles', null) : null;
  try {
    const profiles = GaiaAi.normalizeProfiles(stored);
    if (profiles.items.length) return profiles;
  } catch (error) {}
  return migrateLegacyAiProfile();
}

function publicAiProfile(profile) {
  const value = GaiaAi.normalizeProfile(profile);
  let hasApiKey = false;
  let modelCatalog = null;
  try {
    const apiKey = aiKeyForProfile(value);
    hasApiKey = GaiaAi.providerNeedsKey(value.provider) && !!apiKey;
    modelCatalog = new AiModelCache(store).read(value, apiKey);
  } catch (error) {}
  return { ...value, hasApiKey, modelCatalog, targetHost: new URL(value.baseUrl).host };
}

function publicAiProfiles(profiles) {
  const value = GaiaAi.normalizeProfiles(profiles || getAiProfiles());
  return { activeId: value.activeId, items: value.items.map(publicAiProfile) };
}

function aiProfileById(profileId) {
  const profiles = getAiProfiles();
  const requested = String(profileId || profiles.activeId);
  const profile = profiles.items.find((item) => item.id === requested);
  if (!profile) throw new Error('所选 AI 接口不存在，请重新选择');
  return profile;
}

function aiKeyForProfile(profile) {
  return GaiaAi.providerNeedsKey(profile.provider) ? readAiSecret(profile.id) : '';
}

function aiFetch(url, options) {
  return net.fetch(url, options);
}

function aiChatRequestKey(sender, requestId) {
  const id = String(requestId || '').trim();
  if (!/^[a-zA-Z0-9_-]{1,100}$/.test(id)) throw new Error('AI 请求 ID 无效');
  return String(sender.id) + ':' + id;
}

function epubFileStamp(filePath) {
  const stat = fs.statSync(filePath);
  return stat.size + ':' + stat.mtimeMs;
}

function cachedRepairedEpub(filePath) {
  const cached = repairedEpubCache.get(filePath);
  if (!cached) return null;
  try {
    if (cached.stamp === epubFileStamp(filePath)) return cached;
  } catch (error) {}
  repairedEpubCache.delete(filePath);
  return null;
}

function rememberRepairedEpub(filePath, repaired) {
  repairedEpubCache.delete(filePath);
  repairedEpubCache.set(filePath, { ...repaired, stamp: epubFileStamp(filePath) });
  while (repairedEpubCache.size > 2) repairedEpubCache.delete(repairedEpubCache.keys().next().value);
}

async function readableEpub(filePath, sourceBuffer) {
  const cached = cachedRepairedEpub(filePath);
  if (cached) return cached;
  const source = sourceBuffer || fs.readFileSync(filePath);
  try {
    await JSZip.loadAsync(source);
    return { buffer: source, failures: [], recovered: false };
  } catch (originalError) {
    const repaired = await repairEpubBuffer(source);
    const result = { ...repaired, recovered: true };
    rememberRepairedEpub(filePath, result);
    console.warn('EPUB_AUTO_REPAIRED', path.basename(filePath), repaired.failures.map((item) => item.fileName));
    return result;
  }
}

function displayFrequencyForWindow(win) {
  if (!win || win.isDestroyed()) return null;
  const display = screen.getDisplayMatching(win.getBounds());
  const frequency = Number(display && display.displayFrequency);
  return Number.isFinite(frequency) && frequency > 0 ? Math.round(frequency) : null;
}

function dictionaryNavigationAllowed(value) {
  return Lookup.isAllowedDictionaryUrl(value);
}

function createDictionaryWindow() {
  if (dictionaryWindow && !dictionaryWindow.isDestroyed()) return dictionaryWindow;
  dictionaryWindow = new BrowserWindow({
    width: 760,
    height: 720,
    minWidth: 420,
    minHeight: 420,
    title: 'Gaia 字典',
    parent: mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined,
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      partition: 'gaia-dictionary',
    },
  });
  const contents = dictionaryWindow.webContents;
  const dictionarySession = contents.session;
  dictionarySession.setPermissionRequestHandler((webContents, permission, callback) => callback(false));
  if (!dictionarySessionSecured) {
    dictionarySessionSecured = true;
    dictionarySession.on('will-download', (event) => event.preventDefault());
  }
  contents.setWindowOpenHandler(({ url }) => {
    if (dictionaryNavigationAllowed(url) && dictionaryWindow && !dictionaryWindow.isDestroyed()) {
      dictionaryWindow.loadURL(url).catch(() => {});
    }
    return { action: 'deny' };
  });
  contents.on('will-navigate', (event, url) => {
    if (!dictionaryNavigationAllowed(url)) event.preventDefault();
  });
  contents.on('will-redirect', (event, url) => {
    if (!dictionaryNavigationAllowed(url)) event.preventDefault();
  });
  contents.on('will-attach-webview', (event) => event.preventDefault());
  contents.on('page-title-updated', (event) => event.preventDefault());
  dictionaryWindow.on('closed', () => { dictionaryWindow = null; });
  return dictionaryWindow;
}

function openDictionary(query) {
  const normalized = Lookup.normalizeLookupText(query, 80);
  const target = Lookup.dictionaryUrl(normalized);
  const win = createDictionaryWindow();
  win.setTitle('Gaia 字典 · ' + normalized);
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  win.loadURL(target).catch((error) => console.warn('DICTIONARY_LOAD_FAILED', error.message));
  return { ok: true, query: normalized, targetHost: new URL(target).host };
}

function formatOf(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return SUPPORTED_EXT.includes(ext) ? ext.slice(1) : null;
}

function logImport(event, details = {}) {
  try {
    const file = path.join(app.getPath('userData'), 'book-import.log');
    if (fs.existsSync(file) && fs.statSync(file).size > 256 * 1024) {
      const previous = file + '.previous';
      if (fs.existsSync(previous)) fs.unlinkSync(previous);
      fs.renameSync(file, previous);
    }
    fs.appendFileSync(file, JSON.stringify({ time: new Date().toISOString(), event, ...details }) + '\n');
  } catch (error) { console.warn('IMPORT_LOG_FAILED', error.message); }
}

/** 解析 bgm://local/<file> 到磁盘上的音频文件（兼容开发目录与打包后的 app.asar.unpacked）。 */
function bgmFilePath(file) {
  const name = path.basename(String(file || ""));
  if (!name || name.indexOf("..") >= 0) return null;
  const appRoot = app.getAppPath();
  const candidates = [
    path.join(appRoot, 'assets', 'bgm', name),
    path.join(path.dirname(appRoot), 'app.asar.unpacked', 'assets', 'bgm', name),
  ];
  for (const p of candidates) {
    try { if (fs.existsSync(p)) return p; } catch (e) {}
  }
  return null;
}

function registerBgmProtocol() {
  protocol.handle('bgm', (request) => {
    try {
      const u = new URL(request.url);
      const file = u.pathname.replace(/^\//, '');
      const p = bgmFilePath(file);
      if (!p) return new Response('not found', { status: 404 });
      return net.fetch(pathToFileURL(p).toString());
    } catch (e) {
      return new Response('bad request', { status: 400 });
    }
  });
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1100,
    height: 760,
    minWidth: 800,
    minHeight: 600,
    title: 'Gaia Reading',
    show: false,
    backgroundColor: '#111419',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.once('ready-to-show', () => mainWindow.show());
  if (IS_SMOKE) {
    // 冒烟窗口不发声：BGM、翻页音效等照常“播放”（状态与事件不变），只是静音输出。
    mainWindow.webContents.setAudioMuted(true);
    // 不因窗口处于后台而节流计时器。
    mainWindow.webContents.setBackgroundThrottling(false);
  }
  const importOwner = mainWindow.webContents.id;
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    logImport('renderer-exit', details);
    if (importQueue) importQueue.cancel(importOwner);
    if (mobiSessions) void mobiSessions.closeOwner(importOwner);
  });
  mainWindow.webContents.on('destroyed', () => {
    if (importQueue) importQueue.cancel(importOwner);
    if (mobiSessions) void mobiSessions.closeOwner(importOwner);
  });
  mainWindow.webContents.on('did-start-navigation', (_event, _url, _inPlace, isMainFrame) => {
    if (isMainFrame && mobiSessions) void mobiSessions.closeOwner(importOwner);
  });
  mainWindow.on('unresponsive', () => logImport('window-unresponsive'));
  let displayUpdateTimer = null;
  const sendDisplayFrequency = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.webContents.send('display:frequency-changed', displayFrequencyForWindow(mainWindow));
  };
  const scheduleDisplayFrequency = () => {
    clearTimeout(displayUpdateTimer);
    displayUpdateTimer = setTimeout(sendDisplayFrequency, 120);
  };
  const sendWindowFocusState = (focused) => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.webContents.send('window:focus-changed', !!focused);
  };
  const sendFullscreenState = (enabled) => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.webContents.send('window:fullscreen-changed', !!enabled);
  };
  mainWindow.on('focus', () => sendWindowFocusState(true));
  mainWindow.on('blur', () => sendWindowFocusState(false));
  mainWindow.on('enter-full-screen', () => sendFullscreenState(true));
  mainWindow.on('leave-full-screen', () => sendFullscreenState(false));
  mainWindow.on('move', scheduleDisplayFrequency);
  mainWindow.on('resize', scheduleDisplayFrequency);
  screen.on('display-metrics-changed', scheduleDisplayFrequency);
  mainWindow.on('closed', () => {
    clearTimeout(displayUpdateTimer);
    screen.removeListener('display-metrics-changed', scheduleDisplayFrequency);
    mainWindow = null;
  });

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  if (IS_SMOKE) {
    const messages = [];
    mainWindow.webContents.on('console-message', (event) => {
      // 只声明 event 一个参数：带更多参数时 Electron 35+ 会回退到已弃用的位置参数并打印警告。
      messages.push(consoleMessageFromEvent(event));
    });
    mainWindow.webContents.once('did-finish-load', async () => {
      try {
        await new Promise((resolve) => setTimeout(resolve, 800));
        let debugOk = true;
        if (DEBUG_OPEN_PATH) {
          const debugExt = path.extname(DEBUG_OPEN_PATH).toLowerCase();
          if (debugExt === '.txt') {
            await mainWindow.webContents.executeJavaScript('window.__TXT_SMOKE_PATH = ' + JSON.stringify(DEBUG_OPEN_PATH) + ';');
            const txtScript = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'txt-smoke.js'), 'utf8');
            const txtStatus = await mainWindow.webContents.executeJavaScript(txtScript);
            console.log('DEBUG_TXT:', txtStatus);
            try {
              const parsed = JSON.parse(txtStatus);
              debugOk = parsed.contentLen > 0 && parsed.totalPages > 1 && parsed.pageAfter > parsed.pageBefore && parsed.pctMoved === true && parsed.wheelsAfterNav >= 1 && parsed.pCount >= 1 && parsed.anchorOk === true;
              if (!debugOk) console.error('DEBUG_TXT_CHECKS_FAILED:', JSON.stringify(parsed));
            } catch (parseErr) {
              debugOk = false;
              console.error('DEBUG_TXT_UNPARSEABLE:', parseErr && parseErr.message, txtStatus);
            }
          } else if (debugExt === '.pdf') {
            await mainWindow.webContents.executeJavaScript('window.__PDF_SMOKE_PATH = ' + JSON.stringify(DEBUG_OPEN_PATH) + ';');
            const pdfScript = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'pdf-smoke.js'), 'utf8');
            const pdfStatus = await mainWindow.webContents.executeJavaScript(pdfScript);
            console.log('DEBUG_PDF:', pdfStatus);
            try {
              const parsed = JSON.parse(pdfStatus);
              debugOk = parsed.singleFits === true && parsed.oddSpreadFits === true && parsed.pairingWorks === true &&
                parsed.zoomModesWork === true && parsed.searchWorks === true;
              if (!debugOk) console.error('DEBUG_PDF_CHECKS_FAILED:', JSON.stringify(parsed));
            } catch (parseErr) {
              debugOk = false;
              console.error('DEBUG_PDF_UNPARSEABLE:', parseErr && parseErr.message, pdfStatus);
            }
          } else if (debugExt === '.mobi' || debugExt === '.azw3') {
            await mainWindow.webContents.executeJavaScript("window.__MOBI_SMOKE_PATH = " + JSON.stringify(DEBUG_OPEN_PATH) + "; window.__MOBI_SMOKE_FORMAT = " + JSON.stringify(debugExt.slice(1)) + ";");
            const mobiScript = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'mobi-smoke.js'), 'utf8');
            const mobiStatus = await mainWindow.webContents.executeJavaScript(mobiScript);
            console.log('DEBUG_MOBI:', mobiStatus);
            try {
              const parsed = JSON.parse(mobiStatus);
              debugOk =
                parsed.contentLen > 0 &&
                typeof parsed.initialAiChapterTitle === 'string' && parsed.initialAiChapterTitle.length > 0 &&
                parsed.aiContentLen > 100 &&
                typeof parsed.aiChapterTitle === 'string' && parsed.aiChapterTitle.length > 0 &&
                parsed.chapters > 0 &&
                parsed.footnoteJumpOk === true &&
                parsed.footnoteBackOk === true &&
                parsed.sidePanelLayoutOk === true &&
                parsed.sidePanelAnchorOk === true &&
                parsed.fullBookSearchLayoutOk === true &&
                typeof parsed.idxBefore === 'number' &&
                (parsed.scrollAfter > parsed.scrollBefore || parsed.idxAfter > parsed.idxBefore) &&
                parsed.pct != null &&
                Math.abs(parsed.endPercent - 100) < 0.001 &&
                parsed.moved > 0 &&
                parsed.pctMoved === true && parsed.wheelsAfterNav >= 1 &&
                parsed.annotationSaved === true &&
                parsed.annotationJumpOk === true &&
                parsed.eyeOk === true &&
                parsed.habitOk === true &&
                parsed.anchorOk === true;
              if (!debugOk) console.error('DEBUG_MOBI_CHECKS_FAILED:', JSON.stringify(parsed));
            } catch (parseErr) {
              debugOk = false;
              console.error('DEBUG_MOBI_UNPARSEABLE:', parseErr && parseErr.message, mobiStatus);
            }
          } else {
          const script = `(async () => {
            try {
              const fixture = ${JSON.stringify(DEBUG_OPEN_PATH)};
              await __gaiaDebug.waitHome();
              const viewAfterSplash = __gaiaDebug.getView();
              const splashHidden = __gaiaDebug.isSplashHidden();
              const homeAddButton = document.getElementById('btn-home-add-books');
              homeAddButton.focus();
              __gaiaDebug.openBookImportChooser(true);
              await new Promise((resolve) => requestAnimationFrame(resolve));
              const importChooserState = __gaiaDebug.getBookImportChooserState();
              const importChooserReady = importChooserState.open === true && importChooserState.fromHome === true &&
                document.activeElement && document.activeElement.id === 'btn-import-folder';
              __gaiaDebug.closeBookImportChooser();
              const importChooserClosed = __gaiaDebug.getBookImportChooserState().open === false && document.activeElement === homeAddButton;
              const fxOnHome = __gaiaDebug.isFxActive();
              __gaiaDebug.burst(200, 200);
              await new Promise((r) => setTimeout(r, 60));
              const particleCount = __gaiaDebug.getParticleCount();
              __gaiaDebug.clearFx();
              __gaiaDebug.trailPoint(100, 100);
              __gaiaDebug.trailPoint(140, 100);
              __gaiaDebug.trailPoint(180, 100);
              __gaiaDebug.trailPoint(220, 100);
              __gaiaDebug.trailPoint(260, 100);
              await new Promise((r) => setTimeout(r, 120));
              const trailCount = __gaiaDebug.getParticleCount();
              const trailLoopRunning = __gaiaDebug.isFxLoopRunning();
              const diamondCount = __gaiaDebug.getDiamondCount();
              const importResult = await __gaiaDebug.importPaths([fixture]);
              const importedBook = __gaiaDebug.getLibrary().find((book) => book.path === fixture);
              const importSucceeded = importResult.added === 1 && importResult.failures.length === 0 && !!importedBook;
              await __gaiaDebug.openBook(importedBook || { path: fixture, format: 'epub', title: 'fixture' });
              await __gaiaDebug.waitLocations();
              __gaiaDebug.setMode('spread');
              await new Promise((r) => setTimeout(r, 400));
              const epubLayoutBeforeSearch = __gaiaDebug.getReaderLayoutState();
              document.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true, cancelable: true }));
              await new Promise((r) => setTimeout(r, 50));
              await __gaiaDebug.waitForReaderLayoutRefresh();
              const bookSearchShortcutState = __gaiaDebug.getBookSearchState();
              const epubLayoutWithSearch = __gaiaDebug.getReaderLayoutState();
              const smokeWindowWidth = window.outerWidth;
              const smokeWindowHeight = window.outerHeight;
              window.resizeTo(smokeWindowWidth + 220, smokeWindowHeight + 120);
              await new Promise((r) => setTimeout(r, 700));
              await __gaiaDebug.waitForReaderLayoutRefresh();
              const epubLayoutAfterWindowResize = __gaiaDebug.getReaderLayoutState();
              const epubSearchWindowResizeReady = __gaiaDebug.getBookSearchState().open === true &&
                epubLayoutAfterWindowResize.readerWidth > epubLayoutWithSearch.readerWidth &&
                Math.abs(epubLayoutAfterWindowResize.frameWidth - epubLayoutAfterWindowResize.readerWidth) <= 1 &&
                Math.abs(epubLayoutAfterWindowResize.epubDelta - epubLayoutAfterWindowResize.readerWidth) <= 1;
              window.resizeTo(smokeWindowWidth, smokeWindowHeight);
              await new Promise((r) => setTimeout(r, 700));
              await __gaiaDebug.waitForReaderLayoutRefresh();
              __gaiaDebug.openTocFromEdge();
              const searchSurvivedEdgeToc = __gaiaDebug.getBookSearchState().open === true &&
                __gaiaDebug.getPanels().tocMode === 'closed' && __gaiaDebug.getPanels().tocHidden === true;
              const bookSearchRunState = await __gaiaDebug.runBookSearch('测试内容');
              const bookSearchActivatedState = await __gaiaDebug.activateBookSearchResult(0);
              const epubLayoutAfterSearchJump = __gaiaDebug.getReaderLayoutState();
              __gaiaDebug.closeBookSearch();
              await __gaiaDebug.waitForReaderLayoutRefresh();
              const epubLayoutAfterSearch = __gaiaDebug.getReaderLayoutState();
              const epubManagerRemainder = epubLayoutAfterSearchJump.epubDelta > 0
                ? Math.abs(epubLayoutAfterSearchJump.epubManagerScrollLeft) % epubLayoutAfterSearchJump.epubDelta
                : 0;
              const epubSearchSpreadAligned = epubLayoutBeforeSearch.epubDivisor === 2 &&
                epubLayoutWithSearch.epubDivisor === 2 && epubLayoutAfterSearchJump.epubDivisor === 2 &&
                (epubManagerRemainder < 1 || epubLayoutAfterSearchJump.epubDelta - epubManagerRemainder < 1) &&
                epubLayoutAfterSearchJump.readerScrollLeft === 0 &&
                epubLayoutAfterSearchJump.epubContentScroll.every((scroll) =>
                  Math.abs(scroll.html) < 1 && Math.abs(scroll.body) < 1 && Math.abs(scroll.window) < 1);
              const bookSearchRuntimeReady = bookSearchShortcutState.open === true && bookSearchShortcutState.focused === true &&
                bookSearchRunState.results > 0 && bookSearchActivatedState.activeIndex === 0 && bookSearchActivatedState.highlightCount > 0 &&
                searchSurvivedEdgeToc === true &&
                epubSearchWindowResizeReady === true &&
                epubSearchSpreadAligned === true &&
                epubLayoutWithSearch.edgeTocDisabled === true && epubLayoutWithSearch.readerWidth < epubLayoutBeforeSearch.readerWidth &&
                epubLayoutWithSearch.frameWidth <= epubLayoutWithSearch.readerWidth + 1 &&
                epubLayoutAfterSearch.readerWidth === epubLayoutBeforeSearch.readerWidth && epubLayoutAfterSearch.edgeTocDisabled === false;
              __gaiaDebug.setMode('single');
              await new Promise((r) => setTimeout(r, 400));
              await GaiaPet.whenReady();
              GaiaPet.setWindowFocusedForTest(true);
              const readingCareBefore = GaiaPet.getReadingCareState();
              GaiaPet.openConsole();
              const petHitbox = document.querySelector('.gaia-pet-hitbox');
              if (petHitbox) {
                petHitbox.focus();
                petHitbox.click();
              }
              const readingFrame = document.querySelector('#reader-content iframe');
              if (readingFrame && readingFrame.contentWindow) readingFrame.contentWindow.focus();
              await new Promise((r) => setTimeout(r, 650));
              const readingCareAfter = GaiaPet.getReadingCareState();
              const petReadingTimerSurvivesIframeFocus = readingCareBefore.tracking === true &&
                readingCareAfter.tracking === true && readingCareBefore.startedAt > 0 &&
                readingCareAfter.startedAt === readingCareBefore.startedAt &&
                readingCareAfter.elapsed > readingCareBefore.elapsed;
              GaiaPet.closeConsole();
              window.focus();
              const aiUi = __gaiaDebug.getAiUiState();
              const aiSource = __gaiaDebug.getAiChapterSource();
              __gaiaDebug.openAiCenter('reader');
              const aiCenterOpened = __gaiaDebug.getView() === 'ai';
              const aiCenterCard = document.querySelector('.ai-config-card');
              const aiCenterLayout = !!aiCenterCard && aiCenterCard.offsetWidth >= 420 && aiCenterCard.offsetHeight > 300;
              const aiModelPresets = document.querySelectorAll('#ai-model-options [data-model-id]').length >= 3;
              document.getElementById('btn-ai-model-menu').click();
              const modelMenu = document.getElementById('ai-model-options');
              const aiModelMenuScrollable = !modelMenu.hidden && getComputedStyle(modelMenu).overflowY === 'auto' && modelMenu.clientHeight <= 220;
              document.getElementById('btn-ai-model-menu').click();
              document.getElementById('btn-ai-back').click();
              const aiCenterReturned = __gaiaDebug.getView() === 'reader';
              __gaiaDebug.openAiAssistant();
              await new Promise((r) => setTimeout(r, 350));
              const aiChatState = __gaiaDebug.getAiChatState();
              const aiPanelRect = document.getElementById('ai-summary-panel').getBoundingClientRect();
              const aiPanelOpened = !document.getElementById('ai-summary-panel').hidden && aiChatState.messages >= 1 &&
                aiPanelRect.width >= 340 && aiPanelRect.left > 0 && aiPanelRect.right < innerWidth;
              const aiChapterLabelMatches = document.getElementById('ai-summary-chapter').textContent === aiSource.chapterTitle;
              const aiChatInput = document.getElementById('ai-chat-input');
              const aiChatInputRect = aiChatInput.getBoundingClientRect();
              const petRoot = document.getElementById('gaia-pet');
              const petInlineStyle = petRoot.getAttribute('style');
              petRoot.style.left = '20px';
              petRoot.style.top = '150px';
              petRoot.style.right = 'auto';
              petRoot.style.bottom = 'auto';
              const petTestRect = petRoot.getBoundingClientRect();
              const petTopElement = document.elementFromPoint(
                petTestRect.left + petTestRect.width / 2,
                petTestRect.top + petTestRect.height / 2
              );
              const petInteractiveOutsidePanel = !!petTopElement && petTopElement.classList.contains('gaia-pet-hitbox');
              petRoot.style.left = (aiChatInputRect.left + aiChatInputRect.width / 2 - 75) + 'px';
              petRoot.style.top = (aiChatInputRect.top + aiChatInputRect.height / 2 - 75) + 'px';
              petRoot.style.right = 'auto';
              petRoot.style.bottom = 'auto';
              const aiChatInputTopElement = document.elementFromPoint(
                aiChatInputRect.left + aiChatInputRect.width / 2,
                aiChatInputRect.top + aiChatInputRect.height / 2
              );
              aiChatInput.focus();
              aiChatInput.value = '';
              const aiChatInserted = document.execCommand('insertText', false, 'AI 输入测试');
              const aiChatInputEditable = petInteractiveOutsidePanel && aiChatInputTopElement === aiChatInput &&
                document.activeElement === aiChatInput && aiChatInserted && aiChatInput.value === 'AI 输入测试';
              aiChatInput.value = '';
              if (petInlineStyle == null) petRoot.removeAttribute('style');
              else petRoot.setAttribute('style', petInlineStyle);
              document.getElementById('btn-ai-appearance').click();
              const aiAppearanceCompact = !document.getElementById('ai-appearance-popover').hidden && !document.querySelector('.ai-typography-toolbar');
              document.getElementById('btn-ai-appearance').click();
              const promptMessagesBefore = __gaiaDebug.getAiChatState().messages;
              const promptShortcuts = [
                ['btn-ai-summary-prompt', '简要概括本章截至当前页的内容'],
                ['btn-ai-characters-prompt', '根据截至当前页的内容，分析人物关系与动机'],
                ['btn-ai-foreshadow-prompt', '分析已读内容中的线索和可能含义，不要用后文确认伏笔'],
              ];
              const aiSummaryPromptReady = promptShortcuts.every(([id, expected]) => {
                document.getElementById(id).click();
                return document.getElementById('ai-chat-input').value === expected;
              }) &&
                !document.getElementById('ai-chat-pane').hidden && __gaiaDebug.getAiChatState().messages === promptMessagesBefore;
              document.getElementById('btn-ai-summary-minimize').click();
              const minimizedPanel = document.getElementById('ai-summary-panel');
              const minimizedRect = minimizedPanel.getBoundingClientRect();
              const aiMinimizedLayout = minimizedPanel.classList.contains('minimized') && minimizedRect.width <= 280 && minimizedRect.height === 50 &&
                getComputedStyle(document.getElementById('btn-ai-chat-clear')).display === 'none' &&
                getComputedStyle(document.getElementById('btn-ai-appearance')).display === 'none' &&
                document.getElementById('btn-ai-summary-minimize').getAttribute('aria-label') === '还原 AI 阅读助手';
              document.getElementById('btn-ai-summary-minimize').click();
              const aiRestoredLayout = !minimizedPanel.classList.contains('minimized') && minimizedPanel.getBoundingClientRect().width >= 340 &&
                document.getElementById('btn-ai-summary-minimize').getAttribute('aria-label') === '最小化 AI 阅读助手';
              const selectionAiTools = ['ai-analyze', 'ai-ask', 'dictionary', 'search'].every((action) => !!document.querySelector('[data-selection-action="' + action + '"]'));
              __gaiaDebug.openAiAssistant();
              const selectionDismissed = await __gaiaDebug.verifySelectionDismissal();
              const aiUiReady = aiUi.homeEntry && aiUi.centerView && aiUi.settingsSection && aiUi.assistantButton && aiUi.assistantPanel && aiUi.summaryPromptButton &&
                aiUi.readerTrigger && aiUi.chatInput && aiUi.profileCount >= 1 && aiUi.floatingWindow && aiCenterOpened && aiCenterLayout && aiModelPresets && aiModelMenuScrollable && aiCenterReturned && aiPanelOpened && aiChapterLabelMatches && aiChatInputEditable && aiAppearanceCompact && aiSummaryPromptReady && aiMinimizedLayout && aiRestoredLayout && selectionAiTools && selectionDismissed &&
                aiSource.bookPath === fixture && aiSource.chapterId.startsWith('epub:') && aiSource.content.length > 0;
              const annotationsBeforeHighlight = __gaiaDebug.getAnnotations().length;
              const highlightSelectionPrepared = __gaiaDebug.prepareAnnotationSelectionForTest('烟雾测试高光');
              document.querySelector('[data-highlight-color="yellow"]').click();
              await new Promise((r) => setTimeout(r, 120));
              const highlightedAnnotations = __gaiaDebug.getAnnotations();
              const savedHighlight = highlightedAnnotations.find((item) => item.text === '烟雾测试高光');
              const highlightSaved = highlightSelectionPrepared && highlightedAnnotations.length === annotationsBeforeHighlight + 1 && !!savedHighlight;
              const highlightPanelOpen = !document.getElementById('annotations-panel').hidden;
              const highlightCardLocated = !!savedHighlight && !!document.querySelector('[data-annotation-id="' + savedHighlight.id + '"]');
              if (highlightPanelOpen) {
                __gaiaDebug.togglePanel('annotations');
                await new Promise((r) => setTimeout(r, 250));
              }
              const annotationsBefore = __gaiaDebug.getAnnotations().length;
              const selectionPrepared = __gaiaDebug.prepareAnnotationSelectionForTest('烟雾测试摘录');
              document.querySelector('[data-selection-action="note"]').click();
              await new Promise((r) => setTimeout(r, 80));
              const noteEditorState = __gaiaDebug.getNoteEditorState();
              __gaiaDebug.setNoteEditorText('烟雾测试笔记');
              await __gaiaDebug.commitNoteEditor();
              await new Promise((r) => setTimeout(r, 100));
              const savedAnnotations = __gaiaDebug.getAnnotations();
              const savedNote = savedAnnotations.find((item) => item.note === '烟雾测试笔记');
              const noteEditorSaved = savedAnnotations.length === annotationsBefore + 1 && !!savedNote;
              const notePanelOpen = !document.getElementById('annotations-panel').hidden;
              const noteCardLocated = !!savedNote && !!document.querySelector('[data-annotation-id="' + savedNote.id + '"]');
              if (notePanelOpen) {
                __gaiaDebug.togglePanel('annotations');
                await new Promise((r) => setTimeout(r, 250));
              }
              const fxInReader = __gaiaDebug.isFxActive();
              const nightBefore = __gaiaDebug.isNight();
              await __gaiaDebug.setTheme('dark');
              await new Promise((r) => setTimeout(r, 400));
              const nightAfter = __gaiaDebug.isNight();
              const readerDark = __gaiaDebug.isReaderDark() && !__gaiaDebug.isBodyDark();
              const darkInjected = __gaiaDebug.isDarkInjected();
              await __gaiaDebug.setTheme('eye');
              await new Promise((r) => setTimeout(r, 300));
              const eyeTheme = __gaiaDebug.getTheme() === 'eye';
              const readerEye = __gaiaDebug.isReaderEye() && !__gaiaDebug.isBodyEye();
              await __gaiaDebug.setFont('song');
              await new Promise((r) => setTimeout(r, 300));
              const fontInjected = __gaiaDebug.isFontInjected();
              await new Promise((r) => setTimeout(r, 400));
              const pctBefore = __gaiaDebug.getPercent();
              const locBefore = __gaiaDebug.getLoc();
              const pageTurnMotionExpected = !document.hidden && !matchMedia('(prefers-reduced-motion: reduce)').matches;
              await __gaiaDebug.nextPage();
              const pageTurnAnimationReady = !pageTurnMotionExpected || document.getAnimations().some((animation) =>
                animation.id === 'reader-page-turn' && animation.playState === 'running');
              await new Promise((r) => setTimeout(r, 800));
              const pctAfter = __gaiaDebug.getPercent();
              const locAfter = __gaiaDebug.getLoc();
              const progressWidth = __gaiaDebug.getProgressWidth();
              const wheelsAfterNav = __gaiaDebug.countBoundWheels();
              const bgmCapsule = !!document.getElementById("bgm-capsule");
              const bgmInTopbar = !!document.querySelector("#reader-view .topbar .bgm-capsule");
              const aliceSummaryAction = document.getElementById('btn-alice-summary');
              const aliceCommentAction = document.getElementById('btn-alice-comment');
              const aliceQuickActionsReady = !!aliceSummaryAction && !!aliceCommentAction &&
                aliceSummaryAction.closest('.reader-topbar') && aliceCommentAction.closest('.reader-topbar') &&
                aliceSummaryAction.offsetHeight === aliceCommentAction.offsetHeight && aliceSummaryAction.offsetHeight >= 30 &&
                aliceSummaryAction.dataset.aiAlice === 'summary' && aliceCommentAction.dataset.aiAlice === 'comment' &&
                aliceSummaryAction.getAttribute('aria-label') !== aliceCommentAction.getAttribute('aria-label') &&
                document.getElementById('ai-summary-panel').contains(document.getElementById('ai-reader-profile'));
              const progTrack = document.getElementById("progress-track");
              const progressVisible = !!progTrack && progTrack.offsetHeight > 0 && !!document.getElementById("progress-fill");
              const bgmTrackBefore = __gaiaDebug.bgmState().trackId;
              await __gaiaDebug.bgmNext();
              const bgmTrackAfter = __gaiaDebug.bgmState().trackId;
              await __gaiaDebug.bgmSetVolume(0.3);
              const bgmVolumeOk = Math.abs(__gaiaDebug.bgmState().volume - 0.3) < 0.01;
              __gaiaDebug.openSettings();
              const settingsOpenBeforeBookmark = __gaiaDebug.isSettingsOpen();
              const addBookmarkButton = document.getElementById('btn-add-bookmark');
              addBookmarkButton.click();
              const bookmarkActionClosedImmediately = !__gaiaDebug.isSettingsOpen();
              const bookmarkActionOpenedImmediately = !__gaiaDebug.getPanels().bookmarksHidden;
              for (let attempt = 0; attempt < 40 && addBookmarkButton.disabled; attempt += 1) {
                await new Promise((resolve) => setTimeout(resolve, 50));
              }
              const countAfterAdd = __gaiaDebug.getBookmarkCount();
              const bookmarkActionSaved = countAfterAdd === 1 && addBookmarkButton.disabled === false;
              if (bookmarkActionOpenedImmediately) __gaiaDebug.togglePanel('bookmarks');
              const bmInfo = __gaiaDebug.getBookmarks();
              const bmChapter = bmInfo.length ? (bmInfo[bmInfo.length - 1].chapter || '') : '';
              const bmPercent = bmInfo.length ? bmInfo[bmInfo.length - 1].percent : null;
              await __gaiaDebug.removeBookmarkAt(0);
              const countAfterRemove = __gaiaDebug.getBookmarkCount();
              __gaiaDebug.togglePanel('bookmarks');
              const bookmarksOpen = !__gaiaDebug.getPanels().bookmarksHidden;
              __gaiaDebug.togglePanel('bookmarks');
              const bookmarksClosed = __gaiaDebug.getPanels().bookmarksHidden;
              __gaiaDebug.togglePanel('toc');
              const tocOpen = !__gaiaDebug.getPanels().tocHidden;
              const firstTocLink = document.querySelector('#toc-panel [data-epub-href]');
              const tocWithEntriesHasNoEmptyMessage = !!firstTocLink && !document.getElementById('toc-panel').textContent.includes('本书没有目录');
              const expectedTocOrdinal = firstTocLink ? __gaiaDebug.getEpubTocTargetIndex(firstTocLink.dataset.epubHref) : null;
              if (firstTocLink) firstTocLink.click();
              await new Promise((r) => setTimeout(r, 500));
              const tocClosed = __gaiaDebug.getPanels().tocHidden;
              const tocAfterOrdinal = __gaiaDebug.getAiChapterSource().ordinal;
              const firstTocHref = firstTocLink && firstTocLink.dataset.epubHref;
              const firstTocTarget = firstTocLink && firstTocLink.dataset.epubTarget;
              const tocLocationIndex = __gaiaDebug.getEpubLocationIndex();
              const epubTocJumpWorked = !!firstTocLink && Number.isFinite(expectedTocOrdinal) && tocClosed && tocAfterOrdinal === expectedTocOrdinal;
              const tocButton = document.getElementById('btn-reader-toc');
              const tocButtonReady = !!tocButton && tocButton.offsetWidth > 0 && tocButton.getAttribute('aria-controls') === 'toc-panel';
              const readerFooter = document.querySelector('#reader-view .statusbar');
              const readerContentRect = document.getElementById('reader-content').getBoundingClientRect();
              const readerFooterRect = readerFooter && readerFooter.getBoundingClientRect();
              const bottomControlsClearContent = !!readerFooterRect && tocButton.parentElement === readerFooter && document.getElementById('page-nav').parentElement === readerFooter && readerContentRect.bottom <= readerFooterRect.top + 1;
              __gaiaDebug.openTocFromEdge();
              const tocHoverOpened = __gaiaDebug.getPanels().tocMode === 'hover' && !__gaiaDebug.getPanels().tocHidden;
              if (firstTocLink) firstTocLink.click();
              await new Promise((r) => setTimeout(r, 500));
              const tocHoverStayed = __gaiaDebug.getPanels().tocMode === 'hover' && !__gaiaDebug.getPanels().tocHidden;
              __gaiaDebug.leaveTocHover();
              await new Promise((r) => setTimeout(r, 300));
              const tocHoverClosed = __gaiaDebug.getPanels().tocMode === 'closed' && __gaiaDebug.getPanels().tocHidden;
              __gaiaDebug.openSettings('reading');
              const edgeTocButton = document.getElementById('btn-edge-toc');
              const edgeTocValue = document.getElementById('edge-toc-value');
              edgeTocButton.click();
              const edgeTocDisabledSetting = edgeTocValue.textContent === '关闭' && edgeTocButton.getAttribute('aria-pressed') === 'false';
              __gaiaDebug.closeSettings();
              __gaiaDebug.openTocFromEdge();
              const edgeTocDisabledBlocksHover = __gaiaDebug.getPanels().tocMode === 'closed' && __gaiaDebug.getPanels().tocHidden;
              __gaiaDebug.togglePanel('toc');
              const edgeTocDisabledKeepsManual = __gaiaDebug.getPanels().tocMode === 'manual' && !__gaiaDebug.getPanels().tocHidden;
              __gaiaDebug.togglePanel('toc');
              __gaiaDebug.openSettings('reading');
              edgeTocButton.click();
              const edgeTocReenabled = edgeTocValue.textContent === '开启' && edgeTocButton.getAttribute('aria-pressed') === 'true';
              __gaiaDebug.closeSettings();
              __gaiaDebug.togglePanel('toc');
              await __gaiaDebug.nextPage();
              await new Promise((r) => setTimeout(r, 600));
              __gaiaDebug.togglePanel('toc');
              await new Promise((r) => setTimeout(r, 400));
              const epSize = __gaiaDebug.getRenditionSize();
              const spreadBefore = __gaiaDebug.getSpreadMode();
              __gaiaDebug.setMode('spread');
              await new Promise((r) => setTimeout(r, 600));
              const spreadAfter = __gaiaDebug.getSpreadMode();
              const spreadGapBefore = __gaiaDebug.getSpreadGap();
              const spreadGapLocationBefore = __gaiaDebug.getLoc();
              await __gaiaDebug.cycleSpreadGap();
              const spreadGapAfter = __gaiaDebug.getSpreadGap();
              const activeSpreadGap = __gaiaDebug.getActiveSpreadGap();
              const spreadGapLocationAfter = __gaiaDebug.getLoc();
              const spreadGapApplied = spreadGapBefore !== spreadGapAfter && activeSpreadGap === spreadGapAfter;
              const spreadGapLocationKept = spreadGapLocationBefore === spreadGapLocationAfter;
              const epSizeAfterSpread = __gaiaDebug.getRenditionSize();
              __gaiaDebug.setMode('spread');
              __gaiaDebug.openSettings();
              const settingsCapsule = document.getElementById('bgm-capsule');
              const settingsOpeningAnimation = settingsCapsule.getAnimations().find((a) => a.id === 'bgm-settings-entry-flip');
              const settingsOpeningFrames = settingsOpeningAnimation && settingsOpeningAnimation.effect.getKeyframes();
              const bgmSettingsOpeningAnimation = !!settingsOpeningAnimation && settingsOpeningAnimation.playState === 'running';
              const bgmSettingsOpeningFromOriginal = !!settingsOpeningFrames && settingsOpeningFrames.length >= 2 && settingsOpeningFrames[0].transform.startsWith('translate(');
              await new Promise((r) => setTimeout(r, 350));
              const drawerOpen = __gaiaDebug.isSettingsOpen();
              const spreadGapButton = document.getElementById('btn-spread-gap');
              const spreadGapControlReady = !!spreadGapButton && !spreadGapButton.disabled && document.getElementById('spread-gap-value').textContent.endsWith(spreadGapAfter + 'px');
              const searchEngineSelect = document.getElementById('search-engine');
              const searchEngineOptionsReady = ['google', 'bing', 'baidu', 'custom'].every((value) => !!searchEngineSelect.querySelector('option[value="' + value + '"]'));
              searchEngineSelect.value = 'bing';
              searchEngineSelect.dispatchEvent(new Event('change', { bubbles: true }));
              const searchUsesBing = document.querySelector('[data-selection-action="search"]').title === '使用 Bing 搜索';
              searchEngineSelect.value = 'custom';
              searchEngineSelect.dispatchEvent(new Event('change', { bubbles: true }));
              const customSearchVisible = !document.getElementById('search-custom-row').hidden;
              searchEngineSelect.value = 'google';
              searchEngineSelect.dispatchEvent(new Event('change', { bubbles: true }));
              const searchSettingsReady = searchEngineOptionsReady && searchUsesBing && customSearchVisible &&
                document.getElementById('search-custom-row').hidden && document.querySelector('[data-selection-action="search"]').title === '使用 Google 搜索';
              const settingsDrawer = document.getElementById('settings-drawer');
              const settingsCapsuleRect = settingsCapsule.getBoundingClientRect();
              const settingsDrawerRect = settingsDrawer.getBoundingClientRect();
              const themeButtons = [...document.querySelectorAll('[data-reader-theme]')];
              const readingThemeControlsReady = themeButtons.length === 3 && themeButtons.every((button) => button.closest('#drawer-reading')) &&
                themeButtons.find((button) => button.dataset.readerTheme === 'eye').getAttribute('aria-pressed') === 'true' &&
                getComputedStyle(settingsDrawer).backgroundColor === 'rgb(25, 29, 36)';
              const bgmAvoidsSettings = settingsCapsuleRect.right <= settingsDrawerRect.left - 16;
              const bgmSettingsState = settingsCapsule.dataset.settingsOpen === '1' && settingsCapsule.parentElement === document.body;
              const readerActionsAvoidSettings = getComputedStyle(document.querySelector('.reader-actions')).visibility === 'hidden';
              __gaiaDebug.closeSettings();
              const settingsClosingAnimation = settingsCapsule.getAnimations().find((a) => a.id === 'bgm-settings-restore-flip');
              const bgmSettingsClosingAnimation = !!settingsClosingAnimation && settingsClosingAnimation.playState === 'running';
              const drawerClosed = !__gaiaDebug.isSettingsOpen();
              const bgmSettingsRestored = settingsCapsule.dataset.settingsOpen === '0' && !!document.querySelector('#reader-view .topbar .bgm-capsule');
              await __gaiaDebug.setLineHeight(2);
              await __gaiaDebug.setMode('spread');
              await new Promise((r) => setTimeout(r, 500));
              await __gaiaDebug.backToLibrary();
              await __gaiaDebug.openBook({ path: fixture, format: 'epub', title: 'fixture' });
              await new Promise((r) => setTimeout(r, 1200));
              const reopenStatus = __gaiaDebug.getStatus();
              const reopenPct = __gaiaDebug.getDisplayPercent();
              const memAfter = __gaiaDebug.getCurrentSettings();
              const memOk = memAfter.theme === 'eye' && memAfter.fontName === 'song' && memAfter.spread === true && Math.abs(memAfter.lineHeight - 2) < 0.01;
              await __gaiaDebug.setTheme('light');
              if (__gaiaDebug.getSpreadMode()) await __gaiaDebug.setMode('single');
              await __gaiaDebug.addBookmark();
              await __gaiaDebug.addToLibrary({ path: fixture, format: 'epub', title: 'fixture' });
              const libAfterAdd = __gaiaDebug.getLibraryCount();
              const shelfOrderAfterRead = __gaiaDebug.getSortedLibrary();
              const shelfProgressCount = __gaiaDebug.getShelfProgressCount();
              const shelfBookmarkBeforeRemove = __gaiaDebug.getBookmarkCount();
              await __gaiaDebug.removeFromShelf({ path: fixture });
              const libAfterRemove = __gaiaDebug.getLibraryCount();
              const bookmarkCountAfterShelfRemove = __gaiaDebug.getBookmarkCount();
              const progressCountAfterShelfRemove = __gaiaDebug.getProgressKeys().length;
              await __gaiaDebug.addToLibrary({ path: fixture, format: 'epub', title: 'fixture' });
              await __gaiaDebug.addToLibrary({ path: '/fake/book2.epub', format: 'epub', title: 'fake2' });
              const libAfterBatchAdd = __gaiaDebug.getLibraryCount();
              await __gaiaDebug.addBookmark();
              const bookmarkBeforeBatch = __gaiaDebug.getBookmarkCount();
              await __gaiaDebug.selectBook(fixture);
              await __gaiaDebug.selectBook('/fake/book2.epub');
              const selectedCount = __gaiaDebug.getSelectedCount();
              await __gaiaDebug.batchRemoveSelected();
              const libAfterBatchRemove = __gaiaDebug.getLibraryCount();
              const bookmarkCountAfterBatchRemove = __gaiaDebug.getBookmarkCount();
              const progressCountAfterBatchRemove = __gaiaDebug.getProgressKeys().length;
              await __gaiaDebug.backToLibrary();
              await new Promise((r) => setTimeout(r, 200));
              const fxOnLibrary = __gaiaDebug.isFxActive();
              __gaiaDebug.burst(150, 150);
              await new Promise((r) => setTimeout(r, 50));
              const particleCountLibrary = __gaiaDebug.getParticleCount();
              console.log('DEBUG_VIEW', viewAfterSplash, splashHidden, drawerOpen, drawerClosed, epSize.w, epSize.h);
              console.log('DEBUG_FX', fxOnHome, particleCount, fxInReader, fxOnLibrary, particleCountLibrary, trailCount, trailLoopRunning, diamondCount, diamondCount);
              console.log('DEBUG_NIGHT', nightBefore, nightAfter, readerDark, darkInjected, eyeTheme, readerEye, fontInjected, pageTurnAnimationReady);
              console.log('DEBUG_REOPEN', reopenStatus, reopenPct, memOk, shelfOrderAfterRead, shelfProgressCount);
              console.log('DEBUG_SPREAD', spreadBefore, spreadAfter, epSizeAfterSpread.w);
              console.log('DEBUG_PROGRESS', pctBefore, pctAfter);
              console.log('DEBUG_LOC', locBefore, locAfter);
              console.log('DEBUG_BOOKMARK', countAfterAdd, countAfterRemove);
              console.log('DEBUG_PANELS', bookmarksOpen, bookmarksClosed, tocOpen, tocClosed);
              console.log('DEBUG_SHELF', libAfterAdd, libAfterRemove, shelfBookmarkBeforeRemove, bookmarkCountAfterShelfRemove, progressCountAfterShelfRemove);
              console.log('DEBUG_BATCH', libAfterBatchAdd, bookmarkBeforeBatch, selectedCount, libAfterBatchRemove, bookmarkCountAfterBatchRemove, progressCountAfterBatchRemove);
              return JSON.stringify({ viewAfterSplash, splashHidden, importChooserReady, importChooserClosed, importSucceeded, importRecovered: importResult.recovered, bookSearchRuntimeReady, epubSearchWindowResizeReady, epubSearchSpreadAligned, searchSurvivedEdgeToc, bookSearchShortcutState, bookSearchRunState, bookSearchActivatedState, epubLayoutBeforeSearch, epubLayoutWithSearch, epubLayoutAfterWindowResize, epubLayoutAfterSearchJump, epubLayoutAfterSearch, petReadingTimerSurvivesIframeFocus, aiUiReady, aiChatInputEditable, aiChatInputTopId: aiChatInputTopElement && aiChatInputTopElement.id, aiChatInserted, aiCenterOpened, aiCenterLayout, aiModelPresets, aiModelMenuScrollable, aiCenterReturned, aiPanelOpened, aiAppearanceCompact, aiSummaryPromptReady, selectionAiTools, highlightSaved, highlightPanelOpen, highlightCardLocated, selectionPrepared, noteEditorOpen: noteEditorState.open, noteEditorQuote: noteEditorState.quote, noteEditorSaved, notePanelOpen, noteCardLocated, drawerOpen, drawerClosed, searchSettingsReady, spreadGapControlReady, readingThemeControlsReady, bgmAvoidsSettings, readerActionsAvoidSettings, bgmSettingsState, bgmSettingsRestored, bgmSettingsOpeningAnimation, bgmSettingsOpeningFromOriginal, bgmSettingsClosingAnimation, epW: epSize.w, epH: epSize.h, spreadBefore, spreadAfter, spreadGapBefore, spreadGapAfter, activeSpreadGap, spreadGapApplied, spreadGapLocationKept, epW2: epSizeAfterSpread.w, fxOnHome, particleCount, fxInReader, nightBefore, nightAfter, readerDark, darkInjected, eyeTheme, readerEye, fontInjected, pageTurnAnimationReady, reopenPct, reopenStatus, memOk, shelfOrderAfterRead, shelfProgressCount, fxOnLibrary, particleCountLibrary, trailCount, trailLoopRunning, diamondCount, pctBefore, pctAfter, locBefore, locAfter, progressWidth, wheelsAfterNav, bgmCapsule, bgmInTopbar, aliceQuickActionsReady, progressVisible, bgmTrackBefore, bgmTrackAfter, bgmVolumeOk, bmChapter, bmPercent, settingsOpenBeforeBookmark, bookmarkActionClosedImmediately, bookmarkActionOpenedImmediately, bookmarkActionSaved, countAfterAdd, countAfterRemove, bookmarksOpen, bookmarksClosed, tocOpen, tocClosed, tocWithEntriesHasNoEmptyMessage, tocButtonReady, bottomControlsClearContent, tocHoverOpened, tocHoverStayed, tocHoverClosed, edgeTocDisabledSetting, edgeTocDisabledBlocksHover, edgeTocDisabledKeepsManual, edgeTocReenabled, firstTocHref, firstTocTarget, expectedTocOrdinal, tocLocationIndex, tocAfterOrdinal, epubTocJumpWorked, libAfterAdd, libAfterRemove, shelfBookmarkBeforeRemove, bookmarkCountAfterShelfRemove, progressCountAfterShelfRemove, libAfterBatchAdd, bookmarkBeforeBatch, selectedCount, libAfterBatchRemove, bookmarkCountAfterBatchRemove, progressCountAfterBatchRemove });
            } catch (e) {
              console.error('DEBUG_OPEN_ERROR', e && (e.stack || e.message || String(e)));
              return 'ERROR';
            }
          })()`;
          const status = await mainWindow.webContents.executeJavaScript(script);
          console.log('DEBUG_STATUS:', status);
          try {
            const parsed = JSON.parse(status);
            debugOk =
              parsed.viewAfterSplash === 'home' &&
              parsed.splashHidden === true &&
              parsed.importChooserReady === true &&
              parsed.importChooserClosed === true &&
              parsed.importSucceeded === true &&
              parsed.bookSearchRuntimeReady === true &&
              parsed.petReadingTimerSurvivesIframeFocus === true &&
              parsed.aiUiReady === true &&
              parsed.highlightSaved === true &&
              parsed.highlightPanelOpen === true &&
              parsed.highlightCardLocated === true &&
              parsed.selectionPrepared === true &&
              parsed.noteEditorOpen === true &&
              parsed.noteEditorQuote === '烟雾测试摘录' &&
              parsed.noteEditorSaved === true &&
              parsed.notePanelOpen === true &&
              parsed.noteCardLocated === true &&
              parsed.drawerOpen === true &&
              parsed.drawerClosed === true &&
              parsed.searchSettingsReady === true &&
              parsed.readingThemeControlsReady === true &&
              parsed.bgmAvoidsSettings === true &&
              parsed.readerActionsAvoidSettings === true &&
              parsed.bgmSettingsState === true &&
              parsed.bgmSettingsRestored === true &&
              parsed.bgmSettingsOpeningAnimation === true &&
              parsed.bgmSettingsOpeningFromOriginal === true &&
              parsed.bgmSettingsClosingAnimation === true &&
              parsed.epW > 0 &&
              parsed.epH > 0 &&
              parsed.spreadBefore === false &&
              parsed.spreadAfter === true &&
              parsed.spreadGapControlReady === true &&
              parsed.spreadGapApplied === true &&
              parsed.spreadGapLocationKept === true &&
              parsed.epW2 > 0 &&
              parsed.fxOnHome === true &&
              parsed.particleCount > 0 &&
              parsed.fxInReader === false &&
              parsed.nightBefore === false &&
              parsed.nightAfter === true &&
              parsed.readerDark === true &&
              parsed.darkInjected === true &&
              parsed.eyeTheme === true &&
              parsed.readerEye === true &&
              parsed.fontInjected === true &&
              parsed.fxOnLibrary === true &&
              parsed.particleCountLibrary > 0 &&
              parsed.trailCount > 0 &&
              parsed.trailLoopRunning === true &&
              parsed.diamondCount > 0 &&
              parsed.locBefore !== parsed.locAfter &&
              parsed.pctAfter != null &&
              parsed.progressWidth !== '' &&
              parseFloat(parsed.progressWidth) > 0 && parsed.wheelsAfterNav >= 1 &&
              parsed.pageTurnAnimationReady === true &&
              parsed.reopenPct > 0 &&
              parsed.memOk === true &&
              parsed.shelfOrderAfterRead[0] === DEBUG_OPEN_PATH &&
              parsed.shelfProgressCount >= 1 &&
              parsed.settingsOpenBeforeBookmark === true &&
              parsed.bookmarkActionClosedImmediately === true &&
              parsed.bookmarkActionOpenedImmediately === true &&
              parsed.bookmarkActionSaved === true &&
              parsed.countAfterAdd === 1 &&
              parsed.bgmCapsule === true &&
              parsed.bgmInTopbar === true &&
              parsed.aliceQuickActionsReady === true &&
              parsed.progressVisible === true &&
              parsed.bgmTrackAfter !== parsed.bgmTrackBefore &&
              parsed.bgmVolumeOk === true &&
              parsed.bmChapter.length > 0 &&
              typeof parsed.bmPercent === 'number' && parsed.bmPercent >= 0 &&
              parsed.countAfterRemove === 0 &&
              parsed.bookmarksOpen === true &&
              parsed.bookmarksClosed === true &&
              parsed.tocOpen === true &&
              parsed.tocClosed === true &&
              parsed.tocWithEntriesHasNoEmptyMessage === true &&
              parsed.tocButtonReady === true &&
              parsed.bottomControlsClearContent === true &&
              parsed.tocHoverOpened === true &&
              parsed.tocHoverStayed === true &&
              parsed.tocHoverClosed === true &&
              parsed.edgeTocDisabledSetting === true &&
              parsed.edgeTocDisabledBlocksHover === true &&
              parsed.edgeTocDisabledKeepsManual === true &&
              parsed.edgeTocReenabled === true &&
              parsed.epubTocJumpWorked === true &&
              parsed.libAfterAdd === 1 &&
              parsed.libAfterRemove === 0 &&
              parsed.shelfBookmarkBeforeRemove === 1 &&
              parsed.bookmarkCountAfterShelfRemove === 0 &&
              parsed.progressCountAfterShelfRemove === 0 &&
              parsed.libAfterBatchAdd === 2 &&
              parsed.bookmarkBeforeBatch === 1 &&
              parsed.selectedCount === 2 &&
              parsed.libAfterBatchRemove === 0 &&
              parsed.bookmarkCountAfterBatchRemove === 0 &&
              parsed.progressCountAfterBatchRemove === 0;
            if (!debugOk) console.error('DEBUG_CHECKS_FAILED:', JSON.stringify(parsed));
          } catch (parseErr) {
            debugOk = false;
            console.error('DEBUG_RESULT_UNPARSEABLE:', parseErr && parseErr.message, 'len=' + status.length, status);
          }
          }
        }
        if (!DEBUG_OPEN_PATH) {
          const petStatus = await mainWindow.webContents.executeJavaScript(`(async () => {
            await __gaiaDebug.waitHome();
            await GaiaPet.whenReady();
            GaiaPet.openConsole();
            const panel = document.querySelector('.gaia-pet-console');
            const emotionButtons = panel ? panel.querySelectorAll('[data-emotion]').length : 0;
            const actionButtons = panel ? panel.querySelectorAll('[data-action]').length : 0;
            const careToggle = panel && panel.querySelector('[data-reading-care-toggle]');
            const careSelect = panel && panel.querySelector('[data-reading-care-interval]');
            const careStatus = panel && panel.querySelector('.gaia-pet-console-care-status');
            const careTest = panel && panel.querySelector('[data-reading-care-test]');
            const readingCareControls = !!careToggle && !!careSelect && !!careStatus && !!careTest;
            const panelVisible = !!panel && !panel.hidden && panel.offsetWidth > 0 && panel.offsetHeight > 0;
            const rect = panel ? panel.getBoundingClientRect() : null;
            const panelInViewport = !!rect && rect.left >= 0 && rect.top >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight;
            const panelStyle = panel && getComputedStyle(panel);
            const panelCompact = !!rect && Math.round(rect.width) === 240 && rect.height <= 420;
            panel.scrollTop = panel.scrollHeight;
            const panelScrollable = panel.scrollHeight > panel.clientHeight && panel.scrollTop > 0 && panelStyle.overflowY === 'auto';
            panel.scrollTop = 0;
            const stickyConsoleTop = getComputedStyle(panel.querySelector('.gaia-pet-console-top')).position === 'sticky';
            let panelWheelBubbled = false;
            const detectPanelWheel = () => { panelWheelBubbled = true; };
            document.addEventListener('wheel', detectPanelWheel);
            panel.dispatchEvent(new WheelEvent('wheel', { deltaY: 100, bubbles: true }));
            document.removeEventListener('wheel', detectPanelWheel);
            const panelWheelIsolated = !panelWheelBubbled;
            // FPS 采样与阅读计时都以“窗口处于焦点”为前提；操作系统不一定把刚启动的冒烟窗口设为前台，
            // 这里用现有的测试钩子固定为已聚焦，让结果不取决于当时哪个应用在前台。
            GaiaPet.setWindowFocusedForTest(true);
            const fpsLabel = document.querySelector('.gaia-pet-fps');
            const fpsToggle = panel.querySelector('[data-fps-toggle]');
            fpsToggle.checked = false;
            fpsToggle.dispatchEvent(new Event('change', { bubbles: true }));
            const fpsToggleHides = fpsLabel.hidden && document.getElementById('gaia-pet').classList.contains('fps-hidden');
            fpsToggle.checked = true;
            fpsToggle.dispatchEvent(new Event('change', { bubbles: true }));
            await new Promise((resolve) => setTimeout(resolve, 1300));
            const reportedDisplayFrequency = await window.api.displayFrequency();
            const fpsSegments = fpsLabel.textContent.split(' / ');
            const fpsMeasured = !fpsLabel.hidden && fpsSegments.length === 2 && /^FPS [0-9]+$/.test(fpsSegments[0]) && /^[0-9]+Hz$/.test(fpsSegments[1]) && ['good', 'warn', 'bad'].includes(fpsLabel.dataset.level);
            const fpsTargetMatchesDisplay = Number.isFinite(reportedDisplayFrequency) && fpsLabel.textContent.endsWith('/ ' + Math.round(reportedDisplayFrequency) + 'Hz');
            const petBodyLayer = document.querySelector('.gaia-pet-halfbody');
            const petHeadLayer = document.querySelector('.gaia-pet-head');
            const petHeadRig = document.querySelector('.gaia-pet-head-rig');
            const blinkFace = document.querySelector('.gaia-pet-blink-face');
            const layeredPet = !!petBodyLayer && petBodyLayer.src.endsWith('/parts/body.png') && !!petHeadLayer && petHeadLayer.src.endsWith('/parts/head.png') && !!petHeadRig && petHeadRig.offsetHeight > 0;
            if (petBodyLayer && (!petBodyLayer.complete || !petBodyLayer.naturalWidth)) {
              await new Promise((resolve) => {
                petBodyLayer.addEventListener('load', resolve, { once: true });
                petBodyLayer.addEventListener('error', resolve, { once: true });
              });
            }
            let headCutoutClean = false;
            if (petBodyLayer && petBodyLayer.naturalWidth) {
              const cutoutCanvas = document.createElement('canvas');
              cutoutCanvas.width = petBodyLayer.naturalWidth;
              cutoutCanvas.height = petBodyLayer.naturalHeight;
              const cutoutContext = cutoutCanvas.getContext('2d', { willReadFrequently: true });
              cutoutContext.drawImage(petBodyLayer, 0, 0);
              const cutoutPixels = cutoutContext.getImageData(88, 0, 180, 223).data;
              headCutoutClean = true;
              for (let i = 3; i < cutoutPixels.length; i += 4) {
                if (cutoutPixels[i] !== 0) { headCutoutClean = false; break; }
              }
            }
            const oldLidRemoved = !document.querySelector('.gaia-pet-lid');
            const petRoot = document.getElementById('gaia-pet');
            const petTarget = petRoot.querySelector('.gaia-pet-hitbox');
            petRoot.style.pointerEvents = 'none';
            petTarget.style.pointerEvents = 'none';
            careTest.click();
            const careTestBubble = document.querySelector('.gaia-pet-bubble');
            const immediateCareTest = careTestBubble.classList.contains('show') && GaiaPetShared.LINES.readingCare.includes(careTestBubble.textContent);
            GaiaPet.setView('reader');
            careSelect.value = '60000';
            careSelect.dispatchEvent(new Event('change', { bubbles: true }));
            const readingDateNow = Date.now;
            Date.now = () => readingDateNow() + 30000;
            await new Promise((resolve) => setTimeout(resolve, 600));
            const readingTimerAdvanced = careStatus.textContent.includes('00:30 / 01:00');
            GaiaPet.setWindowFocusedForTest(false);
            const readingTimerResetOnBlur = careStatus.textContent.includes('00:00 / 01:00');
            const fpsUnavailableOnBlur = fpsLabel.textContent.startsWith('FPS -- / ') && fpsLabel.dataset.level === 'idle';
            GaiaPet.setWindowFocusedForTest(true);
            Date.now = readingDateNow;
            GaiaPet.setView('home');
            const readingTimerResetOnLeave = careStatus.textContent.includes('未在阅读');
            GaiaPet.runEmotion('sleeping');
            GaiaPet.setView('reader');
            Date.now = () => readingDateNow() + 61000;
            await new Promise((resolve) => setTimeout(resolve, 600));
            const readingCareReminderTriggered = careTestBubble.classList.contains('show') &&
              GaiaPetShared.LINES.readingCare.includes(careTestBubble.textContent) &&
              careStatus.textContent.includes('00:00 / 01:00');
            Date.now = readingDateNow;
            GaiaPet.setView('home');
            GaiaPet.runEmotion('idle');
            const originalDateNow = Date.now;
            Date.now = () => originalDateNow() + 26000;
            await new Promise((resolve) => setTimeout(resolve, 600));
            const autoRestWhileConsoleOpen = !panel.hidden && GaiaPet.getBrain().state === 'sleepy' && petHeadRig.classList.contains('performance-drowse');
            Date.now = () => originalDateNow() + 36000;
            await new Promise((resolve) => setTimeout(resolve, 600));
            const autoSleepWhileConsoleOpen = !panel.hidden && GaiaPet.getBrain().state === 'sleeping';
            Date.now = originalDateNow;
            GaiaPet.runEmotion('idle');
            GaiaPet.runEmotion('sleeping');
            const sleeping = GaiaPet.getBrain().state === 'sleeping';
            const sleepExpression = document.querySelector('.gaia-pet-face').dataset.exp;
            const sleepAnimation = document.querySelector('.gaia-pet-body').classList.contains('sleeping');
            const sleepHeadPose = petHeadRig.classList.contains('sleeping');
            const zzzVisible = !document.querySelector('.gaia-pet-zzz').hidden;
            petTarget.dispatchEvent(new PointerEvent('pointerenter', { clientX: 0, clientY: 0 }));
            const hoverKeepsSleeping = GaiaPet.getBrain().state === 'sleeping';
            petTarget.dispatchEvent(new PointerEvent('pointerleave', { clientX: 0, clientY: 0 }));
            const opacitySelect = Array.from(panel.querySelectorAll('.gaia-pet-console-select-row'))
              .find((row) => row.firstElementChild && row.firstElementChild.textContent === '透明度').querySelector('select');
            opacitySelect.value = '0.4';
            opacitySelect.dispatchEvent(new Event('change', { bubbles: true }));
            const translucentBeforeHover = Number(petRoot.style.opacity) === 0.4;
            petTarget.dispatchEvent(new PointerEvent('pointerenter', { clientX: 0, clientY: 0 }));
            const translucentHoverWakes = GaiaPet.getBrain().state === 'wake' && Number(petRoot.style.opacity) === 1 && document.querySelector('.gaia-pet-zzz').hidden;
            petTarget.dispatchEvent(new PointerEvent('pointerleave', { clientX: 0, clientY: 0 }));
            const translucentLeaveRestores = Number(petRoot.style.opacity) === 0.4 && GaiaPet.getBrain().state !== 'sleeping';
            opacitySelect.value = '1';
            opacitySelect.dispatchEvent(new Event('change', { bubbles: true }));
            GaiaPet.runEmotion('sleeping');
            petTarget.dispatchEvent(new MouseEvent('click', { clientX: 0, clientY: 0 }));
            const firstClickOnlyWakes = GaiaPet.getBrain().state === 'wake';
            GaiaPet.runEmotion('wake');
            await new Promise((resolve) => setTimeout(resolve, 30));
            const awake = GaiaPet.getBrain().state === 'wake';
            const wakePerformance = petHeadRig.classList.contains('performance-wake');
            const sleepAnimationCleared = !document.querySelector('.gaia-pet-body').classList.contains('sleeping');
            const zzzHidden = document.querySelector('.gaia-pet-zzz').hidden;
            await new Promise((resolve) => setTimeout(resolve, 900));
            const actionBeforeState = GaiaPet.getBrain().state;
            const actionBeforeExpression = document.querySelector('.gaia-pet-face').dataset.exp;
            GaiaPet.runAction('tilt');
            const actionStarted = petHeadRig.classList.contains('performance-tilt') && document.querySelector('.gaia-pet-face').dataset.exp === '倾听';
            await new Promise((resolve) => setTimeout(resolve, 1160));
            const bodyAfterAction = document.querySelector('.gaia-pet-body');
            const actionCleared = !petHeadRig.classList.contains('performance-tilt') && !bodyAfterAction.classList.contains('no-breathe');
            const breathingRestored = getComputedStyle(bodyAfterAction).animationName === 'pet-breathe';
            const actionStateRestored = GaiaPet.getBrain().state === actionBeforeState && document.querySelector('.gaia-pet-face').dataset.exp === actionBeforeExpression;
            const interruptBaseExpression = document.querySelector('.gaia-pet-face').dataset.exp;
            GaiaPet.runAction('yawn');
            await new Promise((resolve) => setTimeout(resolve, 1230));
            const yawnClosedBeforeInterrupt = petHeadRig.classList.contains('performance-yawn') && document.querySelector('.gaia-pet-face').dataset.exp === '安心';
            GaiaPet.runAction('blink');
            const blinkInterruptedYawn = !petHeadRig.classList.contains('performance-yawn') &&
              !bodyAfterAction.classList.contains('no-breathe') &&
              blinkFace.classList.contains('blink') &&
              document.querySelector('.gaia-pet-face').dataset.exp === interruptBaseExpression;
            const blinkEnd = new Event('animationend');
            Object.defineProperty(blinkEnd, 'animationName', { value: 'pet-eye-sprite-blink' });
            blinkFace.dispatchEvent(blinkEnd);
            const interruptedBlinkCleaned = !blinkFace.classList.contains('blink') && document.querySelector('.gaia-pet-face').dataset.exp === interruptBaseExpression;
            GaiaPet.runAction('yawn');
            await new Promise((resolve) => setTimeout(resolve, 340));
            const yawnHeadActive = petHeadRig.classList.contains('performance-yawn');
            const yawnBodyAnimation = getComputedStyle(bodyAfterAction).animationName;
            const yawnExpression = document.querySelector('.gaia-pet-face').dataset.exp;
            const yawnStarted = yawnHeadActive && yawnBodyAnimation === 'pet-body-yawn' && yawnExpression === '打哈欠';
            const yawnBubble = document.querySelector('.gaia-pet-bubble');
            const yawnTextVisible = yawnBubble.classList.contains('show') && yawnBubble.textContent.length > 0;
            await new Promise((resolve) => setTimeout(resolve, 1420));
            const yawnCleared = !petHeadRig.classList.contains('performance-yawn') && !bodyAfterAction.classList.contains('no-breathe');
            GaiaPet.runEmotion('sleepy');
            await new Promise((resolve) => setTimeout(resolve, 800));
            const drowseStarted = petHeadRig.classList.contains('performance-drowse') &&
              getComputedStyle(bodyAfterAction).animationName === 'pet-body-drowse' &&
              document.querySelector('.gaia-pet-face').dataset.exp === '安心';
            GaiaPet.runAction('blink');
            const blinkInterruptedDrowse = !petHeadRig.classList.contains('performance-drowse') &&
              !bodyAfterAction.classList.contains('no-breathe') &&
              blinkFace.classList.contains('blink') &&
              document.querySelector('.gaia-pet-face').dataset.exp === '眼睛微张';
            blinkFace.dispatchEvent(blinkEnd);
            GaiaPet.runEmotion('sleepy');
            await new Promise((resolve) => setTimeout(resolve, 2260));
            const drowseCleared = !petHeadRig.classList.contains('performance-drowse') &&
              !bodyAfterAction.classList.contains('no-breathe') &&
              document.querySelector('.gaia-pet-face').dataset.exp === '眼睛微张';
            GaiaPet.runEmotion('angry');
            const angryPerformanceStarted = petHeadRig.classList.contains('performance-angry') && document.querySelector('.gaia-pet-face').dataset.exp === '冷脸';
            await new Promise((resolve) => setTimeout(resolve, 230));
            const angryExpressionMatched = document.querySelector('.gaia-pet-face').dataset.exp === '生气';
            await new Promise((resolve) => setTimeout(resolve, 650));
            const angryPerformanceCleared = !petHeadRig.classList.contains('performance-angry');
            GaiaPet.runAction('blink');
            const spriteBlinkStarted = !!blinkFace && blinkFace.classList.contains('blink');
            GaiaPet.runAction('blink');
            const repeatedBlinkRestarted = blinkFace.classList.contains('blink');
            blinkFace.dispatchEvent(blinkEnd);
            const repeatedBlinkCleaned = !blinkFace.classList.contains('blink');
            GaiaPet.closeConsole();
            GaiaPet.runEmotion('idle');
            const bubbleBeforeStats = document.querySelector('.gaia-pet-bubble').textContent;
            __gaiaDebug.openReadingStats('library');
            await new Promise((resolve) => setTimeout(resolve, 80));
            const statsView = document.getElementById('stats-view');
            const statsAlice = document.getElementById('stats-alice');
            const statsViewVisible = !statsView.hidden;
            const statsUsesWholeImage = statsAlice.src.endsWith('/images/pet/stats/idle.png') && statsAlice.naturalWidth === 356 && statsAlice.naturalHeight === 647;
            const statsAliceRect = statsAlice.getBoundingClientRect();
            const statsRingRect = document.getElementById('stats-ring').getBoundingClientRect();
            const statsAliceVisible = statsAliceRect.width > 0 && statsAliceRect.height > 0;
            const statsAliceSizeBefore = {
              width: parseFloat(getComputedStyle(statsAlice).width),
              height: parseFloat(getComputedStyle(statsAlice).height),
            };
            const statsLayoutOverlap = Math.max(0, Math.min(statsAliceRect.right, statsRingRect.right) - Math.max(statsAliceRect.left, statsRingRect.left)) <= 28;
            const statsPetHidden = petRoot.hidden;
            const statsBreathing = statsAlice.classList.contains('stats-alice') &&
              !['stats-alice-perk', 'stats-alice-yawn', 'stats-alice-sleep', 'stats-alice-wake'].some((name) => statsAlice.classList.contains(name));
            statsAlice.dispatchEvent(new PointerEvent('pointerenter'));
            const statsHoverInteractive = statsAlice.classList.contains('stats-alice-perk');
            statsAlice.click();
            const statsBlinkStarted = statsAlice.src.endsWith('/images/pet/stats/blink.png');
            await new Promise((resolve) => setTimeout(resolve, 210));
            statsAlice.click();
            const statsYawnStarted = statsAlice.classList.contains('stats-alice-yawn') && statsAlice.src.endsWith('/images/pet/stats/drowsy.png');
            await new Promise((resolve) => setTimeout(resolve, 310));
            const statsYawnExpression = statsAlice.src.endsWith('/images/pet/stats/yawn.png');
            await new Promise((resolve) => setTimeout(resolve, 1320));
            statsAlice.click();
            const statsSleepStarted = statsAlice.classList.contains('stats-alice-sleep') && !document.getElementById('stats-alice-zzz').hidden && statsAlice.src.endsWith('/images/pet/stats/blink.png');
            statsAlice.click();
            const statsWakeStarted = statsAlice.classList.contains('stats-alice-wake') && document.getElementById('stats-alice-zzz').hidden;
            const statsAliceSizeAfter = {
              width: parseFloat(getComputedStyle(statsAlice).width),
              height: parseFloat(getComputedStyle(statsAlice).height),
            };
            const statsAliceSizeStable = statsAliceSizeBefore.width > 0 && statsAliceSizeBefore.height > 0 &&
              Math.abs(statsAliceSizeBefore.width / statsAliceSizeBefore.height - 356 / 647) < .01 &&
              Math.abs(statsAliceSizeAfter.width - statsAliceSizeBefore.width) < 1 &&
              Math.abs(statsAliceSizeAfter.height - statsAliceSizeBefore.height) < 1;
            const dragEvent = new Event('dragstart', { cancelable: true });
            statsAlice.dispatchEvent(dragEvent);
            const statsDragDisabled = statsAlice.draggable === false && dragEvent.defaultPrevented;
            const statsHasNoDialogue = document.querySelector('.gaia-pet-bubble').textContent === bubbleBeforeStats;
            __gaiaDebug.closeReadingStats();
            await new Promise((resolve) => setTimeout(resolve, 80));
            const statsPetRestored = !petRoot.hidden;
            return { panelVisible, panelInViewport, panelCompact, panelScrollable, stickyConsoleTop, panelWheelIsolated, fpsToggleHides, fpsMeasured, fpsTargetMatchesDisplay, fpsUnavailableOnBlur, emotionButtons, actionButtons, readingCareControls, immediateCareTest, readingTimerAdvanced, readingTimerResetOnBlur, readingTimerResetOnLeave, readingCareReminderTriggered, layeredPet, headCutoutClean, oldLidRemoved, autoRestWhileConsoleOpen, autoSleepWhileConsoleOpen, sleeping, sleepExpression, sleepAnimation, sleepHeadPose, zzzVisible, hoverKeepsSleeping, translucentBeforeHover, translucentHoverWakes, translucentLeaveRestores, firstClickOnlyWakes, awake, wakePerformance, sleepAnimationCleared, zzzHidden, actionStarted, actionCleared, actionStateRestored, breathingRestored, yawnClosedBeforeInterrupt, blinkInterruptedYawn, interruptedBlinkCleaned, yawnStarted, yawnHeadActive, yawnBodyAnimation, yawnExpression, yawnTextVisible, yawnCleared, drowseStarted, blinkInterruptedDrowse, drowseCleared, angryPerformanceStarted, angryExpressionMatched, angryPerformanceCleared, spriteBlinkStarted, repeatedBlinkRestarted, repeatedBlinkCleaned, statsViewVisible, statsUsesWholeImage, statsAliceVisible, statsAliceSizeStable, statsLayoutOverlap, statsPetHidden, statsBreathing, statsHoverInteractive, statsDragDisabled, statsBlinkStarted, statsYawnStarted, statsYawnExpression, statsSleepStarted, statsWakeStarted, statsHasNoDialogue, statsPetRestored };
          })()`);
          debugOk =
            petStatus.panelVisible === true &&
            petStatus.panelInViewport === true &&
            petStatus.panelCompact === true &&
            petStatus.panelScrollable === true &&
            petStatus.stickyConsoleTop === true &&
            petStatus.panelWheelIsolated === true &&
            petStatus.fpsToggleHides === true &&
            petStatus.fpsMeasured === true &&
            petStatus.fpsTargetMatchesDisplay === true &&
            petStatus.fpsUnavailableOnBlur === true &&
            petStatus.emotionButtons === 8 &&
            petStatus.actionButtons === 3 &&
            petStatus.readingCareControls === true &&
            petStatus.immediateCareTest === true &&
            petStatus.readingTimerAdvanced === true &&
            petStatus.readingTimerResetOnBlur === true &&
            petStatus.readingTimerResetOnLeave === true &&
            petStatus.readingCareReminderTriggered === true &&
            petStatus.layeredPet === true &&
            petStatus.headCutoutClean === true &&
            petStatus.oldLidRemoved === true &&
            petStatus.autoRestWhileConsoleOpen === true &&
            petStatus.autoSleepWhileConsoleOpen === true &&
            petStatus.sleeping === true &&
            petStatus.sleepExpression === '安心' &&
            petStatus.sleepAnimation === true &&
            petStatus.sleepHeadPose === true &&
            petStatus.zzzVisible === true &&
            petStatus.hoverKeepsSleeping === true &&
            petStatus.translucentBeforeHover === true &&
            petStatus.translucentHoverWakes === true &&
            petStatus.translucentLeaveRestores === true &&
            petStatus.firstClickOnlyWakes === true &&
            petStatus.awake === true &&
            petStatus.wakePerformance === true &&
            petStatus.sleepAnimationCleared === true &&
            petStatus.zzzHidden === true &&
            petStatus.actionStarted === true &&
            petStatus.actionCleared === true &&
            petStatus.actionStateRestored === true &&
            petStatus.breathingRestored === true &&
            petStatus.yawnClosedBeforeInterrupt === true &&
            petStatus.blinkInterruptedYawn === true &&
            petStatus.interruptedBlinkCleaned === true &&
            petStatus.yawnStarted === true &&
            petStatus.yawnTextVisible === true &&
            petStatus.yawnCleared === true &&
            petStatus.drowseStarted === true &&
            petStatus.blinkInterruptedDrowse === true &&
            petStatus.drowseCleared === true &&
            petStatus.angryPerformanceStarted === true &&
            petStatus.angryExpressionMatched === true &&
            petStatus.angryPerformanceCleared === true &&
            petStatus.spriteBlinkStarted === true &&
            petStatus.repeatedBlinkRestarted === true &&
            petStatus.repeatedBlinkCleaned === true &&
            petStatus.statsViewVisible === true &&
            petStatus.statsUsesWholeImage === true &&
            petStatus.statsAliceVisible === true &&
            petStatus.statsAliceSizeStable === true &&
            petStatus.statsLayoutOverlap === true &&
            petStatus.statsPetHidden === true &&
            petStatus.statsBreathing === true &&
            petStatus.statsHoverInteractive === true &&
            petStatus.statsDragDisabled === true &&
            petStatus.statsBlinkStarted === true &&
            petStatus.statsYawnStarted === true &&
            petStatus.statsYawnExpression === true &&
            petStatus.statsSleepStarted === true &&
            petStatus.statsWakeStarted === true &&
            petStatus.statsHasNoDialogue === true &&
            petStatus.statsPetRestored === true;
          if (!debugOk) console.error('PET_SMOKE_CHECKS_FAILED:', JSON.stringify(petStatus));
        }
        const errors = messages.filter((m) => m.level >= 3);
        if (errors.length || !debugOk) {
          if (errors.length) console.error('SMOKE_ERRORS:', JSON.stringify(errors.map((e) => e.message)));
          app.exit(1);
        } else {
          console.log('SMOKE_OK');
          app.exit(0);
        }
      } catch (err) {
        console.error('SMOKE_HARNESS_ERROR:', err);
        app.exit(1);
      }
    });
  }

  if (SHOT_DIR) {
    mainWindow.webContents.once('did-finish-load', async () => {
      try {
        fs.mkdirSync(SHOT_DIR, { recursive: true });
        const capture = async (name) => {
          const image = await mainWindow.webContents.capturePage();
          fs.writeFileSync(path.join(SHOT_DIR, name), image.toPNG());
          console.log('SHOT_SAVED', name);
        };
        const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        await wait(700);
        await capture('splash.png');
        await mainWindow.webContents.executeJavaScript('window.__gaiaDebug.waitHome()');
        await wait(1700);
        await capture('home.png');
        await mainWindow.webContents.executeJavaScript(`(() => {
          const pet = document.getElementById('gaia-pet');
          const rect = pet.getBoundingClientRect();
          pet.style.left = Math.round(innerWidth - rect.width - 48) + 'px';
          pet.style.top = Math.round(Math.max(72, innerHeight * 0.34)) + 'px';
          GaiaPet.openConsole();
        })()`);
        await wait(450);
        await capture('pet_console.png');
        await mainWindow.webContents.executeJavaScript('GaiaPet.closeConsole()');
        await mainWindow.webContents.executeJavaScript("GaiaPet.runEmotion('sleeping')");
        await wait(100);
        await mainWindow.webContents.executeJavaScript("GaiaPet.runEmotion('wake')");
        await wait(390);
        await capture('pet_wake_peak.png');
        await wait(550);
        await mainWindow.webContents.executeJavaScript("GaiaPet.runAction('tilt')");
        await wait(260);
        await capture('pet_tilt_early.png');
        await wait(260);
        await capture('pet_tilt_peak.png');
        await wait(390);
        await capture('pet_tilt_return.png');
        await wait(270);
        await mainWindow.webContents.executeJavaScript("GaiaPet.runAction('yawn')");
        await wait(260);
        await capture('pet_yawn_early.png');
        await wait(420);
        await capture('pet_yawn_peak.png');
        await wait(500);
        await capture('pet_yawn_return.png');
        await wait(560);
        await mainWindow.webContents.executeJavaScript("GaiaPet.runEmotion('sleepy')");
        await wait(260);
        await capture('pet_drowse_early.png');
        await wait(600);
        await capture('pet_drowse_peak.png');
        await wait(850);
        await capture('pet_drowse_return.png');
        await wait(550);
        await mainWindow.webContents.executeJavaScript("__gaiaDebug.showView('library')");
        await wait(900);
        await capture('bookshelf.png');
        await mainWindow.webContents.executeJavaScript("__gaiaDebug.openReadingStats('library')");
        await wait(500);
        await capture('reading_stats.png');
        await mainWindow.webContents.executeJavaScript("document.getElementById('stats-alice').click()");
        await wait(70);
        await capture('reading_stats_blink.png');
        await wait(160);
        await mainWindow.webContents.executeJavaScript("document.getElementById('stats-alice').click()");
        await wait(340);
        await capture('reading_stats_yawn.png');
        await wait(1280);
        await mainWindow.webContents.executeJavaScript("document.getElementById('stats-alice').click()");
        await wait(260);
        await capture('reading_stats_sleep.png');
        await mainWindow.webContents.executeJavaScript("document.getElementById('stats-alice').click()");
        await wait(520);
        await mainWindow.webContents.executeJavaScript("__gaiaDebug.setTheme('eye')");
        await wait(350);
        await capture('reading_stats_eye.png');
        await mainWindow.webContents.executeJavaScript("__gaiaDebug.setTheme('dark')");
        await wait(350);
        await capture('reading_stats_dark.png');
        await mainWindow.webContents.executeJavaScript("__gaiaDebug.closeReadingStats()");
        await mainWindow.webContents.executeJavaScript("__gaiaDebug.setTheme('day')");
        await wait(350);

        if (DEBUG_OPEN_PATH && /\.(mobi|azw3|txt)$/i.test(DEBUG_OPEN_PATH)) {
          const ext = path.extname(DEBUG_OPEN_PATH).toLowerCase().slice(1);
          await mainWindow.webContents.executeJavaScript(`__gaiaDebug.openBook(${JSON.stringify({ path: DEBUG_OPEN_PATH, format: ext, title: '阅读测试' })})`);
          await wait(3000);
          await mainWindow.webContents.executeJavaScript("__gaiaDebug.jumpToMobiChapter(10)");
          await wait(1200);
          await mainWindow.webContents.executeJavaScript("__gaiaDebug.jumpToMobiChapter(0)");
          await wait(1000);
          await mainWindow.webContents.executeJavaScript("__gaiaDebug.setMode('spread')");
          await wait(1600);
          await mainWindow.webContents.executeJavaScript("__gaiaDebug.setMode('single')");
          await mainWindow.webContents.executeJavaScript("__gaiaDebug.setTheme('dark')");
          await wait(1200);
          await capture('night_reader.png');
          console.log('SHOTS_DONE');
          app.exit(0);
          return;
        }

        const book = await mainWindow.webContents.executeJavaScript(`(async () => {
          const lib = __gaiaDebug.getLibrary();
          return lib.find((b) => b.format === 'epub') || lib[0] || null;
        })()`);
        if (!book) throw new Error('本地书架为空，无法截取阅读界面');
        await mainWindow.webContents.executeJavaScript(`__gaiaDebug.openBook(${JSON.stringify(book)})`);
        await wait(3200);
        await capture('reader.png');
        await mainWindow.webContents.executeJavaScript('__gaiaDebug.openLongestChapter()');
        await wait(2500);
        await mainWindow.webContents.executeJavaScript("__gaiaDebug.setMode('spread')");
        await wait(1600);
        await capture('spread.png');
        await mainWindow.webContents.executeJavaScript("__gaiaDebug.setTheme('dark')");
        await wait(900);
        await mainWindow.webContents.executeJavaScript("__gaiaDebug.showView('home')");
        await wait(1700);
        await capture('night_home.png');
        await mainWindow.webContents.executeJavaScript("__gaiaDebug.showView('library')");
        await wait(900);
        await capture('night_bookshelf.png');
        await mainWindow.webContents.executeJavaScript("__gaiaDebug.showView('reader')");
        await wait(1400);
        await capture('night_reader.png');
        console.log('SHOTS_DONE');
        app.exit(0);
      } catch (err) {
        console.error('SHOT_ERROR', err);
        app.exit(1);
      }
    });
  }
}

ipcMain.handle('dialog:openFiles', async () => {
  logImport('file-picker-open');
  const res = await dialog.showOpenDialog(mainWindow, {
    title: '选择电子书文件',
    filters: [{ name: '电子书', extensions: ['epub', 'pdf', 'txt', 'mobi', 'azw3'] }],
    properties: ['openFile', 'multiSelections'],
  });
  if (res.canceled) return [];
  logImport('file-picker-selected', { count: res.filePaths.length });
  return res.filePaths.filter((p) => formatOf(p));
});

ipcMain.handle('dialog:openFolder', async () => {
  logImport('folder-picker-open');
  const res = await dialog.showOpenDialog(mainWindow, {
    title: '选择电子书文件夹',
    properties: ['openDirectory'],
  });
  if (res.canceled) return [];
  const files = await scanBookFolder(res.filePaths[0], 8);
  logImport('folder-scanned', { count: files.length });
  return files;
});

ipcMain.handle('library:missing-files', async (_event, paths) => {
  const present = await Promise.all(paths.map((filePath) => bookFileStat(filePath)));
  return paths.filter((_filePath, index) => !present[index]);
});

ipcMain.handle('library:relocate-book', async (event, oldPath) => {
  try {
    const data = store.load();
    const book = data.library?.find((entry) => entry.path === oldPath);
    if (!book) throw new Error('这本书已从书架移除。');
    if (await bookFileStat(oldPath)) return { status: 'available' };

    const win = BrowserWindow.fromWebContents(event.sender);
    const selection = await dialog.showOpenDialog(win, {
      title: '重新定位《' + (book.title || path.basename(oldPath)) + '》',
      defaultPath: path.dirname(oldPath),
      filters: [{ name: '原书格式', extensions: [book.format] }],
      properties: ['openFile'],
    });
    if (selection.canceled || !selection.filePaths.length) return { status: 'cancelled' };
    if (await bookFileStat(oldPath)) return { status: 'available' };
    const [newPath] = selection.filePaths;
    if (formatOf(newPath) !== book.format) throw new Error('请选择与原书相同格式的文件（' + book.format.toUpperCase() + '）。');
    assertRelocationTarget(store.load(), newPath);
    const file = await inspectBookFile(newPath);
    if (book.fingerprint) {
      if (file.fingerprint !== book.fingerprint) throw new Error('所选文件的内容与原书不同，请选择原来的版本。');
    } else {
      const confirmation = await dialog.showMessageBox(win, {
        type: 'question',
        title: '确认书籍新位置',
        message: '这是《' + (book.title || path.basename(oldPath)) + '》的原文件吗？',
        detail: '这本书没有可用于比对的文件指纹。请确认是同一版本，以便继续使用原来的进度、书签和划线。\n\n原位置：' + oldPath + '\n新位置：' + newPath,
        buttons: ['确认重新定位', '取消'],
        defaultId: 1,
        cancelId: 1,
        noLink: true,
      });
      if (confirmation.response !== 0) return { status: 'cancelled' };
    }
    const [original, selected] = await Promise.all([bookFileStat(oldPath), bookFileStat(newPath)]);
    if (original) return { status: 'available' };
    if (!sameBookFileStat(file.stat, selected)) throw new Error('所选文件在确认期间发生变化，请重新选择。');

    // Read the current state after the dialogs and commit every path-keyed record together.
    const latest = store.load();
    const result = relocateBookRecords(latest, oldPath, newPath, file.fingerprint);
    store.save({ ...latest, ...result.updated });
    return { status: 'relocated', ...result };
  } catch (error) {
    return { status: 'error', message: error.message };
  }
});

ipcMain.handle('book:read', async (event, filePath) => {
  const format = formatOf(filePath);
  if (!format) throw new Error('不支持的文件格式: ' + filePath);
  let buf = fs.readFileSync(filePath);
  if (format === 'txt') {
    const { text, encoding } = decodeTxt(buf);
    return { format, text, encoding };
  }
  if (format === 'epub') {
    const readable = await readableEpub(filePath, buf);
    buf = readable.buffer;
  }
  return { format, data: buf };
});

ipcMain.handle('book:describe-drop', (_event, paths) => describeDroppedBooks(paths, formatOf));
ipcMain.handle('library:keep-book', (_event, { book, records }) => {
  if (!path.isAbsolute(book.path) || formatOf(book.path) !== book.format) throw new Error('无法保存此图书路径。');
  const saved = keepBookWithRecords(store.load(), book, records);
  store.save(saved);
});
ipcMain.handle('book:metadata', (event, filePath) => importQueue.read(filePath, event.sender.id));
ipcMain.handle('book:metadata:cancel', (event) => { importQueue.cancel(event.sender.id); return true; });

ipcMain.handle('mobi:open', async (event, filePath) => {
  const format = formatOf(filePath);
  if (format !== 'mobi' && format !== 'azw3') throw new Error('不是 MOBI/AZW3 文件: ' + filePath);
  return mobiSessions.open(filePath, event.sender.id);
});

ipcMain.handle('mobi:chapter', async (event, { sessionId, index }) => {
  return mobiSessions.request(sessionId, event.sender.id, 'chapter', { index });
});

ipcMain.handle('mobi:resolve-href', (event, { sessionId, href }) => {
  return mobiSessions.request(sessionId, event.sender.id, 'resolve', { href });
});

ipcMain.handle('mobi:close', (event, sessionId) => {
  if (sessionId) void mobiSessions.closeSession(sessionId, event.sender.id);
  else void mobiSessions.closeOwner(event.sender.id);
  return true;
});


ipcMain.handle('state:get', (event, key) => store.get(key, null));
ipcMain.handle('state:set', (event, { key, value }) => {
  store.set(key, value);
  return true;
});
ipcMain.handle('search:index:get', (event, filePath) => readSearchIndex(filePath));
ipcMain.handle('search:index:set', (event, { filePath, sections }) => writeSearchIndex(filePath, sections));
ipcMain.handle('ai:profiles:get', async () => {
  await aiSecretsReady;
  return publicAiProfiles();
});
ipcMain.handle('ai:profile:save', async (event, payload) => {
  await aiSecretsReady;
  const input = payload && typeof payload === 'object' ? payload : {};
  const profiles = getAiProfiles();
  const existingIndex = profiles.items.findIndex((item) => item.id === String(input.id || ''));
  if (existingIndex < 0 && profiles.items.length >= 20) throw new Error('最多保存 20 套 AI 接口');
  const id = existingIndex >= 0 ? profiles.items[existingIndex].id : 'profile-' + crypto.randomUUID();
  const profile = GaiaAi.normalizeProfile({ ...input, id });
  const endpointChanged = existingIndex >= 0 && GaiaAi.secretScopeKey(profiles.items[existingIndex]) !== GaiaAi.secretScopeKey(profile);
  if (input.clearApiKey === true) await writeAiSecret(profile.id, '');
  else if (String(input.apiKey || '').trim()) await writeAiSecret(profile.id, input.apiKey);
  else if (endpointChanged) await writeAiSecret(profile.id, '');
  if (existingIndex >= 0) profiles.items[existingIndex] = profile;
  else profiles.items.push(profile);
  if (existingIndex < 0 || input.activate === true) profiles.activeId = profile.id;
  store.set('aiProfiles', profiles);
  if (existingIndex < 0) new AiModelCache(store).adoptDraft(profile, aiKeyForProfile(profile));
  return publicAiProfiles(profiles);
});
ipcMain.handle('ai:profile:activate', async (event, profileId) => {
  await aiSecretsReady;
  const profiles = getAiProfiles();
  const profile = aiProfileById(profileId);
  profiles.activeId = profile.id;
  store.set('aiProfiles', profiles);
  return publicAiProfiles(profiles);
});
ipcMain.handle('ai:profile:delete', async (event, profileId) => {
  await aiSecretsReady;
  const profiles = getAiProfiles();
  if (profiles.items.length <= 1) throw new Error('至少需要保留一套 AI 接口');
  const index = profiles.items.findIndex((item) => item.id === String(profileId || ''));
  if (index < 0) throw new Error('要删除的 AI 接口不存在');
  const removed = profiles.items.splice(index, 1)[0];
  await writeAiSecret(removed.id, '');
  new AiModelCache(store).remove(removed.id);
  if (profiles.activeId === removed.id) profiles.activeId = profiles.items[0].id;
  store.set('aiProfiles', profiles);
  return publicAiProfiles(profiles);
});
ipcMain.handle('ai:profile:test', async (event, profileId) => {
  await aiSecretsReady;
  try {
    const profile = aiProfileById(profileId);
    const result = await GaiaAi.testConnection(aiFetch, profile, aiKeyForProfile(profile), { timeoutMs: 30000 });
    return { ok: true, message: result.slice(0, 80), targetHost: new URL(profile.baseUrl).host };
  } catch (error) {
    return { ok: false, error: String(error && error.message || error || '连接测试失败') };
  }
});
ipcMain.handle('ai:profile:models', async (event, payload) => {
  await aiSecretsReady;
  try {
    const input = typeof payload === 'string' ? aiProfileById(payload) : payload || {};
    const existing = getAiProfiles().items.find(profile => profile.id === input.id);
    const config = GaiaAi.normalizeConfig(input);
    const sameScope = existing && GaiaAi.secretScopeKey(existing) === GaiaAi.secretScopeKey(config);
    const apiKey = String(input.apiKey || '').trim() || (sameScope ? aiKeyForProfile(existing) : '');
    const profile = { ...config, id: existing ? existing.id : 'draft' };
    const models = await GaiaAi.listModelCatalog(aiFetch, profile, apiKey, { timeoutMs: 20000 });
    const catalog = new AiModelCache(store).save(profile, apiKey, models);
    return { ok: true, models: models.map(model => model.id), catalog, targetHost: new URL(profile.baseUrl).host };
  } catch (error) {
    return { ok: false, error: String(error && error.message || error || '读取模型列表失败') };
  }
});
ipcMain.handle('ai:chat:cancel', (event, requestId) => {
  let key;
  try { key = aiChatRequestKey(event.sender, requestId); } catch (error) { return false; }
  const controller = aiChatRequests.get(key);
  if (!controller) return false;
  controller.abort();
  return true;
});
ipcMain.handle('ai:chat', async (event, payload) => {
  await aiSecretsReady;
  const input = payload && typeof payload === 'object' ? payload : {};
  const source = input.source && typeof input.source === 'object' ? input.source : {};
  const content = GaiaAi.cleanChapterText(source.content);
  if (content.length > 180000) throw new Error('当前章节超过 18 万字，请缩小阅读范围');
  const profile = aiProfileById(input.profileId);
  const requestKey = aiChatRequestKey(event.sender, input.requestId);
  const controller = new AbortController();
  const previous = aiChatRequests.get(requestKey);
  if (previous) previous.abort();
  aiChatRequests.set(requestKey, controller);
  try {
    const answer = await GaiaAi.chat(aiFetch, profile, aiKeyForProfile(profile), {
      bookTitle: String(source.bookTitle || '').slice(0, 300),
      chapterTitle: String(source.chapterTitle || '').slice(0, 300),
      content,
      contextScope: source.contextScope === 'chapter' ? 'chapter' : 'read',
      readEnd: Number.isFinite(source.readEnd) && source.readEnd >= 0 ? source.readEnd : 0,
    }, input.question, input.history, { timeoutMs: 90000, signal: controller.signal });
    return { answer, provider: profile.provider, model: profile.model, targetHost: new URL(profile.baseUrl).host };
  } finally {
    if (aiChatRequests.get(requestKey) === controller) aiChatRequests.delete(requestKey);
  }
});
ipcMain.handle('ai:alice-comment', async (event, payload) => {
  await aiSecretsReady;
  const input = payload && typeof payload === 'object' ? payload : {};
  const source = input.source && typeof input.source === 'object' ? input.source : {};
  const content = GaiaAi.cleanChapterText(source.content);
  if (!content) throw new Error('当前章节没有可供有珠阅读的文字');
  if (content.length > 180000) throw new Error('当前章节超过 18 万字，请缩小阅读范围');
  const profile = aiProfileById(input.profileId);
  const comment = await GaiaAi.aliceComment(aiFetch, profile, aiKeyForProfile(profile), {
    bookTitle: String(source.bookTitle || '').slice(0, 300),
    chapterTitle: String(source.chapterTitle || '').slice(0, 300),
    content,
  }, input.kind === 'summary' ? 'summary' : 'comment', { timeoutMs: 90000 });
  return { comment, kind: input.kind === 'summary' ? 'summary' : 'comment', model: profile.model, targetHost: new URL(profile.baseUrl).host };
});
ipcMain.handle('dictionary:open', (event, query) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error('无权打开词典窗口');
  return openDictionary(query);
});
ipcMain.handle('selection:search', async (event, payload) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error('无权打开搜索');
  const input = payload && typeof payload === 'object' ? payload : { query: payload };
  const normalized = Lookup.normalizeLookupText(input.query, 200);
  const engine = Lookup.normalizeSearchEngine(input.engine);
  const target = Lookup.searchUrl(normalized, { engine, customTemplate: input.customTemplate });
  await shell.openExternal(target);
  return { ok: true, query: normalized, engine, engineLabel: Lookup.searchEngineLabel(engine) };
});
ipcMain.handle('display:frequency', (event) => displayFrequencyForWindow(BrowserWindow.fromWebContents(event.sender)));
ipcMain.handle('window:is-focused', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  return !!(win && !win.isDestroyed() && win.isFocused());
});
ipcMain.handle('window:fullscreen:set', (event, enabled) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win || win !== mainWindow || win.isDestroyed()) throw new Error('无权更改此窗口的全屏状态');
  win.setFullScreen(!!enabled);
  return win.isFullScreen();
});

function setupMenu() {
  const template = [
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '恢复' },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

app.whenReady().then(() => {
  const storePath = path.join(app.getPath('userData'), 'gaia-reading.json');
  try {
    const upgrade = prepareDataFile(storePath, { appVersion: app.getVersion(), backupLimit: 5 });
    if (upgrade.backupPath) console.log('USER_DATA_BACKUP:', upgrade.backupPath);
  } catch (err) {
    console.error('USER_DATA_UPGRADE_FAILED:', err);
    dialog.showErrorBox(
      'Gaia Reading 数据保护',
      '用户数据无法安全升级，程序不会覆盖原文件。\n\n数据位置：' + storePath + '\n\n原因：' + err.message
    );
    app.quit();
    return;
  }
  store = new JsonStore(storePath);
  // 解密是异步的，这里不等待：窗口照旧同步创建，AI 相关 IPC 在读取密钥前各自等待 aiSecretsReady。
  aiSecrets = new AiSecretStore({ filePath: aiSecretFile(), safeStorage, warn: console.warn });
  aiSecretsReady = aiSecrets.load();
  importQueue = new ImportQueue({
    fork: () => utilityProcess.fork(path.join(__dirname, 'import-worker.js'), [], {
      serviceName: 'Gaia Reading 图书导入', execArgv: ['--max-old-space-size=256'], stdio: 'ignore',
    }),
    tempRoot: path.join(app.getPath('temp'), 'gaia-book-import-' + process.pid),
    log: logImport,
  });
  mobiSessions = new MobiSessions({
    fork: () => utilityProcess.fork(path.join(__dirname, 'mobi-worker.js'), [], {
      serviceName: 'Gaia Reading MOBI/AZW3 阅读', execArgv: ['--max-old-space-size=512'], stdio: 'ignore',
    }),
    tempRoot: path.join(app.getPath('temp'), 'gaia-mobi-reading-' + process.pid),
  });
  registerBgmProtocol();
  setupMenu();
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

let mobiQuitPending = false;
app.on('before-quit', event => {
  if (importQueue) importQueue.close();
  if (!mobiSessions) return;
  if (event && mobiSessions.cleanups.size) {
    event.preventDefault();
    if (mobiQuitPending) return;
    mobiQuitPending = true;
    void mobiSessions.close().finally(() => app.quit());
  } else void mobiSessions.close();
});

















