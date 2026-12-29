'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/** @typedef {{owner: string, key: string, data: unknown, expiresAt: number, createdAt: number}} Entry */
/** @typedef {{bytes: number, expiresAt: number, createdAt: number}} IndexEntry */
/** @typedef {{queue: Promise<unknown>, index: Map<string, IndexEntry>, generation: string,
 * scans: number, totalBytes: number, nextCleanup: number}} DirectoryState */

const OWNED = /^vl-[a-f0-9]{64}\.json$/;
const OWNER = 'variant-linker-cache-v1';
const OWNER_PREFIX = `{"owner":"${OWNER}",`;
const GENERATION_BYTES = 36;

/** @param {string} key @returns {string} */
function getFilename(key) {
  return `vl-${crypto.createHash('sha256').update(key).digest('hex')}.json`;
}

/** Open an owned cache file safely without following symlinks and verify descriptor identity.
 * @param {string} filePath
 * @returns {Promise<{handle: import('fs/promises').FileHandle, bytes: number} | null>}
 */
async function openVerifiedHandle(filePath) {
  if (!OWNED.test(path.basename(filePath))) return null;
  /** @type {import('fs/promises').FileHandle | undefined} */
  let handle;
  try {
    const flags =
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
    handle = await fs.promises.open(filePath, flags);
    const info = await handle.stat({ bigint: true });
    if (!info.isFile()) {
      await handle.close().catch(() => {});
      return null;
    }
    // Windows lacks O_NOFOLLOW: reject symlinks and verify the pathname still names
    // the opened descriptor. Subsequent reads use only that descriptor, never the path.
    const pathname = await fs.promises.lstat(filePath, { bigint: true });
    // Windows lstat reports device zero even when descriptor stat reports the volume ID.
    if (
      pathname.isSymbolicLink() ||
      !pathname.isFile() ||
      (pathname.dev !== 0n && info.dev !== pathname.dev) ||
      info.ino !== pathname.ino ||
      (!fs.constants.O_NOFOLLOW && info.ino === 0n)
    ) {
      await handle.close().catch(() => {});
      return null;
    }
    return { handle, bytes: Number(info.size) };
  } catch {
    await handle?.close().catch(() => {});
    return null;
  }
}

/** @param {string} filePath @returns {Promise<{entry: Entry, bytes: number} | null>} */
async function readCacheFileWithSize(filePath) {
  const opened = await openVerifiedHandle(filePath);
  if (!opened) return null;
  const { handle, bytes } = opened;
  try {
    const entry = JSON.parse(await handle.readFile('utf8'));
    if (
      entry?.owner !== OWNER ||
      typeof entry.key !== 'string' ||
      !Number.isFinite(entry.expiresAt) ||
      !Number.isFinite(entry.createdAt) ||
      !Object.hasOwn(entry, 'data') ||
      path.basename(filePath) !== getFilename(entry.key)
    )
      return null;
    return { entry, bytes };
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => {});
  }
}

/** @param {string} filePath @returns {Promise<Entry | null>} */
async function readCacheFile(filePath) {
  return (await readCacheFileWithSize(filePath))?.entry ?? null;
}

/** Fast ownership verification reading only the leading header bytes before unlinking.
 * Falls back to full validation if the JSON key order differs.
 * @param {string} filePath @returns {Promise<boolean>}
 */
async function isOwnedFile(filePath) {
  const opened = await openVerifiedHandle(filePath);
  if (!opened) return false;
  const { handle } = opened;
  try {
    const probe = Buffer.alloc(OWNER_PREFIX.length);
    const { bytesRead } = await handle.read(probe, 0, probe.length, 0);
    if (bytesRead === OWNER_PREFIX.length && probe.toString('utf8') === OWNER_PREFIX) return true;
  } catch {
    return false;
  } finally {
    await handle.close().catch(() => {});
  }
  return (await readCacheFile(filePath)) !== null;
}

/** Collect a complete candidate before changing shared index state.
 * @param {string} cacheDir
 * @param {DirectoryState} state
 * @returns {Promise<{index: Map<string, IndexEntry>, totalBytes: number}>}
 */
