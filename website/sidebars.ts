import type {SidebarsConfig} from '@docusaurus/plugin-content-docs';
import {docSections} from './scripts/docs-source.mjs';

const sidebars: SidebarsConfig = {
  docs: docSections.map(({label, items}: {label: string; items: string[]}) =>
    ({type: 'category', label, collapsible: false, items})),
};

export default sidebars;
