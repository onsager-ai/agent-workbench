import React from 'react';
import useDocusaurusContext from '@docusaurus/useDocusaurusContext';
import {useLocation} from '@docusaurus/router';
import {useAlternatePageUtils} from '@docusaurus/theme-common/internal';
import styles from './Navbar.module.css';

export function useLanguages() {
  const {i18n: {currentLocale, locales, localeConfigs}} = useDocusaurusContext();
  const {search, hash} = useLocation();
  const alternate = useAlternatePageUtils();

  return locales.map((locale) => ({
    ...localeConfigs[locale],
    locale,
    current: locale === currentLocale,
    href: alternate.createUrl({locale, fullyQualified: false}) + search + hash,
  }));
}

export default function LanguageSwitch() {
  const languages = useLanguages();
  return (
    <div className={styles.languages} role="group"
      aria-label={languages.some(({locale, current}) => locale === 'zh' && current) ? '文档语言' : 'Documentation language'}>
      {languages.map(({locale, current, href, label, htmlLang}) => (
        <a key={locale} href={href} lang={htmlLang} hrefLang={htmlLang}
          aria-current={current ? 'page' : undefined}>{label}</a>
      ))}
    </div>
  );
}
