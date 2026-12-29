'use strict';
const { LRUCache } = require('lru-cache');
const PersistentCache = require('./PersistentCache');
const apiConfig = require('../../config/apiConfig.json');
const debug = require('debug')('variant-linker:cache-manager');
/** @typedef {{memory?: {maxSize?: number, maxBytes?: number, ttl?: number}, persistent?: import('./PersistentCache').PersistentConfig}} CacheConfig */

/** Cheap bounded byte estimator for L1 memory cache entries (always >= 1).
 * @param {unknown} value @returns {number}
 */
function estimateBytes(value) {
  let bytes = 0;
  let visited = 0;
  const maxNodes = 4096;
  /** @type {unknown[]} */
  const stack = [value];
  while (stack.length && visited < maxNodes) {
    const current = stack.pop();
    visited++;
    if (typeof current === 'string') {
      bytes += 16 + current.length * 2;
    } else if (typeof current === 'number' || typeof current === 'boolean') {
      bytes += 8;
    } else if (current && typeof current === 'object') {
      if (Array.isArray(current)) {
        bytes += 32 + current.length * 8;
        if (current.length > 32) {
          let sample = 0;
          const picks = 8;
          for (let i = 0; i < picks; i++) {
            sample += estimateBytes(current[i]) + estimateBytes(current[current.length - 1 - i]);
          }
          bytes += Math.round((sample / (picks * 2)) * current.length);
        } else {
          for (let i = 0; i < current.length && visited + stack.length < maxNodes; i++)
            stack.push(current[i]);
        }
      } else {
        const keys = Object.keys(current);
        bytes += 48 + keys.length * 16;
        for (let i = 0; i < keys.length && visited + stack.length < maxNodes; i++) {
          const key = keys[i];
          bytes += key.length * 2;
          stack.push(/** @type {Record<string, unknown>} */ (current)[key]);
        }
      }
    } else {
      bytes += 8;
    }
  }
  return Math.max(1, bytes);
}

