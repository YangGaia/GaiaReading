'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AiSecretStore, UNAVAILABLE_WRITE, UNDECRYPTABLE } = require('../src/shared/ai-secrets');

// 可控的假 safeStorage：加密结果不含明文，可切换“不可用”，解密可注入失败。
function fakeSafeStorage() {
  const calls = { encrypt: 0, decrypt: 0 };
  return {
    calls,
    available: true,
    corrupt: false,
    async isAsyncEncryptionAvailable() { return this.available; },
    async encryptStringAsync(plainText) {
      calls.encrypt += 1;
      return Buffer.from('enc:' + Buffer.from(plainText, 'utf8').toString('base64'));
    },
    async decryptStringAsync(encrypted) {
      calls.decrypt += 1;
      if (this.corrupt) throw new Error('dpapi failed');
      const text = encrypted.toString('utf8');
      if (!text.startsWith('enc:')) throw new Error('bad payload');
      return { result: Buffer.from(text.slice(4), 'base64').toString('utf8'), shouldReEncrypt: false };
    },
  };
}

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gaia-secrets-'));
  const safeStorage = fakeSafeStorage();
  const warnings = [];
  const filePath = path.join(dir, 'secrets', 'gaia-ai-key.bin');
  const store = new AiSecretStore({ filePath, safeStorage, warn: (...args) => warnings.push(args.join(' ')) });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { store, safeStorage, warnings, filePath };
}

test('没有密钥文件时加载为空，读取返回副本', async (t) => {
  const { store } = fixture(t);
  assert.deepEqual(await store.load(), {});
  const copy = store.read();
  copy.hacked = 'x';
  assert.deepEqual(store.read(), {});
  assert.equal(store.get('missing'), '');
});

test('新增密钥后磁盘只含加密字节，读取得到去空白的明文', async (t) => {
  const { store, filePath } = fixture(t);
  await store.load();
  await store.update('profile-1', '  sk-secret-1  ');
  assert.equal(store.get('profile-1'), 'sk-secret-1');
  const bytes = fs.readFileSync(filePath);
  assert.ok(!bytes.includes('sk-secret-1'), '磁盘上不得出现明文');
  assert.ok(bytes.toString('utf8').startsWith('enc:'));
  assert.ok(!fs.existsSync(filePath + '.tmp'), '临时文件应在改名后消失');
});

test('清空密钥会删除文件，重新加载后与内存一致', async (t) => {
  const { store, filePath } = fixture(t);
  await store.load();
  await store.update('profile-1', 'sk-secret-1');
  await store.update('profile-1', '');
  assert.equal(fs.existsSync(filePath), false);
  assert.deepEqual(store.read(), {});

  await store.update('profile-1', 'sk-secret-2');
  const second = new AiSecretStore({ filePath, safeStorage: fakeSafeStorage() });
  await second.load();
  assert.equal(second.get('profile-1'), 'sk-secret-2', '落盘内容能被新实例解密读回');
});

test('并发更新串行执行，不会互相覆盖', async (t) => {
  const { store, safeStorage } = fixture(t);
  await store.load();
  await Promise.all([store.update('a', 'sk-a'), store.update('b', 'sk-b'), store.update('c', 'sk-c')]);
  assert.deepEqual(store.read(), { a: 'sk-a', b: 'sk-b', c: 'sk-c' });
  assert.equal(safeStorage.calls.encrypt, 3, '每次更新各落盘一次');
});

test('安全存储不可用时：读取保留加载错误，写入拒绝且不落盘', async (t) => {
  const { store, safeStorage, filePath, warnings } = fixture(t);
  await store.load();
  safeStorage.available = false;
  await assert.rejects(store.update('a', 'sk-a'), (error) => error.message === UNAVAILABLE_WRITE);
  assert.equal(fs.existsSync(filePath), false);
  assert.ok(warnings.length === 0, '写入失败由调用方处理，不写警告');
});

