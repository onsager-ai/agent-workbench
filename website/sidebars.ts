import type {SidebarsConfig} from '@docusaurus/plugin-content-docs';
import {pageIds} from './scripts/docs-source.mjs';

const sidebars: SidebarsConfig = {
  docs: [{type: 'category', label: 'Getting started', collapsible: false, items: pageIds}],
};

export default sidebars;
