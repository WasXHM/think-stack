import SpeechProvider from '../../components/SpeechProvider.js';
import SpeechButton from '../../components/SpeechButton.js';
import { t } from '../../i18n/index.js';
import { useLanguage } from '../../i18n/LanguageProvider.js';
import { useCategories } from '../../components/CategoryContext.js';
import TopicCategory from '../../components/TopicCategory.js';
import { useAuth } from '../../components/AuthContext.js';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate, useOutletContext, useParams } from 'react-router-dom';

import { Button, IconButton } from '../../components/Button.js';
import ConfirmDialog from '../../components/ConfirmDialog.js';
import DateTime from '../../components/DateTime.js';
import EntryDrawer from '../../components/EntryDrawer.js';
import Icon from '../../components/Icon.js';
import MarkdownContent from '../../components/MarkdownContent.js';
import PageHeader from '../../components/PageHeader.js';
import StatePanel, { DetailSkeleton } from '../../components/StatePanel.js';
import { useToast } from '../../components/ToastProvider.js';
import usePageTitle from '../../hooks/usePageTitle.js';
import {
  deleteExternalAnswer,
  deleteTopic,
  deleteUnderstanding,
  getTopic,
} from '../../services/topics.js';
import { formatDate, getErrorMessage } from '../../utils/format.js';
import { draftMatches, isCurrentTopicDraft, isNewerTopicDraft } from '../../utils/topic-drafts.js';
import { isTopicOwner } from '../../utils/topic-ownership.js';

function EntryActions({ canEdit, label, onEdit, onDelete }) {
  if (!canEdit) return null;
  return (
    <div className="entry-actions">
      <IconButton icon="edit" label={t("编辑{p0}", {
  p0: label
})} onClick={onEdit} />
      <IconButton
        className="icon-button--danger"
        icon="trash"
        label={t("删除{p0}", {
  p0: label
})}
        onClick={onDelete}
      />
    </div>
  );
}

function ExternalAnswerEntry({ canEdit, entry, onEdit, onDelete }) {
  return (
    <article className="content-entry external-answer-entry">
      <header className="content-entry__header content-entry__header--speech">
        <div>
          <span className="source-label">{entry.source || t("未注明来源")}</span>
          <div className="content-entry__time">
            <DateTime prefix={t("记录于")} value={entry.createdAt} />
            {entry.updatedAt && entry.updatedAt !== entry.createdAt ? (
              <DateTime prefix={t("更新于")} value={entry.updatedAt} />
            ) : null}
          </div>
        </div>
        <div className="entry-reading-actions">
          <SpeechButton id={`answer:${entry.id}`} markdown={entry.content} label={t("外部解答")} />
        <EntryActions canEdit={canEdit} label={t("来自 {p0} 的外部解答", {
  p0: entry.source || t('未注明来源')
})} onDelete={onDelete} onEdit={onEdit} />
        </div>
      </header>
      <MarkdownContent runnableCode>{entry.content}</MarkdownContent>
    </article>
  );
}

function UnderstandingEntry({ canEdit, entry, index, onEdit, onDelete }) {
  return (
    <article className="understanding-entry">
      <div className="understanding-entry__marker" aria-hidden="true">
        <span>{String(index + 1).padStart(2, '0')}</span>
      </div>
      <div className="understanding-entry__content">
        <header className="content-entry__header content-entry__header--speech">
          <div>
            <p className="understanding-entry__label">{t("阶段理解")} {String(index + 1).padStart(2, '0')}</p>
            <div className="content-entry__time">
              <DateTime prefix={t("记录于")} value={entry.createdAt} />
              {entry.updatedAt && entry.updatedAt !== entry.createdAt ? (
                <DateTime prefix={t("修订于")} value={entry.updatedAt} />
              ) : null}
            </div>
          </div>
          <div className="entry-reading-actions">
            <SpeechButton id={`understanding:${entry.id}`} markdown={entry.content} label={t("第 {p0} 条理解", { p0: index + 1 })} />
          <EntryActions canEdit={canEdit} label={t("第 {p0} 条理解", {
  p0: index + 1
})} onDelete={onDelete} onEdit={onEdit} />
          </div>
        </header>
        <MarkdownContent runnableCode>{entry.content}</MarkdownContent>
      </div>
    </article>
  );
}

