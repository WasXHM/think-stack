import { t } from '../i18n/index.js';
import React, { useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

import { isJavaScriptLanguage } from '../utils/javascript-runner.js';
import CodeRunnerDialog from './CodeRunnerDialog.js';
import Icon from './Icon.js';

function SafeLink({ href = '', children, node: _node, ...props }) {
  const external = /^https?:\/\//i.test(href);
  return (
    <a
      href={href}
      {...(external ? { target: '_blank', rel: 'noreferrer noopener' } : {})}
      {...props}
    >
      {children}
    </a>
  );
}

function SafeImage({ src = '', alt = '', node: _node, ...props }) {
  const allowed = /^(?:https?:\/\/|\.{1,2}\/|\/(?!\/))/i.test(src);
  if (!allowed) {
    return null;
  }
  return (
    <img
      alt={alt}
      decoding="async"
      loading="lazy"
      referrerPolicy="no-referrer"
      src={src}
      {...props}
    />
  );
}

function nodeText(node) {
  if (!node) return '';
  if (node.type === 'text') return node.value ?? '';
  return (node.children ?? []).map(nodeText).join('');
}

function codeBlockDetails(node) {
  const codeNode = node?.children?.find(
    (child) => child.type === 'element' && child.tagName === 'code',
  );
  if (!codeNode) return null;
  const classNames = Array.isArray(codeNode.properties?.className)
    ? codeNode.properties.className
    : [codeNode.properties?.className].filter(Boolean);
  const language = classNames
    .map(String)
    .find((className) => className.startsWith('language-'))
    ?.slice('language-'.length) ?? '';
  return { code: nodeText(codeNode), language };
}

export default function MarkdownContent({ children, className = '', runnableCode = false }) {
  const [selectedCode, setSelectedCode] = useState(null);

  return (
    <>
      <div className={`markdown-content ${className}`.trim()}>
        <ReactMarkdown
          remarkPlugins={[remarkGfm]}
          components={{
            a: SafeLink,
            img: SafeImage,
            pre: ({ children: preChildren, node, ...props }) => {
              const details = codeBlockDetails(node);
              if (!runnableCode || !isJavaScriptLanguage(details?.language)) {
                return <pre {...props}>{preChildren}</pre>;
              }
              return (
                <div className="markdown-code-block">
                  <div className="markdown-code-block__toolbar">
                    <span>JavaScript</span>
                    <button
                      aria-label={t('运行这个 JavaScript 代码块')}
                      className="markdown-code-block__run"
                      onClick={() => setSelectedCode(details.code)}
                      type="button"
                    >
                      <Icon name="play" size={14} />
                      {t('运行')}
                    </button>
                  </div>
                  <pre {...props}>{preChildren}</pre>
                </div>
              );
            },
            table: ({ children: tableChildren }) => (
              <div className="markdown-table-wrap" tabIndex="0">
                <table>{tableChildren}</table>
              </div>
            ),
          }}
        >
          {String(children ?? '')}
        </ReactMarkdown>
      </div>
      <CodeRunnerDialog
        initialCode={selectedCode ?? ''}
        onClose={() => setSelectedCode(null)}
        open={selectedCode !== null}
      />
    </>
  );
}
