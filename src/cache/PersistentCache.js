'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const debug = require('debug')('variant-linker:persistent-cache');
const apiConfig = require('../../config/apiConfig.json');
const {
  OWNER,
  GENERATION_BYTES,
  getFilename,
  readCacheFile,
  isOwnedFile,
  collectIndex,
  readGeneration,
  assertNoMutation,
  writeCacheFileAtomic,
  removeOwnedEntry,
  sweepExpiredEntries,
  readEntriesBatch,
} = require('./persistentIndex');

/** @typedef {{location?: string, ttl?: number, maxSize?: string, enabled?: boolean,
 * lockTimeoutMs?: number, lockPollMs?: number, cleanupIntervalMs?: number}} PersistentConfig */
/** @typedef {import('./persistentIndex').Entry} Entry */
/** @typedef {import('./persistentIndex').IndexEntry} IndexEntry */
/** @typedef {import('./persistentIndex').DirectoryState} DirectoryState */
/** @typedef {{key: string, data: unknown, ttl?: number}} BatchEntry */
/** @type {Map<string, DirectoryState>} */
const directories = new Map();
const MAX_TRACKED_DIRECTORIES = 64;

/** Persistent JSON cache. Only verified owned entries are eligible for deletion. */
class PersistentCache {
  /** @param {PersistentConfig} [config] */
  constructor(config = {}) {
    this.disabled = typeof window !== 'undefined' || typeof fs.mkdirSync !== 'function';
    this.isBrowser = this.disabled;
    const defaults = apiConfig.cache.persistent;
    this.defaultTTL = config.ttl ?? defaults.ttl;
    this.maxSize = this._parseSizeString(config.maxSize || defaults.maxSize);
    this.lockTimeoutMs = config.lockTimeoutMs ?? defaults.lockTimeoutMs;
    this.lockPollMs = config.lockPollMs ?? defaults.lockPollMs;
    this.cleanupIntervalMs = config.cleanupIntervalMs ?? defaults.cleanupIntervalMs;
    for (const key of /** @type {const} */ (['lockTimeoutMs', 'lockPollMs', 'cleanupIntervalMs'])) {
      if (!Number.isFinite(this[key]) || this[key] <= 0)
        throw new Error(`${key} must be a positive finite number`);
    }
    this.staleLockMs = Math.max(this.lockTimeoutMs * 6, 60000);
    this.cacheDir = '';
    this.writeErrors = 0;
    this.maintenanceErrors = 0;
    this.rejectedEntries = 0;
    this._mutatedInLock = false;
    /** @type {DirectoryState} */
    this.state = {
      queue: Promise.resolve(),
      index: new Map(),
      generation: '',
      scans: 0,
      totalBytes: 0,
      nextCleanup: 0,
    };
    if (this.disabled) return;
    const location = (config.location || defaults.location).replace(/^~(?=[/\\]|$)/, os.homedir());
    this.cacheDir = path.join(path.resolve(location), 'entries-v1');
    this._ensureCacheDir();
    const shared = directories.get(this.cacheDir);
    if (shared) {
      this.state = shared;
    } else {
      if (directories.size >= MAX_TRACKED_DIRECTORIES) {
        const oldest = directories.keys().next().value;
        if (oldest !== undefined) directories.delete(oldest);
      }
      directories.set(this.cacheDir, this.state);
    }
  }

  /** @param {string} sizeStr @returns {number} */
  _parseSizeString(sizeStr) {
    const match = /^(\d+(?:\.\d+)?)(B|KB|MB|GB)$/i.exec(sizeStr);
    if (!match) throw new Error(`Invalid size string: ${sizeStr}`);
    /** @type {Record<string, number>} */
    const units = { B: 1, KB: 1024, MB: 1048576, GB: 1073741824 };
    return Math.floor(Number(match[1]) * units[match[2].toUpperCase()]);
  }

