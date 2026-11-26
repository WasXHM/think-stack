import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createJavaScriptRunner,
  formatConsoleValue,
  isJavaScriptLanguage,
} from '../src/utils/javascript-runner.js';

test('JavaScript code fences recognize supported language aliases only', () => {
  ['js', 'javascript', 'mjs', 'cjs', 'ecmascript', ' JavaScript '].forEach((language) => {
    assert.equal(isJavaScriptLanguage(language), true);
  });
  ['', 'jsx', 'ts', 'typescript', 'python'].forEach((language) => {
    assert.equal(isJavaScriptLanguage(language), false);
  });
});

test('console values are rendered as readable text', () => {
  assert.equal(formatConsoleValue('aa'), 'aa');
  assert.equal(formatConsoleValue(12n), '12n');
  assert.equal(formatConsoleValue({ answer: 42 }), '{\n  "answer": 42\n}');

  const circular = { name: 'loop' };
  circular.self = circular;
  assert.match(formatConsoleValue(circular), /\[Circular\]/);
});

test('runner reports unsupported environments without browser workers', async () => {
  if (typeof Worker !== 'undefined') return;
  const runner = createJavaScriptRunner("console.log('aa')");
  await assert.rejects(runner.promise, { code: 'RUN_UNSUPPORTED' });
});
