import {locales, readDocs} from './docs-source.mjs';

export default function docsSearch({siteDir}) {
  return {
    name: 'awb-docs-search',
    getPathsToWatch() {
      return ['docs/*.md', 'i18n/zh/docusaurus-plugin-content-docs/current/*.md'];
    },
    loadContent() {
      return locales.flatMap((locale) => readDocs(siteDir, locale)
        .map(({id, title, description, sections}) => ({id, title, description, sections, locale})));
    },
    contentLoaded({content, actions}) {
      actions.setGlobalData(content);
    },
  };
}
