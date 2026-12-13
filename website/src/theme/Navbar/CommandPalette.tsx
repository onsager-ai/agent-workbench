import React, {useEffect, useRef, useState} from 'react';
import Link from '@docusaurus/Link';
import useBaseUrl from '@docusaurus/useBaseUrl';
import useDocusaurusContext from '@docusaurus/useDocusaurusContext';
import {usePluginData} from '@docusaurus/useGlobalData';
import {useColorMode} from '@docusaurus/theme-common';
import {useLanguages} from './LanguageSwitch';
import styles from './Navbar.module.css';

type SearchPage = {
  id: string;
  title: string;
  description: string;
  sections: {title: string; anchor: string}[];
  locale: string;
};

export default function CommandPalette() {
  const {i18n} = useDocusaurusContext();
  const chinese = i18n.currentLocale === 'zh';
  const docsBase = useBaseUrl('/docs/');
  const {colorMode, setColorMode} = useColorMode();
  const alternate = useLanguages().find(({current}) => !current);
  const pages = usePluginData('awb-docs-search') as SearchPage[];
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const searchLabel = chinese ? '搜索文档' : 'Search docs';

  function open() {
    if (!dialog.current || dialog.current.open) return;
    setQuery('');
    dialog.current.showModal();
    input.current?.focus();
  }

  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        open();
      }
    }
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, []);

  const normalized = query.trim().toLowerCase();
  const matches = (...terms: string[]) => normalized.split(/\s+/).every(
    (term) => terms.some((text) => text.toLowerCase().includes(term)));
  const results = pages.filter(({locale}) => locale === i18n.currentLocale).flatMap((page) => {
    const translations = pages.filter(({id}) => id === page.id);
    const pageTerms = translations.flatMap(({title, description}) => [title, description]);
    const href = docsBase + page.id;
    const sections = page.sections.filter(({anchor}) => normalized && matches(
      ...translations.flatMap(({sections}) => sections
        .filter((section) => section.anchor === anchor).map(({title}) => title))));
    return [
      ...(matches(...pageTerms) ? [{href, title: page.title, description: page.description}] : []),
      ...sections.map(({anchor, title}) => ({href: href + '#' + anchor, title, description: page.title})),
    ];
  });

  const showTheme = matches('Toggle theme', '切换深浅外观');
  const showLanguage = alternate && matches('Switch language', '切换语言');
  const close = () => dialog.current?.close();

  return (
    <>
      <button type="button" className={styles.searchButton} aria-label={searchLabel}
        aria-haspopup="dialog" aria-keyshortcuts="Meta+K Control+K" onClick={open}>
        <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
          <circle cx="10.5" cy="10.5" r="6.5" /><path d="m16 16 4 4" />
        </svg>
        <span>{searchLabel}</span><kbd>⌘K</kbd>
      </button>
      <dialog className={styles.palette} ref={dialog} aria-label={searchLabel}>
        <div className={styles.searchRow}>
          <input ref={input} type="search" aria-label={searchLabel} placeholder={searchLabel + '…'}
            value={query} onChange={(event) => setQuery(event.target.value)} />
          <button type="button" onClick={close}>{chinese ? '关闭' : 'Close'}</button>
        </div>
        <ul className={styles.results} aria-label={chinese ? '搜索结果' : 'Search results'}>
          {results.map(({href, title, description}) => (
            <li key={href}><Link to={href} onClick={close}>
              <strong>{title}</strong><span>{description}</span>
            </Link></li>
          ))}
          {showTheme && <li><button type="button" onClick={() => {
            setColorMode(colorMode === 'dark' ? 'light' : 'dark');
            close();
          }}>{chinese ? '切换深浅外观' : 'Toggle theme'}</button></li>}
          {showLanguage && <li><a href={alternate.href}>
            {chinese ? '切换语言' : 'Switch language'} · {alternate.label}
          </a></li>}
        </ul>
        {!results.length && !showTheme && !showLanguage && (
          <p role="status">{chinese ? '没有匹配的页面或章节。' : 'No matching pages or sections.'}</p>
        )}
      </dialog>
    </>
  );
}
