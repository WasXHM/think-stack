import { Worker } from 'node:worker_threads';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppError } from '../core/errors.js';

// Resolve the source file at build time in Next as well as directly under Koa.
// Deployments retain webapi/src alongside the Next build.
const workerPath = join(dirname(fileURLToPath(import.meta.url)), 'topic-search-worker.js');
const pending = [];
let active = 0;
const MAX_WORKERS = 2;

function drain() {
  while (active < MAX_WORKERS && pending.length) {
    const { input, resolve, reject } = pending.shift();
    active += 1;
    execute(input).then(resolve, reject).finally(() => {
      active -= 1;
      drain();
    });
  }
}

function execute(input) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(workerPath, { workerData: input });
    let response;
    let failure;
    worker.once('message', (message) => {
      if (message.error) failure = new AppError(message.error);
      else response = message.result;
    });
    worker.once('error', (error) => { failure = error; });
    worker.once('exit', (code) => {
      if (failure) reject(failure);
      else if (code !== 0 || !response) reject(new Error(`Search worker exited without a result (${code})`));
      else resolve(response);
    });
  });
}

export function searchTopics(input) {
  return new Promise((resolve, reject) => {
    pending.push({ input, resolve, reject });
    drain();
  });
}
