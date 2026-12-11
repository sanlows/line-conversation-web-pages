import * as engine from './workspace-engine.js';
import { exportSnapshot, restoreSnapshot } from './snapshot.js';
const cancelled = new Set();
self.onmessage = async ({ data }) => {
  if (data.operation === 'cancel') { cancelled.add(data.id); return; }
  const check = () => { if (cancelled.has(data.id)) throw Object.assign(new Error('CANCELLED'), { code: 'CANCELLED' }); };
  let last = 0;
  const progress = value => { check(); if (performance.now() - last > 100) { self.postMessage({ type: 'progress', id: data.id, ...value }); last = performance.now(); } };
  try {
    let result;
    switch (data.operation) {
      case 'list': result = await engine.listStories(data.args.owner); break;
      case 'create': result = await engine.createStory(data.args.title, data.args.owner); break;
      case 'import': result = await engine.importStory(data.args, progress, check); break;
      case 'read': result = await engine.readStory(data.args, check); break;
      case 'analyze': result = await engine.analyzeStory(data.args, progress, check); break;
      case 'save-report': result = await engine.saveReport(data.args); break;
      case 'reports': result = await engine.listReports(); break;
      case 'export': result = await exportSnapshot(data.args, bytes => progress({ stage: 'encrypting', bytes })); break;
      case 'restore': result = await restoreSnapshot(data.args, progress); break;
      default: throw new Error('UNSUPPORTED_OPERATION');
    }
    self.postMessage({ id: data.id, type: 'result', result });
  } catch (error) { self.postMessage({ id: data.id, type: 'error', code: error.code || error.name, message: error.code || error.message }); }
  finally { cancelled.delete(data.id); }
};