  _ensureCacheDir() {
    fs.mkdirSync(this.cacheDir, { recursive: true, mode: 0o700 });
  }
  /** @param {string} key */
  _getFilename(key) {
    return getFilename(key);
  }
  /** @param {string} key */
  _getFilePath(key) {
    return path.join(this.cacheDir, getFilename(key));
  }

  /** @param {number} pid @returns {boolean} */
  _isPidAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return /** @type {NodeJS.ErrnoException} */ (error).code !== 'ESRCH';
    }
  }

  /** Reclaim a lock only when its owner PID is definitively dead or its lease is unmistakably stale.
   * @param {string} lockPath @returns {Promise<boolean>}
   */
  async _tryReclaimStaleLock(lockPath) {
    const info = fs.lstatSync(lockPath, { throwIfNoEntry: false });
    if (!info) return false;
    const ownerPath = path.join(lockPath, 'owner.json');
    try {
      const owner = JSON.parse(await fs.promises.readFile(ownerPath, 'utf8'));
      const pid = owner?.pid;
      const createdAt = owner?.createdAt;
      const deadOwner = typeof pid === 'number' && !this._isPidAlive(pid);
      const expiredLease =
        typeof createdAt === 'number' && Date.now() - createdAt > this.staleLockMs;
      if (!deadOwner && !expiredLease) return false;
      await fs.promises.unlink(ownerPath).catch(() => {});
      await fs.promises.rmdir(lockPath).catch(() => {});
      return true;
    } catch {
      if (Date.now() - info.mtimeMs > this.staleLockMs) {
        await fs.promises.unlink(ownerPath).catch(() => {});
        await fs.promises.rmdir(lockPath).catch(() => {});
        return true;
      }
      return false;
    }
  }

  /** Exclusive lock also coordinates separate Node processes. Never steal a live lock.
   * @template T @param {() => Promise<T>} operation @returns {Promise<T>}
   */
  _exclusive(operation) {
    const run = this.state.queue.then(async () => {
      const lockPath = path.join(this.cacheDir, '.lock');
      const ownerPath = path.join(lockPath, 'owner.json');
      const deadline = Date.now() + this.lockTimeoutMs;
      for (;;) {
        try {
          await fs.promises.mkdir(lockPath);
          break;
        } catch (error) {
          if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'EEXIST') throw error;
          if (await this._tryReclaimStaleLock(lockPath)) continue;
          if (Date.now() >= deadline) throw error;
          await new Promise((resolve) => {
            setTimeout(resolve, Math.min(this.lockPollMs, Math.max(1, deadline - Date.now())));
          });
        }
      }
      await fs.promises
        .writeFile(ownerPath, JSON.stringify({ pid: process.pid, createdAt: Date.now() }), {
          mode: 0o600,
        })
        .catch(() => {});
      this._mutatedInLock = false;
      try {
        const generation = await readGeneration(this.cacheDir);
        if (!generation || generation !== this.state.generation) await this._scan();
        const result = await operation();
        const nextGeneration = crypto.randomUUID();
        await fs.promises.writeFile(path.join(this.cacheDir, '.generation'), nextGeneration, {
          mode: 0o600,
        });
        this.state.generation = nextGeneration;
        return result;
      } catch (error) {
        if (this._mutatedInLock) {
          this.state.generation = '';
          await fs.promises
            .writeFile(path.join(this.cacheDir, '.generation'), crypto.randomUUID(), {
              mode: 0o600,
            })
            .catch(() => {});
        }
        throw error;
      } finally {
        this._mutatedInLock = false;
        await fs.promises.unlink(ownerPath).catch(() => {});
        await fs.promises.rmdir(lockPath).catch(() => {});
      }
    });
    this.state.queue = run.catch(() => {});
    return run;
  }

  async _scan() {
    const snapshot = await collectIndex(this.cacheDir, this.state);
    this.state.index = snapshot.index;
    this.state.totalBytes = snapshot.totalBytes;
  }

  /** Read-only refresh: never create a lock or publish a mutation generation.
   * Bracket the scan with lock checks followed by generation reads. A writer
   * overlapping the scan either retains its lock or changes that generation.
   */
  _refreshStatistics() {
    const run = this.state.queue.then(async () => {
      await assertNoMutation(this.cacheDir);
      const generation = await readGeneration(this.cacheDir);
      if (generation && generation === this.state.generation) return;
      const snapshot = await collectIndex(this.cacheDir, this.state);
      await assertNoMutation(this.cacheDir);
      if (generation !== (await readGeneration(this.cacheDir)))
        throw new Error('Cache changed during statistics refresh; retaining the last snapshot');
      this.state.index = snapshot.index;
      this.state.totalBytes = snapshot.totalBytes;
      this.state.generation = generation;
    });
    this.state.queue = run.catch(() => {});
    return run;
  }

  /** @param {string} filePath @param {string} serialized */
  async _writeCacheFile(filePath, serialized) {
    await writeCacheFileAtomic(filePath, serialized);
    this._mutatedInLock = true;
  }

  /** @param {string} name */
  async _removeOwned(name) {
    if (await removeOwnedEntry(this.cacheDir, this.state, name)) this._mutatedInLock = true;
  }

  /** @param {number} now */
  async _sweepExpired(now) {
    if (await sweepExpiredEntries(this.cacheDir, this.state, now)) this._mutatedInLock = true;
  }

  /** Write a batch of entries under a single .lock acquisition and single .generation bump.
   * @param {BatchEntry[]} entries
   * @param {number} [defaultTtl]
   */
  async setMany(entries, defaultTtl = this.defaultTTL) {
    if (this.disabled || !Array.isArray(entries) || entries.length === 0) return;
    const now = Date.now();
    /** @type {Map<string, {key: string, name: string, serialized: string, bytes: number, expiresAt: number, createdAt: number}>} */
    const prepared = new Map();
    try {
      for (const item of entries) {
        const ttl = item.ttl ?? defaultTtl;
        if (!Number.isFinite(ttl) || ttl <= 0 || item.data === undefined) {
          this.rejectedEntries++;
          continue;
        }
        const entry = {
          owner: OWNER,
          key: item.key,
          data: item.data,
          expiresAt: now + ttl,
          createdAt: now,
        };
        const serialized = JSON.stringify(entry);
        const bytes = Buffer.byteLength(serialized);
        // Reserve the generation marker, which is also physically present on disk.
        if (bytes + GENERATION_BYTES > this.maxSize) {
          this.rejectedEntries++;
          continue;
        }
        const name = getFilename(item.key);
        prepared.delete(name);
        prepared.set(name, {
          key: item.key,
          name,
          serialized,
          bytes,
          expiresAt: entry.expiresAt,
          createdAt: entry.createdAt,
        });
      }
      if (prepared.size === 0) return;
      await this._exclusive(async () => {
        const lockNow = Date.now();
        let swept = false;
        if (lockNow >= this.state.nextCleanup) {
          await this._sweepExpired(lockNow);
          this.state.nextCleanup = lockNow + this.cleanupIntervalMs;
          swept = true;
        }
        for (const item of prepared.values()) {
          let replacedBytes = this.state.index.get(item.name)?.bytes || 0;
          if (
            !swept &&
            GENERATION_BYTES + this.state.totalBytes - replacedBytes + item.bytes > this.maxSize
          ) {
            await this._sweepExpired(lockNow);
            swept = true;
            replacedBytes = this.state.index.get(item.name)?.bytes || 0;
          }
          for (const existing of [...this.state.index.keys()]) {
            if (
              GENERATION_BYTES + this.state.totalBytes - replacedBytes + item.bytes <=
              this.maxSize
            )
              break;
            if (existing !== item.name) await this._removeOwned(existing);
          }
          await this._writeCacheFile(this._getFilePath(item.key), item.serialized);
          this.state.totalBytes += item.bytes - replacedBytes;
          this.state.index.delete(item.name);
          this.state.index.set(item.name, {
            bytes: item.bytes,
            expiresAt: item.expiresAt,
            createdAt: item.createdAt,
          });
        }
      });
    } catch (error) {
      this.writeErrors++;
      debug('Persistent write failed: %s', error instanceof Error ? error.message : String(error));
    }
  }

  /** @param {string} key @param {unknown} data @param {number} [ttl] */
  async set(key, data, ttl = this.defaultTTL) {
    await this.setMany([{ key, data, ttl }], ttl);
  }

  /** @param {string} key @returns {Promise<Entry | null>} */
  async getEntry(key) {
    if (this.disabled) return null;
    const entry = await readCacheFile(this._getFilePath(key));
    if (!entry || entry.expiresAt <= Date.now()) return null;
    return entry;
  }

  /** @param {string[]} keys @returns {Promise<Map<string, Entry>>} */
  async getEntries(keys) {
    if (this.disabled || !Array.isArray(keys) || keys.length === 0) return new Map();
    return readEntriesBatch(this.cacheDir, keys);
  }

  /** @param {string[]} keys @returns {Promise<Map<string, unknown>>} */
  async getMany(keys) {
    const entries = await this.getEntries(keys);
    /** @type {Map<string, unknown>} */
    const result = new Map();
    for (const [key, entry] of entries) result.set(key, entry.data);
    return result;
  }

  /** @param {string} key @returns {Promise<unknown>} */
  async get(key) {
    return (await this.getEntry(key))?.data ?? null;
  }
  /** @param {string} key */
  async has(key) {
    return (await this.getEntry(key)) !== null;
  }
  /** Keep optional cache maintenance failures observable without failing annotation work.
   * @param {string} operation @param {unknown} error @returns {string}
   */
  _recordMaintenanceError(operation, error) {
    this.maintenanceErrors++;
    const message = error instanceof Error ? error.message : String(error);
    debug('Persistent cache %s failed: %s', operation, message);
    return message;
  }
  /** @param {string} key @returns {Promise<boolean>} False when absent or deletion fails. */
  async delete(key) {
    if (this.disabled) return false;
    return this._exclusive(async () => {
      if (!(await isOwnedFile(this._getFilePath(key)))) return false;
      await this._removeOwned(getFilename(key));
      return true;
    }).catch((error) => {
      this._recordMaintenanceError('delete', error);
      return false;
    });
  }
  /** Best-effort clear; failures are counted in maintenanceErrors. */
  async clear() {
    if (this.disabled) return;
    await this._exclusive(async () => {
      for (const name of [...this.state.index.keys()]) await this._removeOwned(name);
    }).catch((error) => {
      this._recordMaintenanceError('clear', error);
    });
  }
  /** Return the last indexed snapshot with an explicit error if refresh fails. */
  async getStats() {
    /** @type {string | undefined} */
    let refreshError;
    if (!this.disabled) {
      await this._refreshStatistics().catch((error) => {
        refreshError = this._recordMaintenanceError('statistics refresh', error);
      });
    }
    let totalSize = 0,
      validEntries = 0,
      expiredEntries = 0;
    for (const entry of this.state.index.values()) {
      totalSize += entry.bytes;
      if (entry.expiresAt > Date.now()) validEntries++;
      else expiredEntries++;
    }
    return {
      location: this.cacheDir,
      totalFiles: this.state.index.size,
      validEntries,
      expiredEntries,
      totalSize,
      maxSize: this.maxSize,
      defaultTTL: this.defaultTTL,
      writeErrors: this.writeErrors,
      maintenanceErrors: this.maintenanceErrors,
      rejectedEntries: this.rejectedEntries,
      maintenanceScans: this.state.scans,
      ...(refreshError ? { error: refreshError } : {}),
    };
  }
}
module.exports = PersistentCache;
