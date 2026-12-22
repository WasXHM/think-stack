import { parentPort, workerData } from 'node:worker_threads';
import { FileTopicStore } from './topic-store.js';
import { withLocale } from '../core/locale.js';

try {
  // The parent initializes storage. Readers must not run startup cleanup while
  // the API may be writing temporary files or deleting topics.
  const store = new FileTopicStore({ resourcesDir: workerData.resourcesDir, initializeStorage: false });
  const result = await withLocale(workerData.locale, () => store.listTopics({
    query: workerData.query,
    viewerUsername: workerData.viewerUsername,
  }));
  parentPort.postMessage({ result });
} catch (error) {
  parentPort.postMessage({ error: {
    status: error.status ?? 500,
    code: error.code ?? 'STORAGE_ERROR',
    message: error.message,
    expose: error.expose ?? false,
  } });
}
