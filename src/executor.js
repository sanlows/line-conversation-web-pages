// UI depends on this contract. A future cloud adapter must be explicitly supplied;
// no network endpoint, credential, automatic fallback or AI operation exists in W0.
export class BrowserExecutor {
  start(request, onProgress = () => {}) {
    if (!['parse', 'merge'].includes(request.operation) || !Array.isArray(request.sources) || request.sources.length !== (request.operation === 'merge' ? 2 : 1) || request.sources.some(x => !(x instanceof Blob))) throw new Error('INVALID_EXECUTION_REQUEST');
    // Correlation only, never an authentication token. LAN HTTP is allowed for phone W0 tests.
    const id = globalThis.crypto?.randomUUID?.() || `job-${Date.now()}-${Math.random().toString(36).slice(2)}`, worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
    let finished = false, rejectTask;
    const promise = new Promise((resolve, reject) => {
      rejectTask = reject;
      worker.onmessage = ({ data }) => {
        if (data.id !== id || finished) return;
        if (data.type === 'progress') onProgress(data);
        else { finished = true; worker.terminate(); data.type === 'result' ? resolve(data) : reject(Object.assign(new Error(data.code), { code: data.code })); }
      };
      worker.onerror = () => { if (!finished) { finished = true; worker.terminate(); reject(new Error('WORKER_FAILED')); } };
      worker.postMessage({ ...request, id, schema: 'lcw.execution/1' });
    });
    return { id, promise, cancel() { if (!finished) { finished = true; worker.terminate(); rejectTask(Object.assign(new Error('CANCELLED'), { code: 'CANCELLED' })); } } };
  }
}
export function createExecutor(kind = 'browser', adapters = {}) {
  if (kind === 'browser') return new BrowserExecutor();
  if (kind === 'cloud' && adapters.cloud && typeof adapters.cloud.start === 'function') return adapters.cloud;
  throw new Error('EXECUTOR_NOT_CONFIGURED');
}
