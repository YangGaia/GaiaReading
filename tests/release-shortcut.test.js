'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const project = path.join(__dirname, '..');
const script = path.join(project, 'scripts/create-release-shortcut.ps1');
const windows = process.platform === 'win32';
const quote = value => "'" + value.replace(/'/g, "''") + "'";

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gaia-shortcut-'));
  const desktop = path.join(root, 'Desktop');
  fs.mkdirSync(desktop);
  fs.mkdirSync(path.join(root, 'dist'));
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version: '9.8.7' }));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, desktop, exe: path.join(root, 'dist/Gaia.Reading.9.8.7.exe') };
}

function create(root, desktop) {
  return spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-ProjectRoot', root, '-DesktopPath', desktop], { encoding: 'utf8', windowsHide: true });
}

// .lnk 可能把长路径存成 8.3 短名（如 runneradmin → RUNNER~1），比对前统一解析成真实长路径。
function canonical(value) {
  const resolved = fs.realpathSync.native(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

test('桌面只创建快捷方式，目标、工作目录和图标指向 dist 内 exe', { skip: !windows }, t => {
  const { root, desktop, exe } = fixture(t);
  fs.writeFileSync(exe, 'test release fixture; never executed');
  const result = create(root, desktop);
  assert.equal(result.status, 0, result.stderr);
  const shortcut = JSON.parse(result.stdout);
  const inspected = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    '$s=(New-Object -ComObject WScript.Shell).CreateShortcut(' + quote(shortcut.Shortcut) + '); $s | Select-Object TargetPath,WorkingDirectory,IconLocation | ConvertTo-Json'], { encoding: 'utf8', windowsHide: true });
  assert.equal(inspected.status, 0, inspected.stderr);
  const actual = JSON.parse(inspected.stdout);
  assert.equal(canonical(actual.TargetPath), canonical(exe));
  assert.equal(canonical(actual.WorkingDirectory), canonical(path.dirname(exe)));
  const [iconPath, iconIndex] = String(actual.IconLocation).split(/,(?=[^,]*$)/);
  assert.equal(canonical(iconPath), canonical(exe));
  assert.equal(iconIndex, '0');
  assert.deepEqual(fs.readdirSync(desktop), ['Gaia.Reading.9.8.7.lnk']);
  assert.equal(fs.readFileSync(exe, 'utf8'), 'test release fixture; never executed');
  assert.equal(create(root, desktop).status, 0, '重复生成应可更新同一快捷方式');
});

test('缺少 dist exe 或桌面已有同版本 exe 时拒绝生成，不复制或删除文件', { skip: !windows }, t => {
  const { root, desktop, exe } = fixture(t);
  assert.notEqual(create(root, desktop).status, 0);
  assert.deepEqual(fs.readdirSync(desktop), []);
  fs.writeFileSync(exe, 'dist fixture');
  const duplicate = path.join(desktop, 'Gaia.Reading.9.8.7.exe');
  fs.writeFileSync(duplicate, 'desktop fixture');
  assert.notEqual(create(root, desktop).status, 0);
  assert.deepEqual(fs.readdirSync(desktop), ['Gaia.Reading.9.8.7.exe']);
  assert.equal(fs.readFileSync(duplicate, 'utf8'), 'desktop fixture');
});

async function checkReleaseArtifact(notes, version) {
  const size = notes.match(/文件大小：(\d+) 字节/);
  const checksum = notes.match(/SHA-256：`([A-F0-9]{64})`/);
  assert.ok(size && checksum, '发布说明应包含 EXE 字节数和 SHA-256');
  assert.doesNotMatch(notes, /待构建|构建完成后填入/);
  const name = `Gaia.Reading.${version}.exe`;
  const artifact = [path.join(project, 'dist', name), path.join(project, 'dist', 'archive', name)].find((file) => fs.existsSync(file));
  if (!artifact) return;
  assert.equal(fs.statSync(artifact).size, Number(size[1]), '发布说明中的文件大小应与实际 exe 一致');
  const hash = require('node:crypto').createHash('sha256');
  for await (const chunk of fs.createReadStream(artifact)) hash.update(chunk);
  assert.equal(hash.digest('hex').toUpperCase(), checksum[1], '发布说明 SHA-256 应与实际 exe 一致');
}

test('1.1.9 发布说明包含全屏更新、下载方式与实际构建校验值', async () => {
  const notes = fs.readFileSync(path.join(project, 'RELEASE_NOTES_1.1.9.md'), 'utf8');
  assert.match(notes, /Gaia Reading 1\.1\.9/);
  for (const value of ['全屏阅读', 'F11', 'Esc', '原来这一屏', '横向滚动条', '桌面只创建', 'Gaia.Reading.1.1.9.exe']) assert.ok(notes.includes(value), value);
  await checkReleaseArtifact(notes, '1.1.9');
});

test('当前发布版本在元数据、文档和便携版文件中一致', async () => {
  const pkg = require('../package.json');
  const lock = require('../package-lock.json');
  const version = pkg.version;
  const notesFile = `RELEASE_NOTES_${version}.md`;
  const notes = fs.readFileSync(path.join(project, notesFile), 'utf8');
  const readme = fs.readFileSync(path.join(project, 'README.md'), 'utf8');
  const changelog = fs.readFileSync(path.join(project, 'CHANGELOG.md'), 'utf8');
  const renderer = fs.readFileSync(path.join(project, 'src/renderer/index.html'), 'utf8');
  assert.equal(version, lock.version);
  assert.equal(version, lock.packages[''].version);
  assert.ok(notes.startsWith(`# Gaia Reading ${version}`));
  assert.ok(readme.includes(`**${version}**`) && readme.includes(`/releases/tag/v${version}`) && readme.includes(`(${notesFile})`));
  assert.ok(changelog.startsWith(`## ${version}`) && changelog.includes(`(${notesFile})`));
  assert.ok(renderer.includes(`<span>Gaia Reading</span><span>${version}</span>`));
  assert.ok(notes.includes(`Gaia.Reading.${version}.exe`));
  await checkReleaseArtifact(notes, version);
});

test('1.1.10 发布说明列出书架搜索、书籍重新定位和 TXT 续读修复', () => {
  const notes = fs.readFileSync(path.join(project, 'RELEASE_NOTES_1.1.10.md'), 'utf8');
  for (const value of ['书架搜索', '书籍重新定位', 'TXT 续读修复']) assert.ok(notes.includes(value), value);
});

test('1.1.11 发布说明覆盖拖入即读、临时记录和批量加入书架', () => {
  const notes = fs.readFileSync(path.join(project, 'RELEASE_NOTES_1.1.11.md'), 'utf8');
  for (const value of ['拖进来就读', '临时阅读', '加入书架', '书签、划线和笔记', '全部加入书架']) {
    assert.ok(notes.includes(value), value);
  }
});

test('1.1.12 发布说明覆盖实际交付的阅读工具栏与设置动效', () => {
  const notes = fs.readFileSync(path.join(project, 'RELEASE_NOTES_1.1.12.md'), 'utf8');
  for (const value of ['窄窗口', 'PDF 工具栏', '设置抽屉', '键盘焦点', '减少动态效果']) {
    assert.ok(notes.includes(value), value);
  }
});
