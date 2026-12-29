'use strict';

const fs = require('fs');
const { PassThrough, Readable, Transform, pipeline } = require('stream');
const zlib = require('zlib');
const defaults = require('../../config/cliDefaults.json');

const BGZF_EOF_HEX = '1f8b08040000000000ff0600424302001b0003000000000000000000';
/** @type {Buffer|undefined} */
let bgzfEof;

/** @returns {Buffer} */
function getBgzfEof() {
  if (!bgzfEof) bgzfEof = Buffer.from(BGZF_EOF_HEX, 'hex');
  return bgzfEof;
}

/** @param {Buffer} buf @returns {boolean} */
function isGzipBuffer(buf) {
  return buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b;
}

/** Detect SAM/BGZF extra subfield BC (FLG & 0x04, SI1=0x42, SI2=0x43, SLEN=2).
 * @param {Buffer} buf @returns {boolean} */
function isBgzfHeader(buf) {
  if (buf.length < 16 || !isGzipBuffer(buf) || (buf[3] & 0x04) === 0) return false;
  const xlen = buf.readUInt16LE(10);
  const end = Math.min(buf.length, 12 + xlen);
  for (let pos = 12; pos + 4 <= end;) {
    const si1 = buf[pos];
    const si2 = buf[pos + 1];
    const slen = buf.readUInt16LE(pos + 2);
    if (si1 === 0x42 && si2 === 0x43 && slen === 2) return true;
    pos += 4 + slen;
  }
  return false;
}

/** Track rolling 28-byte raw tail for BGZF streams and reject truncated streams on flush.
 * @returns {Transform} */
function createBgzfGuard() {
  /** @type {Buffer[]} */
  let headerChunks = [];
  let headerBytes = 0;
  let headerDone = false;
  let isBgzf = false;
  let tail = Buffer.alloc(0);

  return new Transform({
    transform(chunk, _encoding, callback) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (!headerDone) {
        headerChunks.push(buf);
        headerBytes += buf.length;
        if (headerBytes >= 12) {
          const hdr = Buffer.concat(headerChunks, headerBytes);
          const hasExtra = (hdr[3] & 0x04) !== 0;
          const needed = hasExtra ? 12 + hdr.readUInt16LE(10) : 12;
          if (!hasExtra || hdr.length >= needed) {
            isBgzf = hasExtra && isBgzfHeader(hdr);
            headerDone = true;
            headerChunks = [];
          }
        }
      }
      if (buf.length >= 28) {
        tail = Buffer.from(buf.subarray(buf.length - 28));
      } else if (buf.length > 0) {
        const combined = Buffer.concat([tail, buf]);
        tail = combined.length > 28 ? combined.subarray(combined.length - 28) : combined;
      }
      callback(null, buf);
    },
    flush(callback) {
      if (!headerDone && headerChunks.length) {
        isBgzf = isBgzfHeader(Buffer.concat(headerChunks, headerBytes));
      }
      if (isBgzf && (tail.length !== 28 || !tail.equals(getBgzfEof()))) {
        callback(new Error('Truncated BGZF stream: missing 28-byte BGZF EOF marker'));
        return;
      }
      callback();
    },
  });
}

/** Peek at least `count` bytes from a single readable stream without losing data.
 * @param {Readable} stream @param {number} count
 * @returns {Promise<{head: Buffer, ended: boolean}>} */
function peekBytes(stream, count) {
  return new Promise((resolve, reject) => {
    /** @type {Buffer[]} */
    const chunks = [];
    let total = 0;
    const cleanup = () => {
      stream.off('data', onData);
      stream.off('end', onEnd);
      stream.off('error', onError);
    };
    /** @param {Buffer|string} chunk */
    const onData = (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      chunks.push(buf);
      total += buf.length;
      if (total >= count) {
        stream.pause();
        cleanup();
        resolve({ head: Buffer.concat(chunks, total), ended: false });
      }
    };
    const onEnd = () => {
      cleanup();
      resolve({ head: Buffer.concat(chunks, total), ended: true });
    };
    /** @param {Error} err */
    const onError = (err) => {
      cleanup();
      reject(err);
    };
    stream.on('data', onData);
    stream.once('end', onEnd);
    stream.once('error', onError);
  });
}

/** Open a file path or Readable once, peeking 2 magic bytes for gzip/BGZF decompression.
 * @param {string|Readable} source @returns {Promise<Readable>} */
async function openInputStream(source) {
  const raw = typeof source === 'string' ? fs.createReadStream(source) : source;
  const { head, ended } = await peekBytes(raw, 2);
  if (!isGzipBuffer(head)) {
    if (ended) return Readable.from(head.length ? [head] : []);
    raw.unshift(head);
    return raw;
  }
  const input = ended ? Readable.from([head]) : (raw.unshift(head), raw);
  const output = new PassThrough();
  pipeline(input, createBgzfGuard(), zlib.createGunzip(), output, () => {});
  return output;
}

/** Decode a plain or gzip/BGZF Buffer/string with BGZF EOF verification and size cap.
 * @param {Buffer|string} raw @param {number} [maxOutputLength] @returns {string} */
function decodeBufferMaybeGzip(raw, maxOutputLength = defaults.maxDecompressedInputBytes) {
  if (typeof raw === 'string') {
    if (Buffer.byteLength(raw, 'utf8') > maxOutputLength) {
      throw new Error(`Input exceeds maxOutputLength limit (${maxOutputLength} bytes)`);
    }
    return raw;
  }
  if (isGzipBuffer(raw)) {
    if (
      isBgzfHeader(raw) &&
      (raw.length < 28 || !raw.subarray(raw.length - 28).equals(getBgzfEof()))
    ) {
      throw new Error('Truncated BGZF stream: missing 28-byte BGZF EOF marker');
    }
    return zlib.gunzipSync(raw, { maxOutputLength }).toString('utf8');
  }
  if (raw.length > maxOutputLength) {
    throw new Error(`Input exceeds maxOutputLength limit (${maxOutputLength} bytes)`);
  }
  return raw.toString('utf8');
}

/** Read a plain or gzip/BGZF text file with a bounded decompressed output size cap.
 * @param {string} filePath
 * @param {{maxOutputLength?: number, readFile?: (p: string) => Promise<Buffer|string>}} [options]
 * @returns {Promise<string>} */
async function readTextMaybeGzip(filePath, options = {}) {
  const { maxOutputLength = defaults.maxDecompressedInputBytes, readFile = fs.promises.readFile } =
    options;
  const raw = await readFile(filePath);
  return decodeBufferMaybeGzip(raw, maxOutputLength);
}

/** Synchronously read a plain or gzip/BGZF text file with a bounded output size cap.
 * @param {string} filePath @param {{maxOutputLength?: number}} [options] @returns {string} */
function readTextMaybeGzipSync(filePath, options = {}) {
  const { maxOutputLength = defaults.maxDecompressedInputBytes } = options;
  return decodeBufferMaybeGzip(fs.readFileSync(filePath), maxOutputLength);
}

module.exports = {
  openInputStream,
  readTextMaybeGzip,
  readTextMaybeGzipSync,
  decodeBufferMaybeGzip,
  isGzipBuffer,
  isBgzfHeader,
};
