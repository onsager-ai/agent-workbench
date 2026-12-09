import React, {useRef, useState} from 'react';
import useDocusaurusContext from '@docusaurus/useDocusaurusContext';
import type {Props} from '@theme/DocItem/Content';
import OriginalContent from '@theme-original/DocItem/Content';
import {useChinese, useMarkdownUrl} from '@site/src/components/DocsBlocks';

export default function DocItemContent(props: Props) {
  const chinese = useChinese();
  const markdown = useMarkdownUrl();
  const {siteConfig} = useDocusaurusContext();
  const [status, setStatus] = useState('');
  const options = useRef<HTMLDetailsElement>(null);
  const request = chinese
    ? '请阅读这份 Agent Workbench 文档，并根据文档协助我。'
    : 'Read this Agent Workbench documentation and help me follow it.';
  const query = encodeURIComponent(request + '\n\n' + new URL(markdown, siteConfig.url).href);

  async function copy() {
    if (options.current) options.current.open = false;
    setStatus('');
    try {
      const response = await fetch(markdown);
      if (!response.ok) throw new Error('Markdown request failed');
      await navigator.clipboard.writeText(await response.text());
      setStatus(chinese ? '已复制' : 'Copied');
    } catch {
      setStatus(chinese ? '复制失败' : 'Copy failed');
    }
  }

  return (
    <>
      <div className="awb-page-actions">
        <span role="status">{status}</span>
        <div className="awb-copy-split">
          <button type="button" onClick={copy}>{chinese ? '复制本页' : 'Copy page'}</button>
          <details ref={options} onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.currentTarget.open = false;
              event.currentTarget.querySelector('summary')?.focus();
            }
          }} onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
          }}>
            <summary aria-label={chinese ? '本页复制选项' : 'Page copy options'}>▾</summary>
            <div className="awb-copy-options">
              <button type="button" onClick={copy}>{chinese ? '复制为 Markdown' : 'Copy Markdown'}</button>
              <a href={markdown}>{chinese ? '查看 .md' : 'View .md'}</a>
              <a href={'https://claude.ai/new?q=' + query} target="_blank" rel="noreferrer">{chinese ? '在 Claude 中打开 ↗' : 'Open in Claude ↗'}</a>
              <a href={'https://chatgpt.com/?q=' + query} target="_blank" rel="noreferrer">{chinese ? '在 ChatGPT 中打开 ↗' : 'Open in ChatGPT ↗'}</a>
            </div>
          </details>
        </div>
      </div>
      <OriginalContent {...props} />
    </>
  );
}
