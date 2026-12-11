import { uid } from './workspace-engine.js';
export class WorkspaceAPI {
  run(operation, args = {}, progress = () => {}) {
    const worker = new Worker(new URL('./workspace-worker.js', import.meta.url), { type: 'module' }), id = uid();
    const promise = new Promise((resolve, reject) => {
      worker.onmessage = ({ data }) => {
        if (data.id !== id) return;
        if (data.type === 'progress') progress(data);
        else { worker.terminate(); data.type === 'result' ? resolve(data.result) : reject(Object.assign(new Error(data.message), { code: data.code })); }
      };
      worker.onerror = () => { worker.terminate(); reject(new Error('WORKER_FAILED')); };
      worker.postMessage({ id, operation, args });
    });
    return { promise, cancel: () => worker.postMessage({ id, operation: 'cancel' }) };
  }
}
