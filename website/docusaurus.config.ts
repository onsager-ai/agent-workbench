import type {Config} from '@docusaurus/types';
import {pageIds} from './scripts/docs-source.mjs';

const SITE_URL = process.env.AWB_DOCS_URL ?? 'https://awb.onsager.ai';

const config: Config = {
  title: 'Agent Workbench',
  tagline: 'Shared global instructions, portable skills, and policy hooks for Claude Code and Codex.',
  url: SITE_URL,
  baseUrl: '/',
  trailingSlash: false,
  onBrokenLinks: 'throw',
  favicon: 'favicon.ico',
  headTags: [
    {tagName: 'link', attributes: {rel: 'icon', type: 'image/svg+xml', href: '/favicon.svg'}},
    {tagName: 'link', attributes: {rel: 'apple-touch-icon', href: '/agent-workbench-apple-touch-icon.png'}},
  ],
  i18n: {
    defaultLocale: 'en',
    locales: ['en', 'zh'],
    localeConfigs: {
      en: {label: 'EN', htmlLang: 'en'},
      zh: {label: '中文', htmlLang: 'zh-CN'},
    },
  },
  presets: [
    ['classic', {
      docs: {
        routeBasePath: '/docs',
        sidebarPath: './sidebars.ts',
        editUrl: 'https://github.com/onsager-ai/agent-workbench/tree/main/website/',
        editLocalizedFiles: true,
      },
      blog: false,
      theme: {customCss: ['./src/styles/tokens.css', './src/css/custom.css']},
    }],
  ],
  plugins: [
    ['docusaurus-plugin-llms', {
      generateLLMsTxt: true,
      generateLLMsFullTxt: true,
      generateMarkdownFiles: true,
      docsDir: 'docs',
      includeOrder: pageIds,
      title: 'Agent Workbench',
      description: 'Shared global instructions, portable skills, and policy hooks for Claude Code and Codex.',
    }],
    './scripts/docs-search.mjs',
  ],
  themeConfig: {
    colorMode: {respectPrefersColorScheme: true},
    navbar: {
      title: 'Agent Workbench',
      items: [{type: 'docSidebar', sidebarId: 'docs', label: 'Docs'}],
    },
  },
};

export default config;
