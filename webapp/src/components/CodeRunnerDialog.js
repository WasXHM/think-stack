import { t } from '../i18n/index.js';
import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import useDialogFocus from '../hooks/useDialogFocus.js';
import { createJavaScriptRunner } from '../utils/javascript-runner.js';
import { Button, IconButton } from './Button.js';
import Icon from './Icon.js';

const EMPTY_RUNNER = { cancel() {} };

function runnerErrorMessage(error) {
  if (error?.code === 'RUN_TIMEOUT') return t('运行超过 5 秒，已自动停止。');
  if (error?.code === 'RUN_UNSUPPORTED') return t('当前浏览器无法启动 JavaScript 运行环境。');
  return error?.message || t('JavaScript 运行失败，请检查代码后重试。');
}

export default function CodeRunnerDialog({ open, initialCode, onClose }) {
  const panelRef = useRef(null);
  const runnerRef = useRef(EMPTY_RUNNER);
  const runVersionRef = useRef(0);
  const [code, setCode] = useState(initialCode);
  const [output, setOutput] = useState([]);
  const [status, setStatus] = useState('idle');
  const [error, setError] = useState('');

  useDialogFocus({ open, containerRef: panelRef, onClose });

  useEffect(() => {
    if (!open) return undefined;
    setCode(initialCode);
    setOutput([]);
    setStatus('idle');
    setError('');
    return () => {
      runVersionRef.current += 1;
      runnerRef.current.cancel();
      runnerRef.current = EMPTY_RUNNER;
    };
  }, [initialCode, open]);

  if (!open) return null;

  function handleRun() {
    runnerRef.current.cancel();
    const runVersion = runVersionRef.current + 1;
    runVersionRef.current = runVersion;
    setOutput([]);
    setError('');
    setStatus('running');

    const runner = createJavaScriptRunner(code, {
      onOutput(line) {
        if (runVersionRef.current !== runVersion) return;
        if (line.level === 'clear') {
          setOutput([]);
          return;
        }
        setOutput((current) => [
          ...current,
          {
            ...line,
            text: line.text === 'OUTPUT_LIMIT_REACHED'
              ? t('输出超过 500 条，后续内容已省略。')
              : line.text,
          },
        ]);
      },
    });
    runnerRef.current = runner;

    runner.promise.then(() => {
      if (runVersionRef.current !== runVersion) return;
      setStatus('success');
      runnerRef.current = EMPTY_RUNNER;
    }).catch((runError) => {
      if (runVersionRef.current !== runVersion || runError?.code === 'RUN_CANCELLED') return;
      setError(runnerErrorMessage(runError));
      setStatus('error');
      runnerRef.current = EMPTY_RUNNER;
    });
  }

  return createPortal(
    <div className="overlay-layer overlay-layer--dialog">
      <button
        aria-label={t('关闭代码运行窗口')}
        className="overlay-backdrop"
        onClick={onClose}
        tabIndex="-1"
        type="button"
      />
      <section
        aria-labelledby="code-runner-title"
        aria-modal="true"
        className="code-runner-dialog"
        ref={panelRef}
        role="dialog"
        tabIndex="-1"
      >
        <header className="code-runner-dialog__header">
          <div>
            <p className="eyebrow">JavaScript</p>
            <h2 id="code-runner-title">{t('运行代码')}</h2>
          </div>
          <IconButton icon="close" label={t('关闭代码运行窗口')} onClick={onClose} />
        </header>

        <div className="code-runner-dialog__workspace">
          <section className="code-runner-pane code-runner-pane--editor">
            <div className="code-runner-pane__header">
              <label htmlFor="code-runner-editor">{t('代码编辑器')}</label>
              <span>JavaScript</span>
            </div>
            <textarea
              autoCapitalize="off"
              autoComplete="off"
              autoCorrect="off"
              data-autofocus
              id="code-runner-editor"
              onChange={(event) => setCode(event.target.value)}
              spellCheck="false"
              value={code}
            />
          </section>

          <section className="code-runner-pane code-runner-pane--output">
            <div className="code-runner-pane__header code-runner-pane__header--output">
              <div>
                <h3>{t('控制台输出')}</h3>
                <span aria-live="polite">
                  {status === 'success' ? t('运行完成') : status === 'error' ? t('运行出错') : ''}
                </span>
              </div>
              <Button busy={status === 'running'} busyLabel={t('运行中…')} onClick={handleRun} variant="primary">
                <Icon name="play" size={16} />
                {t('开始运行')}
              </Button>
            </div>
            <div
              aria-live="polite"
              aria-relevant="additions text"
              className="code-runner-output"
              role="log"
            >
              {output.map((line, index) => (
                <pre className={`code-runner-output__line is-${line.level}`} key={`${index}-${line.text}`}>
                  {line.text || ' '}
                </pre>
              ))}
              {status === 'idle' && output.length === 0 ? (
                <p className="code-runner-output__state">{t('点击“开始运行”后，console 输出会显示在这里。')}</p>
              ) : null}
              {status === 'running' && output.length === 0 ? (
                <p className="code-runner-output__state">{t('正在运行代码…')}</p>
              ) : null}
              {status === 'success' && output.length === 0 ? (
                <p className="code-runner-output__state">{t('运行完成，没有打印内容。')}</p>
              ) : null}
              {error ? <pre className="code-runner-output__error">{error}</pre> : null}
            </div>
          </section>
        </div>
      </section>
    </div>,
    document.body,
  );
}
