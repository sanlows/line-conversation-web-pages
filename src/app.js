import { createExecutor } from './executor.js';
import { syntheticBlob } from './synthetic.js';
const el = id => document.getElementById(id), executor = createExecutor();
let active = null, saved = null;
const errors = { CANCELLED: '已取消，沒有發布部分結果；可以重新開始。', UNSORTED_SOURCE: '來源時間倒序：W0 尚未實作外部排序，已停止。', INVALID_UTF8: '不是有效的 UTF-8，未產生結果。', LINE_TOO_LARGE: '單行超過 8 MiB 安全界線，已停止。', RECORD_TOO_LARGE: '單則內容超過 8 MiB 安全界線，已停止。', TOO_MANY_DAYS: '日期範圍超過原型界線，已停止。' };
window.runPrototype = async function(operation, sources, extra = {}) {
  if (active) throw new Error('JOB_BUSY');
  const delays = [], longTasks = []; let last = performance.now(), ticks = 0, observer;
  try { observer = new PerformanceObserver(list => longTasks.push(...list.getEntries().map(x => x.duration))); observer.observe({ type: 'longtask', buffered: false }); } catch {}
  const timer = setInterval(() => { const now = performance.now(); delays.push(Math.max(0, now - last - 50)); last = now; el('heartbeat').textContent = `畫面回應檢查 ${++ticks} 次`; }, 50);
  saved = null; el('download').disabled = true; el('result').textContent = '測試中…'; el('progress').value = 0;
  el('parse').disabled = el('merge').disabled = true; el('cancel').disabled = false;
  const start = performance.now();
  try {
    active = executor.start({ operation, sources, ...extra }, p => { el('status').textContent = `${p.source === 'existing' ? '基準' : p.source === 'incoming' ? '後續' : '來源'}：${(p.bytes / 1048576).toFixed(1)} / ${(p.total / 1048576).toFixed(1)} MiB`; el('progress').value = p.total ? p.bytes / p.total : 0; });
    const value = await active.promise;
    const sorted = [...delays].sort((a, b) => a - b);
    saved = { schema: value.schema, operation, executor: value.executor, parser: value.parser, merge_rule: value.merge_rule,
      source_bytes: sources.map(x => x.size), worker_ms: value.elapsed_ms, wall_ms: performance.now() - start,
      ui: { samples: delays.length, timer_delay_p95_ms: sorted[Math.max(0, Math.ceil(sorted.length * .95) - 1)] ?? null, timer_delay_max_ms: sorted.at(-1) ?? null, long_tasks_supported: !!observer, long_tasks: longTasks.length, longest_task_ms: longTasks.length ? Math.max(...longTasks) : 0 },
      environment: { user_agent: navigator.userAgent, hardware_concurrency: navigator.hardwareConcurrency ?? null, device_memory_gib: navigator.deviceMemory ?? null },
      memory: { scope: 'main-page JS heap only; excludes worker, renderer and OS', main_page_heap_bytes: performance.memory?.usedJSHeapSize ?? null, worker_peak_bytes: null },
      result: operation === 'parse' ? Object.fromEntries(Object.entries(value.result).filter(([key]) => key !== 'daily')) : value.result };
    el('result').textContent = JSON.stringify(saved, null, 2); el('status').textContent = value.result.status === 'needs_review' ? '測試完成：合併需要人工確認，沒有發布。' : '測試完成（原型不發布聊天資料）'; el('progress').value = 1; el('download').disabled = false;
    return saved;
  } catch (error) { el('status').textContent = errors[error.code] || `測試未完成：${error.code || error.message}`; el('result').textContent = '沒有可發布的結果。'; throw error; }
  finally { clearInterval(timer); observer?.disconnect(); active = null; el('parse').disabled = el('merge').disabled = false; el('cancel').disabled = true; }
};
for (const operation of ['parse', 'merge']) el(operation).onclick = () => {
  const sources = [el('existing').files[0], ...(operation === 'merge' ? [el('incoming').files[0]] : [])];
  if (sources.some(x => !x)) { el('status').textContent = '請先選擇需要的 TXT。'; return; }
  window.runPrototype(operation, sources).catch(() => {});
};
el('cancel').onclick = () => active?.cancel();
function download(blob, name) { const a = document.createElement('a'), url = URL.createObjectURL(blob); a.href = url; a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000); }
el('download').onclick = () => saved && download(new Blob([JSON.stringify(saved, null, 2)], { type: 'application/json' }), 'lcw-benchmark.json');
el('generate').onclick = async () => {
  el('generate').disabled = true; el('generated').textContent = '產生中…';
  try { const count = Number(el('scale').value), extra = Math.max(10, count / 1000);
    download(await syntheticBlob(count), `artificial-${count}-base.txt`);
    download(await syntheticBlob(count, extra), `artificial-${count}-update.txt`);
    el('generated').textContent = `已產生 ${count.toLocaleString()} 則與新增 ${extra} 則的兩份人工資料。若瀏覽器阻擋多檔下載，請允許。`;
  } finally { el('generate').disabled = false; }
};
