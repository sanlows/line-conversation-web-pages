import { parseSummary, PARSER_VERSION } from './parser.js';
import { mergeSummary, MERGE_VERSION } from './merge.js';
self.onmessage = async ({ data }) => {
  const started = performance.now(); let last = 0;
  function progress(bytes, total, source = 'input') {
    const now = performance.now();
    if (now - last > 100 || bytes === total) { self.postMessage({ type: 'progress', id: data.id, bytes, total, source }); last = now; }
  }
  try {
    const result = data.operation === 'parse' ? await parseSummary(data.sources[0], { onRead: progress })
      : data.operation === 'merge' ? await mergeSummary(data.sources[0], data.sources[1], { onRead: progress, aliases: data.aliases || {} })
      : (() => { throw new Error('UNSUPPORTED_OPERATION'); })();
    self.postMessage({ type: 'result', id: data.id, schema: 'lcw.result/1', executor: 'browser-worker', parser: PARSER_VERSION, merge_rule: MERGE_VERSION, elapsed_ms: performance.now() - started, result });
  } catch (error) { self.postMessage({ type: 'error', id: data.id, code: error.code || 'EXECUTION_FAILED', message: error.code ? error.message : 'Execution failed' }); }
};
