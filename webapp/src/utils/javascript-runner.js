const DEFAULT_TIMEOUT_MS = 5000;
const MAX_OUTPUT_LINES = 500;
const MAX_OUTPUT_LENGTH = 20000;

export function isJavaScriptLanguage(language = '') {
  return ['js', 'javascript', 'mjs', 'cjs', 'ecmascript'].includes(
    String(language).trim().toLowerCase(),
  );
}

export function formatConsoleValue(value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'undefined') return 'undefined';
  if (typeof value === 'bigint') return `${value}n`;
  if (typeof value === 'symbol') return value.toString();
  if (typeof value === 'function') return `[Function${value.name ? `: ${value.name}` : ''}]`;
  if (value instanceof Error) return value.stack || `${value.name}: ${value.message}`;

  try {
    const seen = new WeakSet();
    const serialized = JSON.stringify(value, (_key, nestedValue) => {
      if (typeof nestedValue === 'bigint') return `${nestedValue}n`;
      if (typeof nestedValue === 'symbol') return nestedValue.toString();
      if (typeof nestedValue === 'function') {
        return `[Function${nestedValue.name ? `: ${nestedValue.name}` : ''}]`;
      }
      if (nestedValue && typeof nestedValue === 'object') {
        if (seen.has(nestedValue)) return '[Circular]';
        seen.add(nestedValue);
      }
      return nestedValue;
    }, 2);
    return serialized === undefined ? String(value) : serialized;
  } catch {
    return String(value);
  }
}

function runError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function createWorkerSource() {
  return `
    const nativePostMessage = self.postMessage.bind(self);
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    const MAX_OUTPUT_LINES = ${MAX_OUTPUT_LINES};
    const MAX_OUTPUT_LENGTH = ${MAX_OUTPUT_LENGTH};
    const formatConsoleValue = ${formatConsoleValue.toString()};
    let outputCount = 0;
    let outputLimitReported = false;

    function send(message) {
      nativePostMessage(message);
    }

    function write(level, values) {
      if (outputCount >= MAX_OUTPUT_LINES) {
        if (!outputLimitReported) {
          outputLimitReported = true;
          send({ type: 'console', level: 'warn', text: 'OUTPUT_LIMIT_REACHED' });
        }
        return;
      }
      outputCount += 1;
      const text = values.map(formatConsoleValue).join(' ').slice(0, MAX_OUTPUT_LENGTH);
      send({ type: 'console', level, text });
    }

    const runnerConsole = Object.freeze({
      log: (...values) => write('log', values),
      info: (...values) => write('info', values),
      warn: (...values) => write('warn', values),
      error: (...values) => write('error', values),
      debug: (...values) => write('debug', values),
      clear: () => send({ type: 'clear' }),
    });

    [
      'console', 'postMessage', 'fetch', 'XMLHttpRequest', 'WebSocket',
      'EventSource', 'importScripts', 'Worker', 'SharedWorker',
      'BroadcastChannel', 'indexedDB', 'caches'
    ].forEach((name) => {
      try {
        Object.defineProperty(self, name, {
          value: undefined,
          configurable: false,
          writable: false,
        });
      } catch {}
    });

    self.onmessage = async (event) => {
      try {
        const execute = new AsyncFunction('console', '"use strict";\\n' + String(event.data.code || ''));
        await execute(runnerConsole);
        send({ type: 'done' });
      } catch (error) {
        send({
          type: 'error',
          message: error && error.message ? error.message : String(error),
          stack: error && error.stack ? error.stack : '',
        });
      }
    };
  `;
}

export function createJavaScriptRunner(code, {
  onOutput = () => {},
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  let worker;
  let objectUrl;
  let timeoutId;
  let settled = false;
  let rejectPromise = () => {};

  function cleanup() {
    if (timeoutId) clearTimeout(timeoutId);
    worker?.terminate();
    if (objectUrl) URL.revokeObjectURL(objectUrl);
  }

  function finish(callback, value) {
    if (settled) return;
    settled = true;
    cleanup();
    callback(value);
  }

  const promise = new Promise((resolve, reject) => {
    rejectPromise = reject;
    if (
      typeof Worker === 'undefined'
      || typeof Blob === 'undefined'
      || typeof URL === 'undefined'
      || typeof URL.createObjectURL !== 'function'
    ) {
      finish(reject, runError('RUN_UNSUPPORTED', 'JavaScript runner is not supported.'));
      return;
    }

    try {
      objectUrl = URL.createObjectURL(new Blob([createWorkerSource()], { type: 'text/javascript' }));
      worker = new Worker(objectUrl);
      worker.onmessage = (event) => {
        const message = event.data;
        if (!message || typeof message !== 'object') return;
        if (message.type === 'console') {
          onOutput({
            level: ['log', 'info', 'warn', 'error', 'debug'].includes(message.level)
              ? message.level
              : 'log',
            text: message.text === 'OUTPUT_LIMIT_REACHED'
              ? 'OUTPUT_LIMIT_REACHED'
              : String(message.text ?? ''),
          });
        } else if (message.type === 'clear') {
          onOutput({ level: 'clear', text: '' });
        } else if (message.type === 'done') {
          finish(resolve);
        } else if (message.type === 'error') {
          const details = String(message.stack || message.message || 'JavaScript execution failed.');
          finish(reject, runError('RUN_FAILED', details));
        }
      };
      worker.onerror = (event) => {
        finish(reject, runError('RUN_FAILED', event.message || 'JavaScript execution failed.'));
      };
      timeoutId = setTimeout(() => {
        finish(reject, runError('RUN_TIMEOUT', 'JavaScript execution timed out.'));
      }, Math.max(100, timeoutMs));
      worker.postMessage({ code: String(code ?? '') });
    } catch (error) {
      finish(reject, runError('RUN_UNSUPPORTED', error?.message || 'JavaScript runner is not supported.'));
    }
  });

  return {
    promise,
    cancel() {
      finish(rejectPromise, runError('RUN_CANCELLED', 'JavaScript execution was cancelled.'));
    },
  };
}
