import React, {type ReactNode, useRef, useState} from 'react';
import useDocusaurusContext from '@docusaurus/useDocusaurusContext';
import useBaseUrl from '@docusaurus/useBaseUrl';
import {useDoc} from '@docusaurus/plugin-content-docs/client';

export function useChinese() {
  return useDocusaurusContext().i18n.currentLocale === 'zh';
}

export function useMarkdownUrl() {
  return useDoc().metadata.permalink + '.md';
}

export function AgentPrompt({title, copyLabel, children}: {
  title: string;
  copyLabel: string;
  children: ReactNode;
}) {
  const chinese = useChinese();
  const content = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState('');

  async function copy() {
    if (!content.current) return;
    try {
      await navigator.clipboard.writeText(content.current.innerText.trim());
      setStatus(chinese ? '已复制' : 'Copied');
    } catch {
      setStatus(chinese ? '复制失败' : 'Copy failed');
    }
  }

  return (
    <section className="awb-prompt">
      <header>
        <strong>{title}</strong>
        <button type="button" onClick={copy}>{copyLabel}</button>
        <span role="status">{status}</span>
      </header>
      <div className="awb-prompt-content" ref={content}>{children}</div>
    </section>
  );
}

export function Steps({children}: {children: ReactNode}) {
  return <ol className="awb-steps">{children}</ol>;
}

export function Step({number, title, children}: {
  number: number;
  title: string;
  children: ReactNode;
}) {
  return (
    <li>
      <span className="awb-step-number" aria-hidden="true">{number}</span>
      <div><strong>{title}</strong>{children}</div>
    </li>
  );
}

export function EndpointBar() {
  const chinese = useChinese();
  const markdown = useMarkdownUrl();
  const index = useBaseUrl('/llms.txt');
  const full = useBaseUrl('/llms-full.txt');
  return (
    <nav className="awb-endpoints" aria-label={chinese ? 'Agent 接口' : 'Agent access'}>
      <a href={markdown}>{chinese ? '查看 .md' : 'View .md'}</a>
      <a href={index}>llms.txt</a>
      <a href={full}>llms-full.txt</a>
    </nav>
  );
}
