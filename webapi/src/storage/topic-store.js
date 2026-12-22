import { isMainThread } from 'node:worker_threads';
import { searchTopics } from './topic-search.js';
import { currentLocale } from '../core/locale.js';
import {
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join } from 'node:path';

import { AppError, NotFoundError, StorageError } from '../core/errors.js';
import { isUuid, validateUuid } from '../core/ids.js';
import {
  assembleTopic,
  createExternalAnswerRecord,
  createTopicDraftRecord,
  createTopicRecord,
  createUnderstandingRecord,
  deserializeExternalAnswer,
  deserializeTopicDraft,
  deserializeTopic,
  deserializeUnderstanding,
  serializeExternalAnswer,
  serializeTopicDraft,
  serializeTopic,
  serializeUnderstanding,
  toTopicListItem,
  toTopicDraftSummary,
  updateExternalAnswerRecord,
  updateTopicRecord,
  updateUnderstandingRecord,
} from '../models/index.js';

const TOPIC_FILE = 'topic.json';
const DRAFT_FILE = 'draft.json';
const EXTERNAL_ANSWERS_DIRECTORY = 'external-answers';
const UNDERSTANDINGS_DIRECTORY = 'understandings';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nextTimestamp(...previousTimestamps) {
  const previousMaximum = previousTimestamps.reduce((maximum, value) => {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? Math.max(maximum, parsed) : maximum;
  }, 0);

  return new Date(Math.max(Date.now(), previousMaximum + 1)).toISOString();
}

function sortByCreation(left, right) {
  return left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id);
}

function topicNotFound(topicId) {
  return new NotFoundError(`Topic ${topicId} was not found`, 'TOPIC_NOT_FOUND');
}

function childNotFound(kind, childId, topicId) {
  const label = kind === 'external-answer' ? 'External answer' : 'Understanding';
  const code = kind === 'external-answer' ? 'EXTERNAL_ANSWER_NOT_FOUND' : 'UNDERSTANDING_NOT_FOUND';
  return new NotFoundError(`${label} ${childId} was not found in topic ${topicId}`, code);
}

export class FileTopicStore {
  #initializing;

  #operationTail = Promise.resolve();

  constructor({ resourcesDir, initializeStorage = true }) {
    if (typeof resourcesDir !== 'string' || resourcesDir.trim() === '') {
      throw new TypeError('resourcesDir is required');
    }

    if (!initializeStorage) this.#initializing = Promise.resolve();
    this.resourcesDir = resourcesDir;
    this.topicsDir = join(resourcesDir, 'topics');
  }

