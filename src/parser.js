// Browser port of line-text-0.1.1 semantics. No timezone inference or raw-text reporting.
export const PARSER_VERSION = 'line-text-0.1.1-browser.1';
export const MAX_RECORD_BYTES = 8 * 1024 * 1024;
export class InputError extends Error {
  constructor(code, detail = '') { super(detail || code); this.code = code; }
}
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function parseDate(text) {
  let m = /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2})\/(\d{2})\/(\d{4})$/.exec(text);
  let y, month, day;
  if (m) [, , month, day, y] = m;
  else {
    m = /^(\d{4})[/.](\d{1,2})[/.](\d{1,2})(?:[（(][^）)]+[）)])?$/.exec(text);
    if (!m) return null;
    [, y, month, day] = m;
  }
  y = Number(y); month = Number(month); day = Number(day);
  const leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
  if (y < 1 || month < 1 || month > 12 || day < 1 || day > [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]) return null;
  return `${String(y).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}
export function parseClock(text) {
  const m = /^(?:(上午|下午))?(\d{1,2}):(\d{2})(AM|PM)?$/.exec(text);
  if (!m) return null;
  let [, zh, hour, minute, en] = m;
  hour = Number(hour); minute = Number(minute);
  if (minute > 59 || (zh && en)) return null;
  if (zh || en) {
    if (hour < 1 || hour > 12) return null;
    hour = hour % 12 + (zh === '下午' || en === 'PM' ? 12 : 0);
  } else if (hour > 23) return null;
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}
function metadata(text) {
  const labels = { '[貼圖]': 'sticker', '[Sticker]': 'sticker', '[照片]': 'photo', '[Photo]': 'photo', '[影片]': 'video', '[Video]': 'video' };
  const result = { message_type: Object.hasOwn(labels, text.trim()) ? labels[text.trim()] : 'text' };
  const call = /(?:通話時間|Call time|Call duration)\s*[:：]?\s*(\d{1,3}:\d{2}(?::\d{2})?)/i.exec(text);
  if (call) {
    const fields = call[1].split(':').map(Number);
    if (fields.slice(1).every(n => n < 60)) Object.assign(result, { message_type: 'call', call_seconds: fields.reduce((a, b) => a * 60 + b, 0) });
  }
  return result;
}

// Split bytes, not decoded chunks: UTF-8 codepoints and CRLF can cross any chunk boundary.
export async function* byteLines(blob, { chunkBytes = 256 * 1024, onRead = () => {} } = {}) {
  if (!Number.isInteger(chunkBytes) || chunkBytes < 1 || chunkBytes > 1024 * 1024) throw new InputError('INVALID_CHUNK_SIZE');
  let parts = [], length = 0, offset = 0, number = 0;
  function append(part) {
    length += part.length;
    if (length > MAX_RECORD_BYTES) throw new InputError('LINE_TOO_LARGE');
    parts.push(part);
  }
  function emit() {
    const raw = new Uint8Array(length);
    let at = 0;
    for (const part of parts) { raw.set(part, at); at += part.length; }
    const result = { raw, start: offset, end: offset + length, number: ++number };
    offset += length; parts = []; length = 0;
    return result;
  }
  for (let position = 0; position < blob.size; position += chunkBytes) {
    const chunk = new Uint8Array(await blob.slice(position, position + chunkBytes).arrayBuffer());
    let start = 0;
    for (let i = 0; i < chunk.length; i++) if (chunk[i] === 10) {
      append(chunk.subarray(start, i + 1)); yield emit(); start = i + 1;
    }
    if (start < chunk.length) append(chunk.subarray(start));
    onRead(Math.min(position + chunkBytes, blob.size), blob.size);
  }
  if (length) yield emit();
}

export async function* iterRecords(blob, options = {}) {
  let currentDate = null, pending = null, quoted = false;
  function finish() {
    Object.assign(pending.metadata, metadata(pending.content));
    const record = pending; pending = null; return record;
  }
  for await (const line of byteLines(blob, options)) {
    let text;
    try { text = decoder.decode(line.raw); } catch { throw new InputError('INVALID_UTF8', `Invalid UTF-8 at line ${line.number}`); }
    if (line.start === 0 && text.startsWith('\ufeff')) text = text.slice(1);
    text = text.replace(/[\r\n]+$/, '');
    const a = text.indexOf('\t'), b = a < 0 ? -1 : text.indexOf('\t', a + 1);
    const clock = a < 0 ? null : parseClock(text.slice(0, a));
    const day = parseDate(text);
    const base = { byte_start: line.start, byte_end: line.end, line_start: line.number, line_end: line.number, kind: '', timestamp_local: null, sender: null, content: text, metadata: {} };
    if (pending && quoted) {
      if (line.end - pending.byte_start > MAX_RECORD_BYTES) throw new InputError('RECORD_TOO_LARGE');
      pending.content += '\n' + text; pending.byte_end = line.end; pending.line_end = line.number;
      quoted = !text.endsWith('"');
    } else if (day || clock || !text) {
      if (pending) yield finish();
      if (day) { currentDate = day; yield { ...base, kind: 'date' }; }
      else if (clock && b >= 0 && text.slice(a + 1, b) && currentDate) {
        const content = text.slice(b + 1);
        pending = { ...base, kind: 'message', timestamp_local: `${currentDate}T${clock}`, sender: text.slice(a + 1, b), content };
        quoted = content.startsWith('"') && !content.endsWith('"');
      } else if (clock && currentDate && (b < 0 || b === a + 1)) {
        yield { ...base, kind: 'system', timestamp_local: `${currentDate}T${clock}`, metadata: { reason: 'senderless_event' } };
      } else yield { ...base, kind: text ? 'unknown' : 'blank' };
    } else if (pending) {
      if (line.end - pending.byte_start > MAX_RECORD_BYTES) throw new InputError('RECORD_TOO_LARGE');
      pending.content += '\n' + text; pending.byte_end = line.end; pending.line_end = line.number;
      pending.metadata.unquoted_continuation = true;
    } else {
      const header = line.number === 1 && text.startsWith('[LINE]') || line.number <= 3 && ['Saved on:', '儲存日期：', '儲存日期:'].some(s => text.startsWith(s));
      yield { ...base, kind: header ? 'header' : 'unknown' };
    }
  }
  if (pending) {
    if (quoted) pending.metadata.unterminated_quote = true;
    yield finish();
  }
}

export async function parseSummary(blob, options = {}) {
  const kinds = {}, daily = {};
  let lines = 0, records = 0, nextByte = 0, review = 0;
  for await (const row of iterRecords(blob, options)) {
    if (row.byte_start !== nextByte) throw new InputError('SOURCE_COVERAGE_GAP');
    nextByte = row.byte_end; lines = row.line_end; records++;
    kinds[row.kind] = (kinds[row.kind] || 0) + 1;
    if (row.kind === 'unknown' || row.metadata.unquoted_continuation || row.metadata.unterminated_quote) review++;
    if (row.kind === 'message' || row.kind === 'system') {
      const day = row.timestamp_local.slice(0, 10);
      if (!Object.hasOwn(daily, day) && Object.keys(daily).length >= 20000) throw new InputError('TOO_MANY_DAYS');
      const d = daily[day] ||= { messages: 0, events: 0, calls: 0, call_seconds: 0 };
      d[row.kind === 'message' ? 'messages' : 'events']++;
      if (row.metadata.message_type === 'call') { d.calls++; d.call_seconds += row.metadata.call_seconds; }
    }
  }
  if (nextByte !== blob.size) throw new InputError('SOURCE_COVERAGE_GAP');
  return { bytes: blob.size, lines, records, kinds, review, coverage_complete: true, daily };
}