test('密钥文件无法解密时：加载不抛出，读取抛出统一错误并记录警告', async (t) => {
  const { store, safeStorage, warnings } = fixture(t);
  await store.load();
  await store.update('a', 'sk-a');
  safeStorage.corrupt = true;
  const again = new AiSecretStore({ filePath: store.filePath, safeStorage, warn: (...args) => warnings.push(args.join(' ')) });
  await assert.doesNotReject(again.load());
  assert.throws(() => again.read(), (error) => error.message === UNDECRYPTABLE);
  assert.equal(warnings.filter((line) => line.startsWith('AI_SECRETS_LOAD_FAILED')).length, 1);
});

test('密钥文件内容不是 JSON 时按无法解密处理', async (t) => {
  const { store, safeStorage, filePath } = fixture(t);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, 'enc:' + Buffer.from('not json').toString('base64'));
  await store.load();
  assert.throws(() => store.read(), (error) => error.message === UNDECRYPTABLE);
});

test('前一个写入失败不会堵塞队列', async (t) => {
  const { store, safeStorage } = fixture(t);
  await store.load();
  safeStorage.available = false;
  await assert.rejects(store.update('a', 'sk-a'));
  safeStorage.available = true;
  await store.update('b', 'sk-b');
  assert.deepEqual(store.read(), { b: 'sk-b' });
});

test('apply 立即更新缓存，落盘在队列完成后可见', async (t) => {
  const { store, filePath } = fixture(t);
  await store.load();
  await store.update('legacy-scope', 'sk-legacy');
  const pending = store.apply({ 'profile-legacy': 'sk-legacy' });
  assert.deepEqual(store.read(), { 'profile-legacy': 'sk-legacy' }, '同一次调用里立刻能读到迁移结果');
  await pending;
  const fresh = new AiSecretStore({ filePath, safeStorage: fakeSafeStorage() });
  await fresh.load();
  assert.deepEqual(fresh.read(), { 'profile-legacy': 'sk-legacy' });
});

test('加载尚未完成时发起的更新会排队，不会用空缓存覆盖已有密钥', async (t) => {
  const { store, filePath, safeStorage } = fixture(t);
  await store.load();
  await store.update('a', 'sk-a');
  // 用延迟解密模拟慢速加载。
  const slow = fakeSafeStorage();
  const originalDecrypt = slow.decryptStringAsync.bind(slow);
  slow.decryptStringAsync = async (buffer) => {
    await new Promise((resolve) => setTimeout(resolve, 40));
    return originalDecrypt(buffer);
  };
  const late = new AiSecretStore({ filePath, safeStorage: slow });
  const loading = late.load();
  const updating = late.update('b', 'sk-b');
  await Promise.all([loading, updating]);
  const fresh = new AiSecretStore({ filePath, safeStorage: fakeSafeStorage() });
  await fresh.load();
  assert.deepEqual(fresh.read(), { a: 'sk-a', b: 'sk-b' }, '旧密钥保留，新密钥追加');
});

test('主进程不让密钥加载阻塞窗口创建，AI 相关 IPC 先等待加载完成', () => {
  const main = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'src', 'main.js'), 'utf8');
  const ready = main.indexOf('aiSecretsReady = aiSecrets.load();');
  assert.ok(ready > 0, '应保存加载 Promise');
  assert.ok(ready < main.indexOf('createWindow();', main.indexOf('app.whenReady()')), '加载不阻塞窗口创建');
  assert.ok(!/await aiSecrets\.load\(\)/.test(main), '启动阶段不得 await 加载');
  const handlers = main.match(/ipcMain\.handle\('ai:[^']+'[^{]*\{/g) || [];
  const needsKey = handlers.filter((head) => !head.includes('ai:chat:cancel'));
  for (const head of needsKey) {
    const body = main.slice(main.indexOf(head), main.indexOf(head) + 200);
    assert.ok(body.includes('await aiSecretsReady;'), head + ' 应先等待密钥加载');
  }
  assert.equal(needsKey.length, 8);
});

test('构造参数缺失时拒绝创建', () => {
  const safeStorage = fakeSafeStorage();
  assert.throws(() => new AiSecretStore({ safeStorage }), /filePath/);
  assert.throws(() => new AiSecretStore({ filePath: 'x.bin', safeStorage: {} }), /safeStorage/);
});