function SectionHeading({ canEdit, eyebrow, title, count, actionLabel, onAction, id }) {
  return (
    <div className="section-heading section-heading--detail">
      <div>
        <p className="eyebrow">{eyebrow}</p>
        <h2 id={id}>{title}</h2>
        <span>{count} {t("条记录")}</span>
      </div>
      {canEdit && <Button onClick={onAction} size="small" variant="secondary">
        <Icon name="plus" size={17} />
        {actionLabel}
      </Button>}
    </div>
  );
}

function TopicDetailContent() {
  const { categoryRevision } = useCategories();
  const { user } = useAuth();
  const { locale, changeLanguage } = useLanguage();
  const { topicId } = useParams();
  const navigate = useNavigate();
  const { refreshTopicIndex } = useOutletContext();
  const { notify } = useToast();
  const [topic, setTopic] = useState(null);
  const [status, setStatus] = useState('loading');
  const [error, setError] = useState('');
  const [editor, setEditor] = useState(null);
  const [deleteTarget, setDeleteTarget] = useState(null);
  const canEdit = isTopicOwner(topic, user);
  const newerDraft = canEdit && isNewerTopicDraft(topic, topic?.draft) ? topic.draft : null;

  usePageTitle(topic?.title ?? t("主题详情"));

  const load = useCallback((signal) => {
    setStatus('loading');
    setError('');
    return getTopic(topicId, { signal })
      .then((data) => {
        setTopic(data);
        setEditor((current) => {
          if (!current?.entry) return current;
          const collection = current.kind === 'answer' ? data.externalAnswers : data.understandings;
          const localizedEntry = collection?.find((item) => item.id === current.entry.id);
          return localizedEntry ? { ...current, entry: localizedEntry } : null;
        });
        setStatus('success');
        return data;
      })
      .catch((loadError) => {
        if (loadError.name !== 'AbortError') {
          setError(getErrorMessage(loadError, t("暂时无法读取这个主题。")));
          setStatus(loadError.status === 404 ? 'not-found' : 'error');
        }
      });
  }, [locale, topicId, user?.username]);

  useEffect(() => {
    const controller = new AbortController();
    load(controller.signal);
    return () => controller.abort();
  }, [load, categoryRevision]);

  const externalAnswers = useMemo(
    () => [...(topic?.externalAnswers ?? [])].sort(
      (left, right) => new Date(left.createdAt).getTime() - new Date(right.createdAt).getTime(),
    ),
    [topic?.externalAnswers],
  );
  const understandings = useMemo(
    () => [...(topic?.understandings ?? [])].sort(
      (left, right) => new Date(left.createdAt).getTime() - new Date(right.createdAt).getTime(),
    ),
    [topic?.understandings],
  );

  async function handleSaved(saved, { kind, editing }) {
    const collection = kind === 'answer' ? 'externalAnswers' : 'understandings';
    setTopic((current) => {
      const existing = current[collection] ?? [];
      const next = editing
        ? existing.map((item) => (item.id === saved.id ? saved : item))
        : [...existing, saved];
      return {
        ...current,
        [collection]: next,
        updatedAt: saved.updatedAt ?? current.updatedAt,
      };
    });
    setEditor(null);
    notify(
      kind === 'answer'
        ? editing ? t("外部解答已更新。") : t("外部解答已添加。")
        : editing ? t("理解记录已修订。") : t("新的理解已加入时间线。"),
    );
    void refreshTopicIndex();
  }

  async function confirmDelete() {
    if (deleteTarget.kind === 'topic') {
      await deleteTopic(topicId);
      setDeleteTarget(null);
      notify(t("主题及其全部记录已删除。"));
      navigate('/', { replace: true });
      return;
    }

    if (deleteTarget.kind === 'answer') {
      await deleteExternalAnswer(topicId, deleteTarget.entry.id);
      try {
        setTopic(await getTopic(topicId));
      } catch {
        setTopic((current) => ({
          ...current,
          updatedAt: new Date().toISOString(),
          externalAnswers: (current.externalAnswers ?? []).filter(
            (item) => item.id !== deleteTarget.entry.id,
          ),
        }));
      }
      notify(t("外部解答已删除。"));
    } else {
      await deleteUnderstanding(topicId, deleteTarget.entry.id);
      try {
        setTopic(await getTopic(topicId));
      } catch {
        setTopic((current) => ({
          ...current,
          updatedAt: new Date().toISOString(),
          understandings: (current.understandings ?? []).filter(
            (item) => item.id !== deleteTarget.entry.id,
          ),
        }));
      }
      notify(t("理解记录已删除。"));
    }
    setDeleteTarget(null);
    void refreshTopicIndex();
  }

  function deleteDescription() {
    if (!deleteTarget) return null;
    if (deleteTarget.kind === 'topic') {
      return (
        <p>{t("将删除原始问题、{answers} 个外部解答和 {notes} 条理解记录。这个操作无法撤销。", { answers: externalAnswers.length, notes: understandings.length })}</p>
      );
    }
    if (deleteTarget.kind === 'answer') {
      return (
        <p>{t("将永久删除来自“{source}”、记录于 {date} 的外部解答。", { source: deleteTarget.entry.source || t("未注明来源"), date: formatDate(deleteTarget.entry.createdAt) })}</p>
      );
    }
    return (
      <p>{t("将永久删除记录于 {date} 的理解。这会让认知演进时间线缺少一条历史。", { date: formatDate(deleteTarget.entry.createdAt) })}</p>
    );
  }

  function moveToSection(sectionId) {
    const section = document.getElementById(sectionId);
    section?.focus({ preventScroll: true });
    section?.scrollIntoView({ block: 'start' });
  }

  function openTopicEditor() {
    if (draftMatches(topic?.draft, {
      targetType: 'topic',
      targetId: null,
      operation: 'update',
    }) && isCurrentTopicDraft(topic, topic.draft) && topic.draft.locale !== locale) {
      changeLanguage(topic.draft.locale);
    }
    navigate(`/topics/${topicId}/edit`);
  }

  function openEntryEditor(kind, entry = null) {
    const targetType = kind === 'answer' ? 'external-answer' : 'understanding';
    const matchingDraft = draftMatches(topic?.draft, {
      targetType,
      targetId: entry?.id ?? null,
      operation: entry ? 'update' : 'create',
    }) && isCurrentTopicDraft(topic, topic.draft);
    if (matchingDraft && topic.draft.locale !== locale) {
      changeLanguage(topic.draft.locale);
    }
    setEditor({ kind, entry });
  }

  function continueDraft() {
    if (!newerDraft) return;
    if (newerDraft.targetType === 'topic') {
      openTopicEditor();
      return;
    }
    const kind = newerDraft.targetType === 'external-answer' ? 'answer' : 'understanding';
    const collection = kind === 'answer' ? externalAnswers : understandings;
    const entry = newerDraft.operation === 'update'
      ? collection.find((item) => item.id === newerDraft.targetId)
      : null;
    openEntryEditor(kind, entry);
  }

  function draftTargetLabel(draft) {
    if (draft.targetType === 'topic') return t("主题内容草稿");
    if (draft.targetType === 'external-answer') return t("外部解答草稿");
    return t("理解记录草稿");
  }

  if (status === 'loading') {
    return <div className="page"><DetailSkeleton /></div>;
  }

  if (status === 'error' || status === 'not-found') {
    return (
      <div className="page page--narrow">
        <StatePanel
          action={status === 'error' ? () => load() : undefined}
          actionLabel={status === 'error' ? t("重新读取") : t("返回全部思考")}
          actionTo={status === 'not-found' ? '/' : undefined}
          description={status === 'not-found' ? t("这个主题可能已被删除或移动。") : error}
          icon={status === 'error' ? 'refresh' : 'alert'}
          title={status === 'not-found' ? t("没有找到这个主题") : t("主题暂时无法读取")}
          tone={status === 'error' ? 'error' : 'neutral'}
        />
      </div>
    );
  }

  return (
    <div className="page topic-detail-page">
      <PageHeader
        actions={canEdit && (
          <Button onClick={openTopicEditor} variant="secondary">
            <Icon name="edit" size={17} /> {t("编辑主题")} </Button>
        )}
        description={t("创建于 {p0} · 最近更新 {p1}", {
  p0: formatDate(topic.createdAt),
  p1: formatDate(topic.updatedAt)
})}
        eyebrow={t("TOPIC / 思考主题")}
        title={topic.title}
      />

      {newerDraft ? (
        <section className="draft-notice" aria-labelledby="draft-notice-title">
          <Icon name="edit" size={20} />
          <div>
            <strong id="draft-notice-title">{t("有未提交的草稿")}</strong>
            <p>{t("{target}更新于 {time}，当前仍显示正式内容。", {
              target: draftTargetLabel(newerDraft),
              time: formatDate(newerDraft.updatedAt, { withTime: true }),
            })}</p>
          </div>
          <Button onClick={continueDraft} size="small" variant="secondary">{t("继续编辑草稿")}</Button>
        </section>
      ) : null}

      <div className="topic-detail-layout">
        <div className="topic-detail-main">
          <section aria-labelledby="question-heading" className="detail-section question-section" id="question" tabIndex="-1">
            <div className="section-heading section-heading--detail">
              <div>
                <p className="eyebrow">QUESTION</p>
                <h2 id="question-heading">{t("原始问题")}</h2>
                <span>{t("为什么会产生这个问题")}</span>
              </div>
              <SpeechButton id={`question:${topic.id}`} markdown={topic.question} label={t("原始问题")} />
            </div>
            <MarkdownContent runnableCode>{topic.question}</MarkdownContent>
          </section>

          <section aria-labelledby="answers-heading" className="detail-section" id="external-answers" tabIndex="-1">
            <SectionHeading
              actionLabel={t("添加外部解答")}
              canEdit={canEdit}
              count={externalAnswers.length}
              eyebrow="EXTERNAL ANSWERS"
              id="answers-heading"
              onAction={() => openEntryEditor('answer')}
              title={t("外部解答")}
            />
            {externalAnswers.length ? (
              <div className="content-entry-list">
                {externalAnswers.map((entry) => (
                  <ExternalAnswerEntry
                    canEdit={canEdit}
                    entry={entry}
                    key={entry.id}
                    onDelete={() => setDeleteTarget({ kind: 'answer', entry })}
                    onEdit={() => openEntryEditor('answer', entry)}
                  />
                ))}
              </div>
            ) : (
              <StatePanel
                action={canEdit ? () => openEntryEditor('answer') : undefined}
                actionLabel={t("添加第一条解答")}
                compact
                description={t("把来自模型、文章或技术社区的回答作为独立记录保存在这里。")}
                icon="book"
                title={t("还没有外部解答")}
              />
            )}
          </section>

          <section aria-labelledby="understandings-heading" className="detail-section" id="understandings" tabIndex="-1">
            <SectionHeading
              actionLabel={t("添加我的理解")}
              canEdit={canEdit}
              count={understandings.length}
              eyebrow="MY UNDERSTANDINGS"
              id="understandings-heading"
              onAction={() => openEntryEditor('understanding')}
              title={t("我的理解")}
            />
            <p className="section-introduction">{t("新增理解会追加到时间线，不会覆盖过去的记录。")}</p>
            {understandings.length ? (
              <div className="understanding-timeline">
                {understandings.map((entry, index) => (
                  <UnderstandingEntry
                    canEdit={canEdit}
                    entry={entry}
                    index={index}
                    key={entry.id}
                    onDelete={() => setDeleteTarget({ kind: 'understanding', entry })}
                    onEdit={() => openEntryEditor('understanding', entry)}
                  />
                ))}
              </div>
            ) : (
              <StatePanel
                action={canEdit ? () => openEntryEditor('understanding') : undefined}
                actionLabel={t("记录第一版理解")}
                compact
                description={t("当你形成阶段性判断后，把依据、不确定处和当前结论记录下来。")}
                icon="lightbulb"
                title={t("尚未形成自己的理解")}
              />
            )}
          </section>
        </div>

        <aside className="topic-detail-aside" aria-label={t("主题概览")}>
          <div className="topic-overview">
            <p className="eyebrow">OVERVIEW</p>
            <h2>{t("本题概览")}</h2>
            <TopicCategory key={topic.id} topic={topic} onSaved={setTopic} />
            <dl className="topic-overview__dates topic-overview__identity">
              <div><dt>{t("所属用户")}</dt><dd>{topic.ownerUsername}</dd></div>
              <div><dt>{t("可见范围")}</dt><dd><span className="visibility-badge">{topic.isPublic ? t("公开") : t("私有")}</span></dd></div>
            </dl>
            <dl className="topic-overview__counts">
              <div><dt>{t("外部解答")}</dt><dd>{externalAnswers.length}</dd></div>
              <div><dt>{t("我的理解")}</dt><dd>{understandings.length}</dd></div>
            </dl>
            <dl className="topic-overview__dates">
              <div><dt>{t("创建")}</dt><dd><DateTime value={topic.createdAt} /></dd></div>
              <div><dt>{t("更新")}</dt><dd><DateTime value={topic.updatedAt} /></dd></div>
            </dl>
          </div>
          <nav aria-label={t("主题内容索引")} className="topic-index">
            <button onClick={() => moveToSection('question')} type="button"><span>01</span>{t("原始问题")}</button>
            <button onClick={() => moveToSection('external-answers')} type="button"><span>02</span>{t("外部解答")}</button>
            <button onClick={() => moveToSection('understandings')} type="button"><span>03</span>{t("我的理解")}</button>
          </nav>
          {canEdit && <><div className="topic-quick-actions">
            <Button onClick={() => openEntryEditor('understanding')} variant="primary">
              <Icon name="plus" size={17} />{t("添加我的理解")} </Button>
            <Button onClick={() => openEntryEditor('answer')} variant="secondary">
              <Icon name="plus" size={17} />{t("添加外部解答")} </Button>
          </div>
          <button
            className="danger-text-button"
            onClick={() => setDeleteTarget({ kind: 'topic' })}
            type="button"
          >
            <Icon name="trash" size={17} /> {t("删除此主题")} </button></>}
        </aside>
      </div>

      <EntryDrawer
        entry={editor?.entry ?? null}
        kind={editor?.kind ?? 'answer'}
        onClose={() => setEditor(null)}
        onSaved={handleSaved}
        open={canEdit && Boolean(editor)}
        draft={topic.draft}
        onDraftChange={(draft) => setTopic((current) => ({ ...current, draft }))}
        topicId={topicId}
        topicUpdatedAt={topic.updatedAt}
      />
      <ConfirmDialog
        confirmLabel={deleteTarget?.kind === 'topic' ? t("永久删除主题") : t("永久删除记录")}
        description={deleteDescription()}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={confirmDelete}
        open={canEdit && Boolean(deleteTarget)}
        title={deleteTarget?.kind === 'topic' ? t("删除“{p0}”？", {
  p0: topic.title
}) : t("删除这条记录？")}
      />
    </div>
  );
}

export default function TopicDetailModule() {
  const { topicId } = useParams();
  return <SpeechProvider key={topicId}><TopicDetailContent /></SpeechProvider>;
}