/** Two-tier cache with fixed expirations; reads never extend source TTL. */
class CacheManager {
  /** @param {CacheConfig} [config] */
  constructor(config = {}) {
    this.config = config;
    const defaultMaxBytes = apiConfig.cache?.memory?.maxBytes ?? 67108864;
    const maxBytes = config.memory?.maxBytes ?? defaultMaxBytes;
    if (!Number.isFinite(maxBytes) || maxBytes <= 0)
      throw new Error('memory.maxBytes must be a positive finite number');
    /** @type {LRUCache<string, {}>} */
    this.memoryCache = new LRUCache({
      max: config.memory?.maxSize || 100,
      maxSize: maxBytes,
      sizeCalculation: (value, key) => estimateBytes(value) + key.length * 2,
      ttl: config.memory?.ttl ?? 300000,
      allowStale: false,
      updateAgeOnGet: false,
    });
    /** @type {PersistentCache | null} */
    this.persistentCache = null;
    if (config.persistent?.enabled && typeof PersistentCache === 'function') {
      try {
        const persistent = new PersistentCache(config.persistent);
        if (!persistent.disabled) this.persistentCache = persistent;
      } catch (error) {
        debug(
          'Persistent cache disabled: %s',
          error instanceof Error ? error.message : String(error)
        );
      }
    }
  }
  /** @param {string} key @param {unknown} data @param {number} [ttl] */
  async set(key, data, ttl) {
    if (data === null || data === undefined) return;
    if (ttl !== undefined && ttl <= 0) {
      await this.delete(key);
      return;
    }
    this.memoryCache.set(key, data, { ttl: ttl ?? this.memoryCache.ttl });
    if (this.persistentCache)
      await this.persistentCache.set(key, data, ttl ?? this.config.persistent?.ttl ?? 86400000);
  }
  /** @param {string} key @returns {Promise<unknown>} */
  async get(key) {
    const memory = this.memoryCache.get(key);
    if (memory !== undefined) return memory;
    if (!this.persistentCache) return null;
    const entry = await this.persistentCache.getEntry(key);
    if (!entry || entry.data === null || entry.data === undefined) return null;
    const ttl = Math.min(this.memoryCache.ttl || Infinity, entry.expiresAt - Date.now());
    if (ttl <= 0) return null;
    this.memoryCache.set(key, entry.data, { ttl });
    return entry.data;
  }
  /** @param {Array<{key: string, data: unknown, ttl?: number}>} entries @param {number} [ttl] */
  async setMany(entries, ttl) {
    if (!Array.isArray(entries) || entries.length === 0) return;
    /** @type {Array<{key: string, data: unknown, ttl?: number}>} */
    const persistentEntries = [];
    const defaultDiskTtl = this.config.persistent?.ttl ?? 86400000;
    for (const item of entries) {
      if (item.data === null || item.data === undefined) continue;
      const effectiveTtl = item.ttl ?? ttl;
      if (effectiveTtl !== undefined && effectiveTtl <= 0) {
        await this.delete(item.key);
        continue;
      }
      this.memoryCache.set(item.key, item.data, { ttl: effectiveTtl ?? this.memoryCache.ttl });
      if (this.persistentCache) {
        persistentEntries.push({
          key: item.key,
          data: item.data,
          ttl: effectiveTtl ?? defaultDiskTtl,
        });
      }
    }
    if (this.persistentCache && persistentEntries.length > 0) {
      await this.persistentCache.setMany(persistentEntries);
    }
  }
  /** @param {string[]} keys @returns {Promise<Map<string, unknown>>} */
  async getMany(keys) {
    /** @type {Map<string, unknown>} */
    const found = new Map();
    if (!Array.isArray(keys) || keys.length === 0) return found;
    /** @type {string[]} */
    const missed = [];
    for (const key of new Set(keys)) {
      const memory = this.memoryCache.get(key);
      if (memory !== undefined) found.set(key, memory);
      else missed.push(key);
    }
    if (missed.length === 0 || !this.persistentCache) return found;
    const diskEntries = await this.persistentCache.getEntries(missed);
    const now = Date.now();
    for (const [key, entry] of diskEntries) {
      if (entry.data === null || entry.data === undefined) continue;
      const ttl = Math.min(this.memoryCache.ttl || Infinity, entry.expiresAt - now);
      if (ttl <= 0) continue;
      this.memoryCache.set(key, entry.data, { ttl });
      found.set(key, entry.data);
    }
    return found;
  }
  /** @param {string} key */
  async has(key) {
    return (
      this.memoryCache.has(key) || (this.persistentCache ? this.persistentCache.has(key) : false)
    );
  }
  /** @param {string} key */
  async delete(key) {
    const memoryDeleted = this.memoryCache.delete(key);
    const diskDeleted = this.persistentCache ? await this.persistentCache.delete(key) : false;
    return memoryDeleted || diskDeleted;
  }
  async clear() {
    this.memoryCache.clear();
    if (this.persistentCache) await this.persistentCache.clear();
  }
  async getStats() {
    return {
      memory: {
        size: this.memoryCache.size,
        maxSize: this.memoryCache.max,
        maxBytes: this.memoryCache.maxSize,
        calculatedSize: this.memoryCache.calculatedSize || 0,
        ttl: this.memoryCache.ttl,
        itemCount: this.memoryCache.size,
      },
      persistent: {
        enabled: !!this.persistentCache,
        ...(this.persistentCache ? await this.persistentCache.getStats() : {}),
      },
    };
  }
  getConfig() {
    return {
      ...this.config,
      memory: {
        maxSize: this.memoryCache.max,
        maxBytes: this.memoryCache.maxSize,
        ttl: this.memoryCache.ttl,
      },
    };
  }
}
module.exports = CacheManager;
