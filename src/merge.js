import { iterRecords, InputError } from './parser.js';
export const MERGE_VERSION = 'minute-sequence-1-browser.1';
export const BUCKET_LIMIT = 2000;
const WEIGHT_LIMIT = 2 * 1024 * 1024;

function subsequence(small, large, reverse) {
  const found = []; let at = reverse ? large.length - 1 : 0;
  for (let i = reverse ? small.length - 1 : 0; reverse ? i >= 0 : i < small.length; i += reverse ? -1 : 1) {
    while (at >= 0 && at < large.length && large[at] !== small[i]) at += reverse ? -1 : 1;
    if (at < 0 || at >= large.length) return null;
    found.push(at); at += reverse ? -1 : 1;
  }
  return reverse ? found.reverse() : found;
}
export function align(old, incoming) {
  if (old.length > BUCKET_LIMIT || incoming.length > BUCKET_LIMIT) return { mapping: [], reason: 'dense_minute' };
  if (old.length === incoming.length && old.every((v, i) => v === incoming[i])) return { mapping: incoming.map((_, i) => [i, i]), reason: null };
  if (!old.length) return { mapping: [], reason: null };
  for (const [small, large, flip] of [[incoming, old, false], [old, incoming, true]]) {
    const early = subsequence(small, large, false);
    if (early !== null) {
      const late = subsequence(small, large, true);
      return early.every((v, i) => v === late[i])
        ? { mapping: early.map((v, i) => flip ? [v, i] : [i, v]), reason: null }
        : { mapping: [], reason: 'repeated_sequence' };
    }
  }
  const counts = xs => { const m = new Map(); for (const x of xs) m.set(x, (m.get(x) || 0) + 1); return m; };
  const oc = counts(old), nc = counts(incoming), common = [...oc.keys()].filter(x => nc.has(x));
  if (!common.length) return { mapping: [], reason: 'content_conflict' };
  if (common.some(x => oc.get(x) !== 1 || nc.get(x) !== 1)) return { mapping: [], reason: 'repeated_sequence' };
  const positions = new Map(old.map((x, i) => [x, i]));
  const mapping = incoming.flatMap((x, i) => positions.has(x) ? [[i, positions.get(x)]] : []);
  if (mapping.length < 2 || mapping.some((x, i) => i && x[1] <= mapping[i - 1][1])) return { mapping: [], reason: 'weak_or_reordered_overlap' };
  const pairs = [[-1, -1], ...mapping, [incoming.length, old.length]];
  if (pairs.some((p, i) => i && p[0] - pairs[i - 1][0] > 1 && p[1] - pairs[i - 1][1] > 1)) return { mapping: [], reason: 'possible_replacement' };
  return { mapping, reason: null };
}

// Ordered sources only in W0. Detect regressions instead of silently merging out of order.
async function* buckets(blob, options, names, aliases = {}) {
  let bucket = null, previous = '';
  for await (const row of iterRecords(blob, options)) {
    if (row.kind !== 'message' && row.kind !== 'system') continue;
    const stamp = row.timestamp_local;
    if (stamp < previous) throw new InputError('UNSORTED_SOURCE', 'W0 requires nondecreasing message timestamps');
    previous = stamp;
    if (row.sender !== null) names.add(row.sender);
    if (names.size > 1000) throw new InputError('TOO_MANY_PARTICIPANTS');
    if (!bucket || bucket.stamp !== stamp) {
      if (bucket) yield bucket;
      bucket = { stamp, count: 0, weight: 0, keys: [] };
    }
    bucket.count++; for (const unused of row.content) bucket.weight++;
    if (bucket.count > BUCKET_LIMIT || bucket.weight > WEIGHT_LIMIT) bucket.keys = null;
    if (bucket.keys) bucket.keys.push(JSON.stringify([row.kind, Object.hasOwn(aliases, row.sender) ? aliases[row.sender] : row.sender, row.content]));
  }
  if (bucket) yield bucket;
}
export async function mergeSummary(existing, incoming, options = {}) {
  const aliases = options.aliases || {};
  if (Object.getPrototypeOf(aliases) !== Object.prototype || Object.values(aliases).some(v => typeof v !== 'string')) throw new InputError('INVALID_ALIASES');
  const oldNames = new Set(), newNames = new Set();
  const oldIter = buckets(existing, { ...options, onRead: (n, t) => options.onRead?.(n, t, 'existing') }, oldNames)[Symbol.asyncIterator]();
  const newIter = buckets(incoming, { ...options, onRead: (n, t) => options.onRead?.(n, t, 'incoming') }, newNames, aliases)[Symbol.asyncIterator]();
  let a = await oldIter.next(), b = await newIter.next();
  const result = { existing: 0, incoming: 0, overlap: 0, added: 0, pending: 0, preserved_old: 0, conflict_minutes: 0, conflict_reasons: {}, missing_aliases: [], status: 'ready', published: false };
  let minutes = 0;
  while (!a.done || !b.done) {
    if (b.done || !a.done && a.value.stamp < b.value.stamp) {
      result.existing += a.value.count; result.preserved_old += a.value.count; a = await oldIter.next(); continue;
    }
    const old = !a.done && a.value.stamp === b.value.stamp ? a.value : null;
    const next = b.value;
    const plan = !next.keys || old && !old.keys ? { mapping: [], reason: 'dense_minute' } : align(old?.keys || [], next.keys);
    result.incoming += next.count;
    if (old) { result.existing += old.count; result.preserved_old += old.count - plan.mapping.length; }
    if (plan.reason) {
      result.pending += next.count; result.conflict_minutes++;
      result.conflict_reasons[plan.reason] = (result.conflict_reasons[plan.reason] || 0) + 1;
    } else { result.overlap += plan.mapping.length; result.added += next.count - plan.mapping.length; }
    if (old) a = await oldIter.next();
    b = await newIter.next(); minutes++;
    if (minutes > 0 && minutes % 1000 === 0) options.onMerge?.(minutes);
  }
  for (const [from, to] of Object.entries(aliases)) if (!newNames.has(from) || !oldNames.has(to) && from !== to) throw new InputError('INVALID_ALIASES');
  result.missing_aliases = [...newNames].filter(n => !oldNames.has(n) && !Object.hasOwn(aliases, n)).map(() => 'unconfirmed-participant');
  result.identity_confirmation_required = result.incoming > 0 && result.overlap === 0;
  if (result.pending || result.missing_aliases.length || result.identity_confirmation_required) result.status = 'needs_review';
  result.candidate_total = result.existing + result.added;
  result.minutes_compared = minutes;
  return result;
}