  async initialize() {
    if (!this.#initializing) {
      this.#initializing = (async () => {
        await mkdir(this.topicsDir, { recursive: true });
        await this.#cleanupTombstones();
      })().catch((error) => {
        this.#initializing = undefined;
        throw new StorageError('Unable to initialize topic storage', error);
      });
    }

    await this.#initializing;
  }

  async inspect() {
    return this.#enqueueOperation(async () => {
      try {
        const entries = await readdir(this.topicsDir, { withFileTypes: true });
        return {
          driver: 'filesystem',
          status: 'ready',
          topicCount: entries.filter((entry) => entry.isDirectory() && isUuid(entry.name)).length,
        };
      } catch (error) {
        throw this.#mapStorageError(error, 'Unable to inspect topic storage');
      }
    });
  }

  async listTopics({ query = '', viewerUsername = null } = {}) {
    if (query && isMainThread) {
      await this.initialize();
      // Wait for earlier writes, then scan outside the operation queue so that
      // a long search does not hold up subsequent API reads and writes.
      await this.#operationTail;
      try {
        return await searchTopics({ resourcesDir: this.resourcesDir, query, viewerUsername, locale: currentLocale() });
      } catch (error) {
        throw this.#mapStorageError(error, 'Unable to search topics');
      }
    }
    return this.#enqueueOperation(async () => {
      try {
        const entries = await readdir(this.topicsDir, { withFileTypes: true });
        const topicIds = entries
          .filter((entry) => entry.isDirectory() && isUuid(entry.name))
          .map((entry) => entry.name);
        const settledTopics = await Promise.allSettled(topicIds.map(async (topicId) => {
          const topic = await this.#readTopicRecord(topicId);
          if (!this.#isTopicVisible(topic, viewerUsername)) {
            return null;
          }
          const [externalAnswerCount, understandingCount, draft] = await Promise.all([
            this.#countCollection(topicId, EXTERNAL_ANSWERS_DIRECTORY),
            this.#countCollection(topicId, UNDERSTANDINGS_DIRECTORY),
            topic.ownerUsername === viewerUsername
              ? this.#readDraftWithStatus(topicId, topic)
              : null,
          ]);
          const normalizedQuery = query.toLocaleLowerCase();
          if (normalizedQuery && !topic.title.toLocaleLowerCase().includes(normalizedQuery)
            && !topic.question.toLocaleLowerCase().includes(normalizedQuery)) {
            let matched = false;
            for (const collection of [EXTERNAL_ANSWERS_DIRECTORY, UNDERSTANDINGS_DIRECTORY]) {
              const records = await this.#readCollection(topicId, collection);
              if (records.some((record) => record.content.toLocaleLowerCase().includes(normalizedQuery))) {
                matched = true;
                break;
              }
            }
            if (!matched) return null;
          }
          return {
            ...topic,
            externalAnswerCount,
            understandingCount,
            draft: toTopicDraftSummary(draft),
          };
        }));
        const topics = settledTopics.map((result) => {
          if (result.status === 'fulfilled') {
            return result.value;
          }
          if (result.reason instanceof NotFoundError) {
            throw new AppError({
              status: 500,
              code: 'CORRUPT_RESOURCE',
              message: 'A topic resource directory is missing topic.json',
              expose: false,
              cause: result.reason,
            });
          }
          throw result.reason;
        }).filter(Boolean);
        const items = topics
          .sort((left, right) => (
            right.updatedAt.localeCompare(left.updatedAt) || left.id.localeCompare(right.id)
          ))
          .map(toTopicListItem);

        return { items, total: items.length, query };
      } catch (error) {
        throw this.#mapStorageError(error, 'Unable to list topics');
      }
    });
  }

  async #readCategories() {
    try {
      const value = await this.#readJson(join(this.resourcesDir, 'categories.json'), () => new NotFoundError('Categories not found'));
      if (!Array.isArray(value.items) || value.items.some((item) => !item || !isUuid(item.id) || typeof item.name !== 'string' || !item.name.trim())) {
        throw new StorageError('Invalid categories resource');
      }
      const items = [{ id: 'default', name: '默认分类' }, ...value.items];
      if (!Array.isArray(value.order)) return items;
      const byId = new Map(items.map((item) => [item.id, item]));
      const ids = [...new Set([...value.order, ...items.map((item) => item.id)])];
      return ids.filter((id) => byId.has(id)).map((id) => byId.get(id));
    } catch (error) {
      if (error instanceof NotFoundError) return [{ id: 'default', name: '默认分类' }];
      throw error;
    }
  }

  async #requireCategory(categoryId) {
    const categories = await this.#readCategories();
    if (!categories.some((category) => category.id === categoryId)) {
      throw new NotFoundError('分类不存在', 'CATEGORY_NOT_FOUND');
    }
  }

  async listCategories() {
    return this.#enqueueOperation(async () => ({ items: await this.#readCategories() }));
  }

  async createCategory({ name }) {
    return this.#enqueueOperation(async () => {
      const categories = await this.#readCategories();
      if (categories.some((category) => category.name.toLocaleLowerCase() === name.toLocaleLowerCase())) {
        throw new AppError({ status: 409, code: 'CATEGORY_EXISTS', message: '分类名称已存在' });
      }
      const category = { id: randomUUID(), name };
      await this.#atomicWriteJson(join(this.resourcesDir, 'categories.json'), { items: [...categories.filter((item) => item.id !== 'default'), category], order: [...categories.map((item) => item.id), category.id] });
      return category;
    });
  }

  async renameCategory(categoryId, { name }) {
    return this.#enqueueOperation(async () => {
      if (categoryId === 'default') throw new AppError({ status: 400, code: 'DEFAULT_CATEGORY_PROTECTED', message: '默认分类不能编辑或删除。' });
      validateUuid(categoryId, 'categoryId');
      const categories = await this.#readCategories();
      if (!categories.some((item) => item.id === categoryId)) throw new NotFoundError('分类不存在', 'CATEGORY_NOT_FOUND');
      if (categories.some((item) => item.id !== categoryId && item.name.toLocaleLowerCase() === name.toLocaleLowerCase())) {
        throw new AppError({ status: 409, code: 'CATEGORY_EXISTS', message: '分类名称已存在' });
      }
      const items = categories.map((item) => item.id === categoryId ? { ...item, name } : item);
      await this.#atomicWriteJson(join(this.resourcesDir, 'categories.json'), { items: items.filter((item) => item.id !== 'default'), order: items.map((item) => item.id) });
      return items.find((item) => item.id === categoryId);
    });
  }

  async deleteCategory(categoryId) {
    return this.#enqueueOperation(async () => {
      if (categoryId === 'default') throw new AppError({ status: 400, code: 'DEFAULT_CATEGORY_PROTECTED', message: '默认分类不能编辑或删除。' });
      validateUuid(categoryId, 'categoryId');
      const categories = await this.#readCategories();
      if (!categories.some((item) => item.id === categoryId)) throw new NotFoundError('分类不存在', 'CATEGORY_NOT_FOUND');
      const entries = await readdir(this.topicsDir, { withFileTypes: true });
      const topics = await Promise.all(entries.filter((entry) => entry.isDirectory() && isUuid(entry.name)).map((entry) => this.#readTopicRecord(entry.name)));
      // Move topics first: a failed/interrupted operation never leaves topics pointing to a removed category.
      for (const topic of topics.filter((item) => item.categoryId === categoryId)) {
        await this.#writeTopicRecord(updateTopicRecord(topic, { categoryId: 'default' }, nextTimestamp(topic.updatedAt)));
      }
      const items = categories.filter((item) => item.id !== categoryId);
      await this.#atomicWriteJson(join(this.resourcesDir, 'categories.json'), { items: items.filter((item) => item.id !== 'default'), order: items.map((item) => item.id) });
      return { items };
    });
  }

  async reorderCategories(categoryIds) {
    return this.#enqueueOperation(async () => {
      const categories = await this.#readCategories();
      const byId = new Map(categories.map((category) => [category.id, category]));
      if (!Array.isArray(categoryIds) || categoryIds.length !== categories.length || new Set(categoryIds).size !== categories.length || categoryIds.some((id) => !byId.has(id))) {
        throw new AppError({ status: 409, code: 'CATEGORY_ORDER_CONFLICT', message: '分类列表已变化或排序无效，请重新读取分类后再保存。' });
      }
      const items = categoryIds.map((id) => byId.get(id));
      await this.#atomicWriteJson(join(this.resourcesDir, 'categories.json'), { items: items.filter((item) => item.id !== 'default'), order: categoryIds });
      return { items };
    });
  }

  async getTopic(topicId, { viewerUsername = null } = {}) {
    const normalizedTopicId = validateUuid(topicId, 'topicId');
    return this.#enqueueOperation(async () => {
      try {
        return await this.#readCompleteTopic(normalizedTopicId, viewerUsername);
      } catch (error) {
        throw this.#mapStorageError(error, `Unable to read topic ${normalizedTopicId}`);
      }
    });
  }

  async createTopic({ title, question, categoryId = 'default', isPublic = true }, ownerUsername) {
    return this.#enqueueOperation(async () => {
      if (typeof ownerUsername !== 'string' || ownerUsername.trim() === '') {
        throw new AppError({
          status: 401,
          code: 'AUTH_REQUIRED',
          message: '请先登录后再进行修改。',
        });
      }
      await this.#requireCategory(categoryId);
      const id = randomUUID();
      const timestamp = new Date().toISOString();
      const topic = createTopicRecord({
        id,
        title,
        question,
        categoryId,
        ownerUsername,
        isPublic,
        timestamp,
      });
      const topicDirectory = this.#topicDirectory(id);

      try {
        await mkdir(topicDirectory);
        await mkdir(this.#collectionDirectory(id, EXTERNAL_ANSWERS_DIRECTORY));
        await mkdir(this.#collectionDirectory(id, UNDERSTANDINGS_DIRECTORY));
        await this.#writeTopicRecord(topic, true);
        return this.#decorateTopic(topic, [], []);
      } catch (error) {
        await rm(topicDirectory, { recursive: true, force: true }).catch(() => {});
        throw this.#mapStorageError(error, 'Unable to create topic');
      }
    });
  }

  async updateTopic(topicId, changes, actorUsername) {
    const normalizedTopicId = validateUuid(topicId, 'topicId');

    return this.#enqueueOperation(async () => {
      try {
        const current = await this.#readTopicRecord(normalizedTopicId);
        this.#requireTopicOwner(current, actorUsername);
        if (Object.hasOwn(changes, 'categoryId')) await this.#requireCategory(changes.categoryId);
        const updated = updateTopicRecord(current, changes, nextTimestamp(current.updatedAt));
        await this.#writeTopicRecord(updated, Object.hasOwn(changes, 'title') || Object.hasOwn(changes, 'question'));
        const [externalAnswers, understandings] = await Promise.all([
          this.#readCollection(normalizedTopicId, EXTERNAL_ANSWERS_DIRECTORY),
          this.#readCollection(normalizedTopicId, UNDERSTANDINGS_DIRECTORY),
        ]);
        if (Object.hasOwn(changes, 'title') || Object.hasOwn(changes, 'question') || Object.hasOwn(changes, 'isPublic')) {
          await this.#deleteDraftIfMatches(normalizedTopicId, {
            targetType: 'topic',
            targetId: null,
            operation: 'update',
          });
        }
        const draft = await this.#readDraftWithStatus(normalizedTopicId, updated);
        return this.#decorateTopic(updated, externalAnswers, understandings, draft);
      } catch (error) {
        throw this.#mapStorageError(error, `Unable to update topic ${normalizedTopicId}`);
      }
    });
  }

  async deleteTopic(topicId, actorUsername) {
    const normalizedTopicId = validateUuid(topicId, 'topicId');

    return this.#enqueueOperation(async () => {
      const topicDirectory = this.#topicDirectory(normalizedTopicId);
      const tombstoneDirectory = join(
        this.topicsDir,
        `.deleted-${normalizedTopicId}-${randomUUID()}`,
      );

      try {
        const topic = await this.#readTopicRecord(normalizedTopicId);
        this.#requireTopicOwner(topic, actorUsername);
        await rename(topicDirectory, tombstoneDirectory);
        await rm(tombstoneDirectory, { recursive: true, force: true }).catch(() => {});
      } catch (error) {
        throw this.#mapStorageError(error, `Unable to delete topic ${normalizedTopicId}`);
      }
    });
  }

  async createExternalAnswer(topicId, input, actorUsername) {
    return this.#createChild(topicId, EXTERNAL_ANSWERS_DIRECTORY, {
      source: input.source,
      content: input.content,
    }, actorUsername);
  }

  async updateExternalAnswer(topicId, answerId, changes, actorUsername) {
    return this.#updateChild(
      topicId,
      answerId,
      EXTERNAL_ANSWERS_DIRECTORY,
      changes,
      actorUsername,
    );
  }

  async deleteExternalAnswer(topicId, answerId, actorUsername) {
    return this.#deleteChild(topicId, answerId, EXTERNAL_ANSWERS_DIRECTORY, actorUsername);
  }

  async createUnderstanding(topicId, input, actorUsername) {
    return this.#createChild(topicId, UNDERSTANDINGS_DIRECTORY, {
      content: input.content,
    }, actorUsername);
  }

  async updateUnderstanding(topicId, understandingId, changes, actorUsername) {
    return this.#updateChild(
      topicId,
      understandingId,
      UNDERSTANDINGS_DIRECTORY,
      changes,
      actorUsername,
    );
  }

  async deleteUnderstanding(topicId, understandingId, actorUsername) {
    return this.#deleteChild(topicId, understandingId, UNDERSTANDINGS_DIRECTORY, actorUsername);
  }

  async saveDraft(topicId, input, actorUsername) {
    const normalizedTopicId = validateUuid(topicId, 'topicId');
    return this.#enqueueOperation(async () => {
      try {
        const topic = await this.#readTopicRecord(normalizedTopicId);
        this.#requireTopicOwner(topic, actorUsername);
        if (input.targetType === 'topic') await this.#requireCategory(input.values.categoryId);
        const targetUpdatedAt = await this.#draftTargetUpdatedAt(normalizedTopicId, topic, input);
        if (targetUpdatedAt !== input.baseUpdatedAt) {
          throw new AppError({
            status: 409,
            code: 'DRAFT_CONFLICT',
            message: '正式内容已更新，请重新打开编辑器后再继续。',
          });
        }
        const existing = await this.#readDraftRecord(normalizedTopicId);
        const sameTarget = existing
          && existing.targetType === input.targetType
          && existing.targetId === input.targetId
          && existing.operation === input.operation;
        const updatedAt = nextTimestamp(existing?.updatedAt);
        const draft = createTopicDraftRecord({
          topicId: normalizedTopicId,
          ...input,
          locale: currentLocale(),
          createdAt: sameTarget ? existing.createdAt : updatedAt,
          updatedAt,
        });
        await this.#atomicWriteJson(this.#draftFile(normalizedTopicId), serializeTopicDraft(draft));
        return { ...draft, isCurrent: true };
      } catch (error) {
        throw this.#mapStorageError(error, `Unable to save a draft for topic ${normalizedTopicId}`);
      }
    });
  }

  async deleteDraft(topicId, actorUsername) {
    const normalizedTopicId = validateUuid(topicId, 'topicId');
    return this.#enqueueOperation(async () => {
      try {
        const topic = await this.#readTopicRecord(normalizedTopicId);
        this.#requireTopicOwner(topic, actorUsername);
        await unlink(this.#draftFile(normalizedTopicId)).catch((error) => {
          if (error.code !== 'ENOENT') throw error;
        });
      } catch (error) {
        throw this.#mapStorageError(error, `Unable to delete a draft for topic ${normalizedTopicId}`);
      }
    });
  }

  async #createChild(topicId, collection, values, actorUsername) {
    const normalizedTopicId = validateUuid(topicId, 'topicId');

    return this.#enqueueOperation(async () => {
      const childId = randomUUID();
      const childFile = this.#childFile(normalizedTopicId, collection, childId);

      try {
        const topic = await this.#readTopicRecord(normalizedTopicId);
        this.#requireTopicOwner(topic, actorUsername);
        const timestamp = nextTimestamp(topic.updatedAt);
        const child = collection === EXTERNAL_ANSWERS_DIRECTORY
          ? createExternalAnswerRecord({
            id: childId,
            topicId: normalizedTopicId,
            ...values,
            timestamp,
          })
          : createUnderstandingRecord({
            id: childId,
            topicId: normalizedTopicId,
            ...values,
            timestamp,
          });
        const updatedTopic = updateTopicRecord(topic, {}, timestamp);

        await this.#writeChildRecord(collection, childFile, child);
        try {
          await this.#writeTopicRecord(updatedTopic);
        } catch (error) {
          await unlink(childFile).catch(() => {});
          throw error;
        }

        await this.#deleteDraftIfMatches(normalizedTopicId, {
          targetType: collection === EXTERNAL_ANSWERS_DIRECTORY ? 'external-answer' : 'understanding',
          targetId: null,
          operation: 'create',
        });

        return child;
      } catch (error) {
        throw this.#mapStorageError(error, `Unable to add content to topic ${normalizedTopicId}`);
      }
    });
  }

  async #updateChild(topicId, childId, collection, changes, actorUsername) {
    const normalizedTopicId = validateUuid(topicId, 'topicId');
    const normalizedChildId = validateUuid(
      childId,
      collection === EXTERNAL_ANSWERS_DIRECTORY ? 'answerId' : 'understandingId',
    );

    return this.#enqueueOperation(async () => {
      const childFile = this.#childFile(normalizedTopicId, collection, normalizedChildId);

      try {
        const [topic, current] = await Promise.all([
          this.#readTopicRecord(normalizedTopicId),
          this.#readChildRecord(normalizedTopicId, collection, normalizedChildId),
        ]);
        this.#requireTopicOwner(topic, actorUsername);
        const timestamp = nextTimestamp(topic.updatedAt, current.updatedAt);
        const updatedChild = collection === EXTERNAL_ANSWERS_DIRECTORY
          ? updateExternalAnswerRecord(current, changes, timestamp)
          : updateUnderstandingRecord(current, changes, timestamp);
        const updatedTopic = updateTopicRecord(topic, {}, timestamp);

        await this.#writeChildRecord(collection, childFile, updatedChild);
        try {
          await this.#writeTopicRecord(updatedTopic);
        } catch (error) {
          await this.#writeChildRecord(collection, childFile, current).catch(() => {});
          throw error;
        }

        await this.#deleteDraftIfMatches(normalizedTopicId, {
          targetType: collection === EXTERNAL_ANSWERS_DIRECTORY ? 'external-answer' : 'understanding',
          targetId: normalizedChildId,
          operation: 'update',
        });

        return updatedChild;
      } catch (error) {
        throw this.#mapStorageError(error, `Unable to update content in topic ${normalizedTopicId}`);
      }
    });
  }

  async #deleteChild(topicId, childId, collection, actorUsername) {
    const normalizedTopicId = validateUuid(topicId, 'topicId');
    const normalizedChildId = validateUuid(
      childId,
      collection === EXTERNAL_ANSWERS_DIRECTORY ? 'answerId' : 'understandingId',
    );

    return this.#enqueueOperation(async () => {
      const childFile = this.#childFile(normalizedTopicId, collection, normalizedChildId);
      const tombstoneFile = join(
        dirname(childFile),
        `.deleted-${normalizedChildId}-${randomUUID()}.json`,
      );

      try {
        const [topic] = await Promise.all([
          this.#readTopicRecord(normalizedTopicId),
          this.#readChildRecord(normalizedTopicId, collection, normalizedChildId),
        ]);
        this.#requireTopicOwner(topic, actorUsername);
        const updatedTopic = updateTopicRecord(topic, {}, nextTimestamp(topic.updatedAt));

        await rename(childFile, tombstoneFile);
        try {
          await this.#writeTopicRecord(updatedTopic);
        } catch (error) {
          await rename(tombstoneFile, childFile).catch(() => {});
          throw error;
        }
        await unlink(tombstoneFile).catch(() => {});
        await unlink(this.#englishFile(childFile)).catch((error) => { if (error.code !== 'ENOENT') throw error; });
        await this.#deleteDraftIfMatches(normalizedTopicId, {
          targetType: collection === EXTERNAL_ANSWERS_DIRECTORY ? 'external-answer' : 'understanding',
          targetId: normalizedChildId,
          operation: 'update',
        });
      } catch (error) {
        throw this.#mapStorageError(error, `Unable to delete content from topic ${normalizedTopicId}`);
      }
    });
  }

  async #enqueueOperation(operation) {
    await this.initialize();
    const queued = this.#operationTail.then(operation, operation);
    this.#operationTail = queued.catch(() => {});
    return queued;
  }

  async #readCompleteTopic(topicId, viewerUsername) {
    const topic = await this.#readTopicRecord(topicId);
    this.#requireTopicVisible(topic, viewerUsername);
    const [externalAnswers, understandings, draft] = await Promise.all([
      this.#readCollection(topicId, EXTERNAL_ANSWERS_DIRECTORY),
      this.#readCollection(topicId, UNDERSTANDINGS_DIRECTORY),
      topic.ownerUsername === viewerUsername ? this.#readDraftWithStatus(topicId, topic) : null,
    ]);

    return this.#decorateTopic(topic, externalAnswers, understandings, draft);
  }

  #decorateTopic(topic, externalAnswers, understandings, draft = null) {
    return {
      ...assembleTopic(
      topic,
      externalAnswers.sort(sortByCreation),
      understandings.sort(sortByCreation),
      ),
      draft,
    };
  }

  async #draftTargetUpdatedAt(topicId, topic, draft) {
    if (draft.targetType === 'topic' || draft.operation === 'create') return topic.updatedAt;
    const collection = draft.targetType === 'external-answer'
      ? EXTERNAL_ANSWERS_DIRECTORY
      : UNDERSTANDINGS_DIRECTORY;
    const target = await this.#readChildRecord(topicId, collection, draft.targetId);
    return target.updatedAt;
  }

  async #readDraftRecord(topicId) {
    const value = await this.#readJson(
      this.#draftFile(topicId),
      () => new NotFoundError('Topic draft not found', 'TOPIC_DRAFT_NOT_FOUND'),
    ).catch((error) => {
      if (error instanceof NotFoundError && error.code === 'TOPIC_DRAFT_NOT_FOUND') return null;
      throw error;
    });
    if (!value) return null;
    const draft = deserializeTopicDraft(value);
    if (draft.topicId !== topicId) {
      throw new AppError({
        status: 500,
        code: 'CORRUPT_RESOURCE',
        message: 'A stored topic draft is linked incorrectly',
        expose: false,
      });
    }
    return draft;
  }

  async #readDraftWithStatus(topicId, topic) {
    const draft = await this.#readDraftRecord(topicId);
    if (!draft) return null;
    try {
      const targetUpdatedAt = await this.#draftTargetUpdatedAt(topicId, topic, draft);
      return { ...draft, isCurrent: targetUpdatedAt === draft.baseUpdatedAt };
    } catch (error) {
      if (error instanceof NotFoundError) return { ...draft, isCurrent: false };
      throw error;
    }
  }

  async #deleteDraftIfMatches(topicId, target) {
    const draft = await this.#readDraftRecord(topicId);
    if (
      draft
      && draft.targetType === target.targetType
      && draft.targetId === target.targetId
      && draft.operation === target.operation
    ) {
      await unlink(this.#draftFile(topicId)).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
      });
    }
  }

  #isTopicVisible(topic, viewerUsername) {
    return topic.isPublic || topic.ownerUsername === viewerUsername;
  }

  #requireTopicVisible(topic, viewerUsername) {
    if (!this.#isTopicVisible(topic, viewerUsername)) {
      throw topicNotFound(topic.id);
    }
  }

  #requireTopicOwner(topic, actorUsername) {
    this.#requireTopicVisible(topic, actorUsername);
    if (topic.ownerUsername !== actorUsername) {
      throw new AppError({
        status: 403,
        code: 'TOPIC_FORBIDDEN',
        message: '只有主题所属用户可以编辑此主题。',
      });
    }
  }

  async #readTopicRecord(topicId) {
    const value = await this.#readJson(this.#topicFile(topicId), () => topicNotFound(topicId));
    return deserializeTopic(await this.#localizedRecord(this.#topicFile(topicId), value, ['title', 'question']));
  }

  async #readChildRecord(topicId, collection, childId) {
    const kind = collection === EXTERNAL_ANSWERS_DIRECTORY
      ? 'external-answer'
      : 'understanding';
    let value = await this.#readJson(
      this.#childFile(topicId, collection, childId),
      () => childNotFound(kind, childId, topicId),
    );
    value = await this.#localizedRecord(this.#childFile(topicId, collection, childId), value, collection === EXTERNAL_ANSWERS_DIRECTORY ? ['source', 'content'] : ['content']);
    const child = collection === EXTERNAL_ANSWERS_DIRECTORY
      ? deserializeExternalAnswer(value)
      : deserializeUnderstanding(value);

    if (child.id !== childId || child.topicId !== topicId) {
      throw new AppError({
        status: 500,
        code: 'CORRUPT_RESOURCE',
        message: 'A stored topic resource is linked incorrectly',
        expose: false,
      });
    }

    return child;
  }

  async #readCollection(topicId, collection) {
    const collectionDirectory = this.#collectionDirectory(topicId, collection);
    let entries;

    try {
      entries = await readdir(collectionDirectory, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') {
        throw this.#missingCollectionError(topicId, collection);
      }
      throw error;
    }

    const childIds = entries
      .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
      .map((entry) => basename(entry.name, '.json'))
      .filter(isUuid);
    const settledChildren = await Promise.allSettled(
      childIds.map((childId) => this.#readChildRecord(topicId, collection, childId)),
    );

    return settledChildren.flatMap((result) => {
      if (result.status === 'fulfilled') {
        return [result.value];
      }

      if (result.reason instanceof NotFoundError) {
        return [];
      }

      throw result.reason;
    });
  }

  async #countCollection(topicId, collection) {
    try {
      const entries = await readdir(
        this.#collectionDirectory(topicId, collection),
        { withFileTypes: true },
      );
      return entries.filter((entry) => (
        entry.isFile()
        && entry.name.endsWith('.json')
        && isUuid(basename(entry.name, '.json'))
      )).length;
    } catch (error) {
      if (error.code === 'ENOENT') {
        throw this.#missingCollectionError(topicId, collection);
      }
      throw error;
    }
  }

  #missingCollectionError(topicId, collection) {
    return new AppError({
      status: 500,
      code: 'CORRUPT_RESOURCE',
      message: `Topic ${topicId} is missing its ${collection} resource directory`,
      expose: false,
    });
  }

  async #cleanupTombstones() {
    const topicEntries = await readdir(this.topicsDir, { withFileTypes: true });
    await Promise.all(topicEntries
      .filter((entry) => entry.name.startsWith('.deleted-'))
      .map((entry) => rm(join(this.topicsDir, entry.name), {
        recursive: true,
        force: true,
      }).catch(() => {})));

    const topicDirectories = topicEntries
      .filter((entry) => entry.isDirectory() && isUuid(entry.name))
      .map((entry) => join(this.topicsDir, entry.name));
    await Promise.all(topicDirectories.flatMap((topicDirectory) => (
      [topicDirectory, EXTERNAL_ANSWERS_DIRECTORY, UNDERSTANDINGS_DIRECTORY]
        .map((location, index) => (
          index === 0 ? location : join(topicDirectory, location)
        ))
        .map(async (directory) => {
          let entries;
          try {
            entries = await readdir(directory, { withFileTypes: true });
          } catch (error) {
            if (error.code === 'ENOENT') return;
            throw error;
          }
          await Promise.all(entries
            .filter((entry) => (
              entry.name.startsWith('.deleted-') || entry.name.endsWith('.tmp')
            ))
            .map((entry) => rm(join(directory, entry.name), {
              recursive: entry.isDirectory(),
              force: true,
            }).catch(() => {})));
        })
    )));
  }

  async #readJson(filePath, createNotFoundError) {
    let raw;

    try {
      raw = await readFile(filePath, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') {
        throw createNotFoundError();
      }
      throw error;
    }

    try {
      const value = JSON.parse(raw);
      if (!isPlainObject(value)) {
        throw new TypeError('Expected a JSON object');
      }
      return value;
    } catch (error) {
      throw new AppError({
        status: 500,
        code: 'CORRUPT_RESOURCE',
        message: 'A stored topic resource is invalid',
        expose: false,
        cause: error,
      });
    }
  }

  async #atomicWriteJson(filePath, value) {
    const temporaryFile = join(
      dirname(filePath),
      `.${basename(filePath)}.${process.pid}.${randomUUID()}.tmp`,
    );

    await mkdir(dirname(filePath), { recursive: true });

    try {
      await writeFile(temporaryFile, `${JSON.stringify(value, null, 2)}\n`, {
        encoding: 'utf8',
        flag: 'wx',
      });
      await rename(temporaryFile, filePath);
    } finally {
      await unlink(temporaryFile).catch(() => {});
    }
  }

  #englishFile(filePath) {
    return filePath.replace(/\.json$/, '.en.json');
  }

  async #optionalJson(filePath) {
    return this.#readJson(filePath, () => new NotFoundError('Language resource not found'))
      .catch((error) => { if (error instanceof NotFoundError) return null; throw error; });
  }

  async #localizedRecord(filePath, base, fields) {
    const hasChinese = fields.every((field) => typeof base[field] === 'string' && base[field].trim());
    if (currentLocale() === 'zh' && hasChinese) return base;
    const english = await this.#optionalJson(this.#englishFile(filePath));
    if (!english) return base;
    // Only content fields can be localized; IDs, category and timestamps remain shared.
    const content = Object.fromEntries(fields.filter((field) => typeof english[field] === 'string' && english[field].trim()).map((field) => [field, english[field]]));
    return { ...base, ...content };
  }

  async #writeLocalizedRecord(filePath, record, fields, writeContent) {
    const existing = await this.#optionalJson(filePath);
    const base = { ...(existing ?? {}), ...record };
    // Never copy the displayed fallback/translation into the other language.
    for (const field of fields) {
      if (existing && Object.hasOwn(existing, field)) base[field] = existing[field];
      else delete base[field];
    }
    const englishPath = this.#englishFile(filePath);
    let previousEnglish;
    if (writeContent && currentLocale() === 'en') {
      previousEnglish = await this.#optionalJson(englishPath);
      await this.#atomicWriteJson(englishPath, Object.fromEntries(fields.map((field) => [field, record[field]])));
    } else if (writeContent) {
      for (const field of fields) base[field] = record[field];
    }
    try {
      await this.#atomicWriteJson(filePath, base);
    } catch (error) {
      if (writeContent && currentLocale() === 'en') {
        if (previousEnglish) await this.#atomicWriteJson(englishPath, previousEnglish);
        else await unlink(englishPath).catch(() => {});
      }
      throw error;
    }
  }

  #writeTopicRecord(topic, writeContent = false) {
    return this.#writeLocalizedRecord(this.#topicFile(topic.id), serializeTopic(topic), ['title', 'question'], writeContent);
  }

  #writeChildRecord(collection, filePath, child) {
    const serialized = collection === EXTERNAL_ANSWERS_DIRECTORY
      ? serializeExternalAnswer(child)
      : serializeUnderstanding(child);
    return this.#writeLocalizedRecord(filePath, serialized, collection === EXTERNAL_ANSWERS_DIRECTORY ? ['source', 'content'] : ['content'], true);
  }

  #topicDirectory(topicId) {
    return join(this.topicsDir, topicId);
  }

  #topicFile(topicId) {
    return join(this.#topicDirectory(topicId), TOPIC_FILE);
  }

  #draftFile(topicId) {
    return join(this.#topicDirectory(topicId), DRAFT_FILE);
  }

  #collectionDirectory(topicId, collection) {
    return join(this.#topicDirectory(topicId), collection);
  }

  #childFile(topicId, collection, childId) {
    return join(this.#collectionDirectory(topicId, collection), `${childId}.json`);
  }

  #mapStorageError(error, message) {
    if (error instanceof AppError) {
      return error;
    }

    return new StorageError(message, error);
  }
}
