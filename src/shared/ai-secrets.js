'use strict';

const fs = require('node:fs');
const path = require('node:path');

const UNAVAILABLE_READ = 'Windows 安全存储当前不可用，无法读取 API Key';
const UNAVAILABLE_WRITE = 'Windows 安全存储当前不可用，API Key 不会以明文保存';
const UNDECRYPTABLE = '已保存的 API Key 无法解密，请重新填写';

/**
 * API Key 的内存缓存与加密落盘。
 *
 * 磁盘上永远只有 safeStorage 加密后的字节；明文只在主进程内存里存在。
 * 读是同步的（命中缓存，供现有的同步档案逻辑使用），写是串行的 Promise 队列，
 * 并发的读改写不会互相覆盖。Electron 45 起 safeStorage 的同步方法已弃用，这里只用异步方法。
 */
class AiSecretStore {
  constructor({ filePath, safeStorage, fileSystem = fs, warn = () => {} }) {
    if (!filePath || typeof filePath !== 'string') throw new TypeError('AiSecretStore 需要 filePath');
    if (!safeStorage || typeof safeStorage.encryptStringAsync !== 'function') throw new TypeError('AiSecretStore 需要支持异步方法的 safeStorage');
    this.filePath = filePath;
    this.safeStorage = safeStorage;
    this.fs = fileSystem;
    this.warn = warn;
    this.cache = null;
    this.loadError = null;
    this.queue = Promise.resolve();
  }

  /** 在 app ready 之后调用一次；解密失败不抛出，改为让后续 read() 抛出同一个错误。 */
  load() {
    this.loadError = null;
    this.cache = {};
    const task = this.loadFromDisk();
    // 加载完成前发起的写入在队列里等待，避免用空缓存覆盖磁盘上已有的密钥。
    this.queue = task.catch(() => {});
    return task;
  }

  async loadFromDisk() {
    if (!this.fs.existsSync(this.filePath)) return this.snapshot();
    try {
      if (!(await this.safeStorage.isAsyncEncryptionAvailable())) throw new Error(UNAVAILABLE_READ);
      const encrypted = this.fs.readFileSync(this.filePath);
      const { result } = await this.safeStorage.decryptStringAsync(encrypted);
      const value = JSON.parse(result);
      this.cache = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    } catch (error) {
      this.cache = {};
      const message = String(error && error.message || error || '');
      this.loadError = new Error(message === UNAVAILABLE_READ ? message : UNDECRYPTABLE);
      this.warn('AI_SECRETS_LOAD_FAILED', this.loadError.message);
    }
    return this.snapshot();
  }

  snapshot() {
    return { ...(this.cache || {}) };
  }

  /** 同步读取全部密钥的副本；加载阶段失败时抛出当时的错误。 */
  read() {
    if (this.loadError) throw this.loadError;
    return this.snapshot();
  }

  get(profileId) {
    return String(this.read()[String(profileId || '')] || '');
  }

  /** 新增或删除一个密钥；resolve 时磁盘与缓存都已更新。 */
  update(profileId, value) {
    const id = String(profileId || '');
    const secret = String(value || '').trim();
    return this.enqueue((secrets) => {
      if (secret) secrets[id] = secret;
      else delete secrets[id];
    });
  }

  /**
   * 用一份快照整体替换密钥。缓存立即更新，这样同一次调用里的后续读取能看到迁移结果；
   * 落盘仍在队列中串行进行。
   */
  apply(secrets) {
    const next = { ...(secrets || {}) };
    this.cache = next;
    return this.enqueue((current) => {
      for (const key of Object.keys(current)) delete current[key];
      Object.assign(current, next);
    });
  }

  /** 串行执行一次读改写；前一个任务失败不会影响后面的任务。 */
  enqueue(mutate) {
    const run = async () => {
      const secrets = this.read();
      mutate(secrets);
      await this.persist(secrets);
    };
    const task = this.queue.then(run, run);
    this.queue = task.catch(() => {});
    return task;
  }

  async persist(secrets) {
    if (!(await this.safeStorage.isAsyncEncryptionAvailable())) throw new Error(UNAVAILABLE_WRITE);
    if (!Object.keys(secrets).length) {
      try { if (this.fs.existsSync(this.filePath)) this.fs.unlinkSync(this.filePath); } catch (error) {}
      this.cache = {};
      return;
    }
    const encrypted = await this.safeStorage.encryptStringAsync(JSON.stringify(secrets));
    this.fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = this.filePath + '.tmp';
    this.fs.writeFileSync(tmp, encrypted);
    this.fs.renameSync(tmp, this.filePath);
    this.cache = { ...secrets };
  }
}

module.exports = { AiSecretStore, UNAVAILABLE_READ, UNAVAILABLE_WRITE, UNDECRYPTABLE };
