import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { FileTopicStore } from '../src/storage/topic-store.js';
import { withLocale } from '../src/core/locale.js';

async function fixture(t) {
  const resourcesDir = await mkdtemp(join(tmpdir(), 'think-stack-search-'));
  t.after(() => rm(resourcesDir, { recursive: true, force: true }));
  return { store: new FileTopicStore({ resourcesDir }), resourcesDir };
}

test('worker searches full question and both answer bodies, preserving summary shape and fresh data', async (t) => {
  const { store } = await fixture(t);
  const topic = await store.createTopic({ title: 'Heading', question: 'x'.repeat(500) + ' question-tail' }, 'admin');
  const answer = await store.createExternalAnswer(topic.id, { source: 'Article', content: '# Body\n```js\nconst UniqueCode = 1;\n```' }, 'admin');
  const note = await store.createUnderstanding(topic.id, { content: '自己的中文结论' }, 'admin');
  for (const query of ['heading', 'question-tail', 'uniquecode', '中文结论']) {
    const result = await store.listTopics({ query });
    assert.equal(result.total, 1, query);
    assert.equal(result.items[0].id, topic.id);
    assert.equal(result.items[0].externalAnswerCount, 1);
    assert.equal(result.items[0].understandingCount, 1);
    assert.equal(result.items[0].externalAnswers, undefined);
    assert.equal(result.items[0].understandings, undefined);
  }
  await store.updateExternalAnswer(topic.id, answer.id, { content: 'ReplacementToken' }, 'admin');
  assert.equal((await store.listTopics({ query: 'uniquecode' })).total, 0);
  assert.equal((await store.listTopics({ query: 'replacementtoken' })).total, 1);
  await store.deleteUnderstanding(topic.id, note.id, 'admin');
  assert.equal((await store.listTopics({ query: '中文结论' })).total, 0);
  assert.equal((await store.listTopics()).total, 1);
});

test('worker respects ownership, locale fallback, and excludes draft text', async (t) => {
  const { store } = await fixture(t);
  const hidden = await store.createTopic({ title: 'Private', question: 'Question', isPublic: false }, 'alice');
  await store.createUnderstanding(hidden.id, { content: 'HiddenNeedle' }, 'alice');
  assert.equal((await store.listTopics({ query: 'HiddenNeedle' })).total, 0);
  assert.equal((await store.listTopics({ query: 'HiddenNeedle', viewerUsername: 'bob' })).total, 0);
  assert.equal((await store.listTopics({ query: 'HiddenNeedle', viewerUsername: 'alice' })).total, 1);
  const topic = await store.createTopic({ title: 'Public', question: 'Question' }, 'admin');
  const note = await store.createUnderstanding(topic.id, { content: '中文检索' }, 'admin');
  assert.equal((await withLocale('en', () => store.listTopics({ query: '中文检索' }))).total, 1);
  await withLocale('en', () => store.updateUnderstanding(topic.id, note.id, { content: 'EnglishNeedle' }, 'admin'));
  const results = await Promise.all([
    withLocale('en', () => store.listTopics({ query: 'englishneedle' })),
    withLocale('zh', () => store.listTopics({ query: 'englishneedle' })),
    withLocale('zh', () => store.listTopics({ query: '中文检索' })),
  ]);
  assert.deepEqual(results.map((result) => result.total), [1, 0, 1]);
  const current = await store.getTopic(topic.id, 'admin');
  await store.saveDraft(topic.id, {
    targetType: 'understanding', targetId: null, operation: 'create',
    values: { content: 'DraftOnlyNeedle' }, baseUpdatedAt: current.updatedAt,
  }, 'admin');
  assert.equal((await store.listTopics({ query: 'DraftOnlyNeedle', viewerUsername: 'admin' })).total, 0);
});

test('worker propagates corrupt content errors without breaking later searches', async (t) => {
  const { store, resourcesDir } = await fixture(t);
  const topic = await store.createTopic({ title: 'Topic', question: 'Question' }, 'admin');
  const note = await store.createUnderstanding(topic.id, { content: 'Needle' }, 'admin');
  const file = join(resourcesDir, 'topics', topic.id, 'understandings', `${note.id}.json`);
  await writeFile(file, 'invalid json');
  await assert.rejects(store.listTopics({ query: 'Needle' }), (error) => error.status === 500 && error.expose === false);
  assert.equal((await store.listTopics({ query: 'Topic' })).total, 1);
});
