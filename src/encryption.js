// Versioned authenticated chunks; terminal marker detects truncation and reordering.
const encoder = new TextEncoder(), decoder = new TextDecoder('utf-8', { fatal: true });
const MAGIC = encoder.encode('LCWENC1\n'), CHUNK = 1024 * 1024;
const iterations = 310000;
const b64 = bytes => btoa(String.fromCharCode(...bytes));
const unb64 = value => Uint8Array.from(atob(value), c => c.charCodeAt(0));
function size(n) { const value = new Uint8Array(4); new DataView(value.buffer).setUint32(0, n); return value; }
async function keyFor(passphrase, salt, rounds) {
  if (typeof passphrase !== 'string' || passphrase.length < 12) throw new Error('PASSPHRASE_MIN_12');
  if (!globalThis.crypto?.subtle) throw new Error('HTTPS_REQUIRED_FOR_ENCRYPTION');
  const material = await crypto.subtle.importKey('raw', encoder.encode(passphrase), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: rounds }, material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
function params(header, prefix, index, terminal) {
  const iv = new Uint8Array(12); iv.set(prefix); new DataView(iv.buffer).setUint32(8, index);
  const aad = new Uint8Array(header.length + 5); aad.set(header); aad.set(size(index), header.length); aad[aad.length - 1] = terminal;
  return { name: 'AES-GCM', iv, additionalData: aad };
}
export class ByteReader {
  constructor(iterable) { this.iterator = iterable[Symbol.asyncIterator](); this.chunk = new Uint8Array(); this.at = 0; }
  async read(n, optional = false) {
    const out = new Uint8Array(n); let used = 0;
    while (used < n) {
      if (this.at === this.chunk.length) { const next = await this.iterator.next(); if (next.done) { if (!used && optional) return null; throw new Error('TRUNCATED_PACKAGE'); } this.chunk = next.value; this.at = 0; }
      const take = Math.min(n - used, this.chunk.length - this.at); out.set(this.chunk.subarray(this.at, this.at + take), used); this.at += take; used += take;
    }
    return out;
  }
}
export async function* blobChunks(blob) { for (let i = 0; i < blob.size; i += CHUNK) yield new Uint8Array(await blob.slice(i, i + CHUNK).arrayBuffer()); }
async function* fixedChunks(iterable) {
  let output = new Uint8Array(CHUNK), used = 0;
  for await (const data of iterable) {
    for (let at = 0; at < data.length;) { const n = Math.min(CHUNK - used, data.length - at); output.set(data.subarray(at, at + n), used); used += n; at += n; if (used === CHUNK) { yield output; output = new Uint8Array(CHUNK); used = 0; } }
  }
  if (used) yield output.slice(0, used);
}
export async function encryptPackage(iterable, passphrase, progress = () => {}) {
  const salt = crypto.getRandomValues(new Uint8Array(16)), prefix = crypto.getRandomValues(new Uint8Array(8));
  const header = encoder.encode(JSON.stringify({ schema: 'lcw.encrypted/1', cipher: 'AES-256-GCM', kdf: 'PBKDF2-SHA256', iterations, salt: b64(salt), prefix: b64(prefix), chunk_bytes: CHUNK }));
  const key = await keyFor(passphrase, salt, iterations), parts = [new Blob([MAGIC, size(header.length), header])]; let index = 0, bytes = 0;
  const seal = async (data, terminal) => {
    if (index >= 0xffffffff) throw new Error('PACKAGE_TOO_LARGE');
    const cipher = await crypto.subtle.encrypt(params(header, prefix, index++, terminal), key, data);
    parts.push(new Blob([size(cipher.byteLength + 1), new Uint8Array([terminal]), cipher]));
  };
  for await (const chunk of fixedChunks(iterable)) { await seal(chunk, 0); bytes += chunk.length; progress(bytes); }
  await seal(new Uint8Array(), 1);
  return new Blob(parts, { type: 'application/octet-stream' });
}
export async function* decryptPackage(blob, passphrase) {
  const reader = new ByteReader(blobChunks(blob));
  if (decoder.decode(await reader.read(MAGIC.length)) !== 'LCWENC1\n') throw new Error('INVALID_PACKAGE');
  const n = new DataView((await reader.read(4)).buffer).getUint32(0); if (n > 4096) throw new Error('INVALID_HEADER');
  const header = await reader.read(n), config = JSON.parse(decoder.decode(header));
  if (config.schema !== 'lcw.encrypted/1' || config.cipher !== 'AES-256-GCM' || config.kdf !== 'PBKDF2-SHA256' || config.iterations !== iterations || config.chunk_bytes !== CHUNK) throw new Error('UNSUPPORTED_ENCRYPTION');
  const salt = unb64(config.salt), prefix = unb64(config.prefix); if (salt.length !== 16 || prefix.length !== 8) throw new Error('INVALID_HEADER');
  const key = await keyFor(passphrase, salt, iterations); let index = 0;
  while (true) {
    const frameSize = new DataView((await reader.read(4)).buffer).getUint32(0);
    if (frameSize < 17 || frameSize > CHUNK + 17) throw new Error('INVALID_FRAME');
    const frame = await reader.read(frameSize), terminal = frame[0]; if (terminal > 1 || index >= 0xffffffff) throw new Error('INVALID_FRAME');
    let plain;
    try { plain = new Uint8Array(await crypto.subtle.decrypt(params(header, prefix, index++, terminal), key, frame.subarray(1))); }
    catch { throw new Error('WRONG_PASSPHRASE_OR_DAMAGED_PACKAGE'); }
    if (terminal) {
      if (plain.length || await reader.read(1, true) !== null) throw new Error('INVALID_TERMINAL');
      return;
    }
    yield plain;
  }
}
