import { openDB, get, all, put, writeRows, readRows, deleteGeneration, transaction } from './db.js';
import { iterRecords, PARSER_VERSION, InputError } from './parser.js';
import { align, MERGE_VERSION, BUCKET_LIMIT } from './merge.js';
export const uid = () => globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
const fail = code => { throw new InputError(code); };
async function* groups(db, generation) {
  let current = null;
  for await (const row of readRows(db, generation)) {
    if (!current || current.stamp !== row.stamp) { if (current) yield current; current = { stamp: row.stamp, rows: [], weight: 0 }; }
    current.rows.push(row); current.weight += row.content.length;
    if (current.rows.length > BUCKET_LIMIT || current.weight > 2 * 1024 * 1024) fail('DENSE_MINUTE_UNSUPPORTED');
  }
  if (current) yield current;
}
export async function listStories(owner = 'local') { const db = await openDB(); try { return (await all(db, 'stories')).filter(x => (x.owner || 'local') === owner); } finally { db.close(); } }
export async function createStory(title, owner = 'local') {
  if (typeof title !== 'string' || !title.trim() || title.length > 120) fail('INVALID_TITLE');
  const story = { id: uid(), owner, title: title.trim(), revision: 0, head: null, sources: [], participants: [], created: new Date().toISOString() };
  const db = await openDB(); try { await put(db, 'stories', story); } finally { db.close(); } return story;
}
export async function importStory({ storyId, blob, aliases = {}, confirmIdentity = false, preserveConflicts = false }, progress = () => {}, check = () => {}) {
  const db = await openDB(), sourceId = uid(), output = uid();
  let committed = false;
  try {
    const story = await get(db, 'stories', storyId); if (!story) fail('STORY_NOT_FOUND');
    if (!(blob instanceof Blob) || !blob.size) fail('EMPTY_SOURCE');
    if (blob.size > 256 * 1024 * 1024) fail('FIRST_VERSION_SOURCE_LIMIT_256_MIB');
    if (!aliases || Object.getPrototypeOf(aliases) !== Object.prototype || Object.values(aliases).some(v => typeof v !== 'string')) fail('INVALID_ALIASES');
    let batch = [], batchWeight = 0, rank = 0, previous = '', review = 0, bytes = 0, minuteCount = 0, minuteWeight = 0;
    const participants = new Set();
    for await (const row of iterRecords(blob, { onRead: (n, total) => { bytes = n; progress({ stage: 'parsing', bytes: n, total }); check(); } })) {
      check();
      if (row.kind === 'unknown' || row.metadata.unquoted_continuation || row.metadata.unterminated_quote) review++;
      if (!['message', 'system'].includes(row.kind)) continue;
      if (row.timestamp_local < previous) fail('UNSORTED_SOURCE');
      if (row.timestamp_local !== previous) { minuteCount = 0; minuteWeight = 0; }
      minuteCount++; minuteWeight += row.content.length;
      if (minuteCount > BUCKET_LIMIT || minuteWeight > 2 * 1024 * 1024) fail('DENSE_MINUTE_UNSUPPORTED');
      previous = row.timestamp_local;
      if (row.sender !== null) participants.add(row.sender);
      if (participants.size > 1000) fail('TOO_MANY_PARTICIPANTS');
      const sender = Object.hasOwn(aliases, row.sender) ? aliases[row.sender] : row.sender;
      batch.push({ generation: sourceId, stamp: row.timestamp_local, rank: rank++, id: `${sourceId}:${rank}`, source: sourceId, kind: row.kind, sender, content: row.content, metadata: row.metadata, byte_start: row.byte_start, byte_end: row.byte_end });
      batchWeight += row.content.length * 2 + 512;
      if (batch.length >= 2000 || batchWeight >= 2 * 1024 * 1024) { await writeRows(db, batch); batch = []; batchWeight = 0; }
    }
    if (batch.length) await writeRows(db, batch);
    if (!rank) fail('NO_READABLE_MESSAGES');
    for (const [from, to] of Object.entries(aliases)) if (!participants.has(from) || !story.participants.includes(to) && from !== to) fail('INVALID_ALIASES');
    const missing = story.head ? [...participants].filter(n => !story.participants.includes(n) && !Object.hasOwn(aliases, n)) : [];
    if (missing.length) return { status: 'needs_review', reason: 'ALIASES_REQUIRED', participants: missing };
    let summary = { overlap: 0, added: 0, pending: 0, conflicts: 0, source_review: review }, pending = [];
    let generation = sourceId;
    if (story.head) {
      generation = output;
      const oldIt = groups(db, story.head)[Symbol.asyncIterator](), newIt = groups(db, sourceId)[Symbol.asyncIterator]();
      let a = await oldIt.next(), b = await newIt.next(), buffered = [], bufferedWeight = 0, minutes = 0;
      const save = async rows => {
        for (let i = 0; i < rows.length; i++) { buffered.push({ ...rows[i], generation: output, rank: i }); bufferedWeight += rows[i].content.length * 2 + 512; }
        if (buffered.length >= 2000 || bufferedWeight >= 2 * 1024 * 1024) { await writeRows(db, buffered); buffered = []; bufferedWeight = 0; }
      };
      while (!a.done || !b.done) {
        check();
        if (b.done || !a.done && a.value.stamp < b.value.stamp) { await save(a.value.rows); a = await oldIt.next(); continue; }
        const old = !a.done && a.value.stamp === b.value.stamp ? a.value.rows : [], incoming = b.value.rows;
        const key = r => JSON.stringify([r.kind, r.sender, r.content]);
        const plan = align(old.map(key), incoming.map(key));
        if (plan.reason && !preserveConflicts) {
          summary.pending += incoming.length; summary.conflicts++;
          if (pending.length < 20) pending.push({ stamp: b.value.stamp, reason: plan.reason, existing: old.length, incoming: incoming.length });
        } else if (plan.reason) { await save([...old, ...incoming]); summary.added += incoming.length; summary.conflicts++; }
        else {
          const mapped = new Map(plan.mapping), insertions = new Map();
          for (let i = 0; i < incoming.length; i++) if (!mapped.has(i)) {
            const next = plan.mapping.find(([index]) => index > i), at = next ? next[1] : old.length;
            const items = insertions.get(at) || []; items.push(incoming[i]); insertions.set(at, items); summary.added++;
          }
          const merged = [];
          for (let i = 0; i <= old.length; i++) { merged.push(...(insertions.get(i) || [])); if (i < old.length) merged.push(old[i]); }
          summary.overlap += plan.mapping.length; await save(merged);
        }
        if (old.length) a = await oldIt.next(); b = await newIt.next();
        if (++minutes % 500 === 0) progress({ stage: 'matching', minutes });
      }
      if (buffered.length) await writeRows(db, buffered);
      if (summary.pending || !summary.overlap && !confirmIdentity) return { status: 'needs_review', reason: summary.pending ? 'SEQUENCE_CONFLICT' : 'IDENTITY_REQUIRED', summary, pending };
    } else summary.added = rank;
    if (story.head && !summary.added && !summary.pending) return { status: 'no_change', story, summary };
    check();
    const updated = { ...story, head: generation, revision: story.revision + 1, sources: [...story.sources, sourceId], participants: [...new Set([...story.participants, ...[...participants].map(n => Object.hasOwn(aliases, n) ? aliases[n] : n)])], updated: new Date().toISOString(), parser: PARSER_VERSION, merge_rule: MERGE_VERSION, last_import: summary, count: (story.count || 0) + summary.added };
    await transaction(db, ['stories', 'sources'], 'readwrite', tx => {
      const req = tx.objectStore('stories').get(story.id);
      req.onsuccess = () => {
        if (req.result.revision !== story.revision) { tx.abort(); return; }
        tx.objectStore('sources').put({ id: sourceId, blob, bytes: blob.size, parser: PARSER_VERSION, aliases, confirmIdentity, preserveConflicts });
        tx.objectStore('stories').put(updated);
      };
    });
    committed = true;
    // Previous generation remains recoverable until a later explicit cleanup feature.
    if (generation !== sourceId) await deleteGeneration(db, sourceId);
    return { status: 'completed', story: updated, summary, bytes };
  } finally {
    if (!committed) { await deleteGeneration(db, sourceId).catch(() => {}); await deleteGeneration(db, output).catch(() => {}); }
    db.close();
  }
}
export async function readStory({ storyId, from = '', to = '', query = '', after = null, limit = 50 }, check = () => {}) {
  const db = await openDB();
  try {
    const story = await get(db, 'stories', storyId); if (!story?.head) return { items: [], done: true };
    if (after && after.generation !== story.head) fail('CURSOR_STALE');
    const items = []; let scanned = 0, last = null, done = true;
    for await (const row of readRows(db, story.head, { from, to: to ? to + '\uffff' : '\uffff', after: after ? [after.generation, after.stamp, after.rank] : null })) {
      check();
      if (after && (row.stamp < after.stamp || row.stamp === after.stamp && row.rank <= after.rank)) continue;
      last = { generation: story.head, stamp: row.stamp, rank: row.rank }; scanned++;
      if (!query || row.content.toLocaleLowerCase().includes(query.toLocaleLowerCase())) items.push(row);
      if (items.length >= Math.min(limit, 100) || scanned >= 10000) { done = false; break; }
    }
    return { items, done, after: last, scanned, revision: story.revision };
  } finally { db.close(); }
}
export async function analyzeStory({ storyId, from = '', to = '' }, progress = () => {}, check = () => {}) {
  const db = await openDB();
  try {
    const story = await get(db, 'stories', storyId); if (!story?.head) fail('NO_READABLE_MESSAGES');
    const cacheKey = `analysis:${story.head}:${from}:${to}`, cached = await get(db, 'settings', cacheKey);
    if (cached) return cached.value;
    const daily = {}, members = new Map(); let previous = null, count = 0;
    const segmenter = new Intl.Segmenter('zh-Hant', { granularity: 'word' });
    for await (const row of readRows(db, story.head)) {
      check(); const inside = (!from || row.stamp >= from) && (!to || row.stamp <= to + '\uffff');
      const minute = Date.parse(row.stamp + 'Z') / 60000; // Arithmetic on local wall-clock labels, not inferred UTC timestamps.
      const gap = previous ? minute - previous.minute : null;
      if (inside) {
        const day = row.stamp.slice(0, 10);
        if (!Object.hasOwn(daily, day) && Object.keys(daily).length >= 20000) fail('TOO_MANY_DAYS');
        const d = daily[day] ||= { messages: 0, events: 0, calls: 0, call_seconds: 0 };
        d[row.kind === 'message' ? 'messages' : 'events']++;
        if (row.metadata.message_type === 'call') { d.calls++; d.call_seconds += row.metadata.call_seconds; }
        if (row.sender !== null) {
          if (!members.has(row.sender)) members.set(row.sender, { messages: 0, starts: 0, words: new Map(), gaps: new Map() });
          const m = members.get(row.sender); m.messages++;
          if (!previous || gap >= 30) m.starts++;
          if (previous?.sender !== null && previous && previous.sender !== row.sender && gap >= 0) m.gaps.set(gap, (m.gaps.get(gap) || 0) + 1);
          if (row.metadata.message_type === 'text') for (const word of segmenter.segment(row.content)) if (word.isWordLike && word.segment.length > 1) m.words.set(word.segment, (m.words.get(word.segment) || 0) + 1);
          if (m.words.size > 100000) fail('WORD_VOCABULARY_LIMIT');
        }
        count++;
      }
      previous = { minute, sender: row.sender };
      if (count && count % 1000 === 0) progress({ stage: 'analyzing', records: count });
    }
    const people = [...members].map(([name, value]) => {
      const gaps = [...value.gaps].sort((a, b) => a[0] - b[0]), n = gaps.reduce((a, x) => a + x[1], 0);
      const percentile = p => { let seen = 0; for (const [gap, number] of gaps) { seen += number; if (seen >= Math.ceil(n * p)) return gap; } return null; };
      return { name, messages: value.messages, starts: value.starts, adjacent_switches: n, median_gap_minutes: percentile(.5), p90_gap_minutes: percentile(.9), words: [...value.words].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 30) };
    });
    const result = { schema: 'lcw.analysis/1', storyId, revision: story.revision, title: story.title, options: { from, to }, methods: { parser: PARSER_VERSION, merge: MERGE_VERSION, words: 'Intl.Segmenter zh-Hant wordlike length>1/browser-runtime-dependent', interaction: 'adjacent-switch-local-minutes/1; idle>=30; not read receipts or true reply time' }, count, daily, people };
    await put(db, 'settings', { id: cacheKey, value: result }); return result;
  } finally { db.close(); }
}
export async function saveReport(analysis) {
  const db = await openDB(); try { const report = { id: uid(), created: new Date().toISOString(), analysis }; await put(db, 'reports', report); return report; } finally { db.close(); }
}
export async function listReports() { const db = await openDB(); try { return await all(db, 'reports'); } finally { db.close(); } }
