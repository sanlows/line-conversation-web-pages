import { openDB, get, all, put, readRows, writeRows, deleteGeneration, transaction } from './db.js';
import { uid } from './workspace-engine.js';
import { ByteReader, blobChunks, encryptPackage, decryptPackage } from './encryption.js';
const encoder = new TextEncoder(), decoder = new TextDecoder('utf-8', { fatal: true });
function length(n) { const data = new Uint8Array(4); new DataView(data.buffer).setUint32(0, n); return data; }
async function* entry(type, payload, extra = {}) {
  const header = encoder.encode(JSON.stringify({ type, bytes: payload.size, ...extra })); yield length(header.length); yield header; yield* blobChunks(payload);
}
export async function exportSnapshot({ storyId, reportsOnly = true, passphrase }, progress = () => {}) {
  const db = await openDB();
  try {
    const story = await get(db, 'stories', storyId); if (!story) throw new Error('STORY_NOT_FOUND');
    if (!reportsOnly && !story.head) throw new Error('FULL_STORY_REQUIRED');
    const reports = (await all(db, 'reports')).filter(r => r.analysis.storyId === storyId);
    if (reportsOnly && !reports.length) throw new Error('SAVE_REPORT_FIRST');
    async function* archive() {
      yield* entry('manifest', new Blob([JSON.stringify({ schema: 'lcw.snapshot/1', mode: reportsOnly ? 'reports' : 'full', story: { ...story, head: null }, reports })]));
      if (!reportsOnly) {
        let batch = [];
        if (story.head) for await (const row of readRows(db, story.head)) { batch.push(row); if (batch.length >= 200) { yield* entry('messages', new Blob([JSON.stringify(batch)])); batch = []; } }
        if (batch.length) yield* entry('messages', new Blob([JSON.stringify(batch)]));
        for (const id of story.sources) { const source = await get(db, 'sources', id); if (!source?.blob) throw new Error('SOURCE_MISSING'); const { blob, ...meta } = source; yield* entry('source', blob, { meta }); }
      }
    }
    return { blob: await encryptPackage(archive(), passphrase, progress), revision: story.revision, storyId, mode: reportsOnly ? 'reports' : 'full', reportCount: reports.length };
  } finally { db.close(); }
}
export async function restoreSnapshot({ blob, passphrase, expectedStoryId = null, expectedRevision = null, owner = 'local' }, progress = () => {}) {
  const db = await openDB(), generation = uid(), sourceIds = new Map(); let published = false, manifest = null, messageCount = 0, previous = '', previousRank = -1;
  try {
    const reader = new ByteReader(decryptPackage(blob, passphrase)); let headerSize;
    while ((headerSize = await reader.read(4, true)) !== null) {
      const n = new DataView(headerSize.buffer).getUint32(0); if (n > 16384 || n < 2) throw new Error('INVALID_ARCHIVE');
      const header = JSON.parse(decoder.decode(await reader.read(n)));
      if (!Number.isSafeInteger(header.bytes) || header.bytes < 0 || header.bytes > 512 * 1024 * 1024) throw new Error('INVALID_ARCHIVE');
      if (header.type === 'source') {
        if (!manifest || manifest.mode !== 'full' || !header.meta || !manifest.story.sources.includes(header.meta.id) || sourceIds.has(header.meta.id)) throw new Error('INVALID_SOURCE_ENTRY');
        const parts = []; let remaining = header.bytes;
        while (remaining) { const chunk = await reader.read(Math.min(remaining, 1024 * 1024)); parts.push(new Blob([chunk])); remaining -= chunk.length; }
        const id = uid(); sourceIds.set(header.meta.id, id); await put(db, 'sources', { ...header.meta, id, blob: new Blob(parts) });
      } else {
        if (header.bytes > 16 * 1024 * 1024) throw new Error('ARCHIVE_ENTRY_TOO_LARGE');
        const payload = JSON.parse(decoder.decode(await reader.read(header.bytes)));
        if (header.type === 'manifest') {
          if (manifest || payload.schema !== 'lcw.snapshot/1' || !['reports', 'full'].includes(payload.mode) || typeof payload.story?.id !== 'string' || !Array.isArray(payload.story.sources) || !Array.isArray(payload.reports) || expectedStoryId && payload.story.id !== expectedStoryId) throw new Error('INVALID_MANIFEST');
          manifest = payload;
          if (expectedRevision !== null && payload.story.revision !== expectedRevision) throw new Error('REMOTE_REVISION_MISMATCH');
        } else if (header.type === 'messages') {
          if (!manifest || manifest.mode !== 'full' || !Array.isArray(payload) || payload.length > 200) throw new Error('INVALID_MESSAGES');
          const rows = payload.map(row => {
            if (typeof row.stamp !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(row.stamp) || row.stamp < previous || row.stamp === previous && row.rank <= previousRank || !Number.isSafeInteger(row.rank) || row.rank < 0 || typeof row.content !== 'string' || typeof row.id !== 'string' || !['message', 'system'].includes(row.kind) || row.sender !== null && typeof row.sender !== 'string') throw new Error('INVALID_MESSAGE');
            previous = row.stamp; previousRank = row.rank; messageCount++; return { ...row, generation };
          });
          await writeRows(db, rows); progress({ stage: 'restoring', records: messageCount });
        } else throw new Error('INVALID_ENTRY_TYPE');
      }
    }
    // Entire encrypted stream, including terminal authentication, has now been verified.
    if (!manifest || manifest.mode === 'full' && (sourceIds.size !== manifest.story.sources.length || messageCount !== (manifest.story.count || 0))) throw new Error('INCOMPLETE_SNAPSHOT');
    if (manifest.mode === 'full') {
      let batch = [];
      for await (const row of readRows(db, generation)) {
        if (!sourceIds.has(row.source)) throw new Error('SOURCE_REFERENCE_MISSING');
        batch.push({ ...row, source: sourceIds.get(row.source) });
        if (batch.length >= 500) { await writeRows(db, batch); batch = []; }
      }
      if (batch.length) await writeRows(db, batch);
    }
    const existing = await get(db, 'stories', manifest.story.id);
    // Never replace a different local working generation. Import as a separate local copy.
    const id = existing ? uid() : manifest.story.id;
    const story = { ...manifest.story, id, owner, title: manifest.story.title + (existing ? '（匯入副本）' : ''), head: manifest.mode === 'full' ? generation : null, sources: [...sourceIds.values()], remote_origin: manifest.story.id, reports_only: manifest.mode === 'reports' };
    await transaction(db, ['stories', 'reports'], 'readwrite', tx => {
      tx.objectStore('stories').put(story);
      for (const report of manifest.reports) {
        if (!report.analysis || report.analysis.storyId !== manifest.story.id) { tx.abort(); return; }
        tx.objectStore('reports').put({ ...report, id: uid(), analysis: { ...report.analysis, storyId: id } });
      }
    });
    published = true; return { status: 'completed', story, reports: manifest.reports.length, mode: manifest.mode };
  } finally {
    if (!published) {
      await deleteGeneration(db, generation).catch(() => {});
      await transaction(db, ['sources'], 'readwrite', tx => { for (const id of sourceIds.values()) tx.objectStore('sources').delete(id); }).catch(() => {});
    }
    db.close();
  }
}