async function collectIndex(cacheDir, state) {
  state.scans++;
  /** @type {Map<string, IndexEntry>} */
  const index = new Map();
  let totalBytes = 0;
  for (const name of await fs.promises.readdir(cacheDir)) {
    if (!OWNED.test(name)) continue;
    const filePath = path.join(cacheDir, name);
    const read = await readCacheFileWithSize(filePath);
    if (!read) continue;
    index.set(name, {
      bytes: read.bytes,
      expiresAt: read.entry.expiresAt,
      createdAt: read.entry.createdAt,
    });
    totalBytes += read.bytes;
  }
  // Rebuild creation order once when another process changed the directory.
  return {
    index: new Map([...index].sort((a, b) => a[1].createdAt - b[1].createdAt)),
    totalBytes,
  };
}

/** @param {string} cacheDir @returns {Promise<string>} */
async function readGeneration(cacheDir) {
  try {
    return await fs.promises.readFile(path.join(cacheDir, '.generation'), 'utf8');
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') return '';
    throw error;
  }
}

/** @param {string} cacheDir @returns {Promise<void>} */
async function assertNoMutation(cacheDir) {
  try {
    await fs.promises.lstat(path.join(cacheDir, '.lock'));
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') return;
    throw error;
  }
  throw new Error('Cache mutation in progress; statistics snapshot was not refreshed');
}

/** @param {string} filePath @param {string} serialized @returns {Promise<void>} */
async function writeCacheFileAtomic(filePath, serialized) {
  const temporary = `${filePath}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.promises.writeFile(temporary, serialized, {
      encoding: 'utf8',
      flag: 'wx',
      mode: 0o600,
    });
    await fs.promises.rename(temporary, filePath);
  } finally {
    await fs.promises.unlink(temporary).catch(() => {});
  }
}

/** @param {string} cacheDir @param {DirectoryState} state @param {string} name
 * @returns {Promise<boolean>} True if a file was unlinked.
 */
async function removeOwnedEntry(cacheDir, state, name) {
  const filePath = path.join(cacheDir, name);
  let unlinked = false;
  if (await isOwnedFile(filePath)) {
    await fs.promises.unlink(filePath);
    unlinked = true;
  }
  state.totalBytes -= state.index.get(name)?.bytes || 0;
  state.index.delete(name);
  return unlinked;
}

/** @param {string} cacheDir @param {DirectoryState} state @param {number} now
 * @returns {Promise<boolean>} True if any entry was unlinked.
 */
async function sweepExpiredEntries(cacheDir, state, now) {
  let mutated = false;
  for (const [existing, metadata] of [...state.index]) {
    if (metadata.expiresAt <= now) {
      if (await removeOwnedEntry(cacheDir, state, existing)) mutated = true;
    }
  }
  return mutated;
}

/** Read multiple non-expired entries concurrently with bounded parallelism.
 * @param {string} cacheDir
 * @param {string[]} keys
 * @param {number} [concurrency]
 * @returns {Promise<Map<string, Entry>>}
 */
async function readEntriesBatch(cacheDir, keys, concurrency = 32) {
  /** @type {Map<string, Entry>} */
  const found = new Map();
  const uniqueKeys = [...new Set(keys)];
  const now = Date.now();
  for (let i = 0; i < uniqueKeys.length; i += concurrency) {
    const slice = uniqueKeys.slice(i, i + concurrency);
    const results = await Promise.all(
      slice.map((key) => readCacheFile(path.join(cacheDir, getFilename(key))))
    );
    for (let j = 0; j < slice.length; j++) {
      const entry = results[j];
      if (entry && entry.expiresAt > now) found.set(slice[j], entry);
    }
  }
  return found;
}

module.exports = {
  OWNED,
  OWNER,
  OWNER_PREFIX,
  GENERATION_BYTES,
  getFilename,
  openVerifiedHandle,
  readCacheFileWithSize,
  readCacheFile,
  isOwnedFile,
  collectIndex,
  readGeneration,
  assertNoMutation,
  writeCacheFileAtomic,
  removeOwnedEntry,
  sweepExpiredEntries,
  readEntriesBatch,
};
