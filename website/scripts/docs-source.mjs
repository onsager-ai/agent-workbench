import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {parse, postprocess, preprocess} from 'micromark';
import {decodeString} from 'micromark-util-decode-string';

export const docSections = [
  {label: 'Getting started', items: ['overview', 'install', 'first-delegated-task', 'cli-reference']},
  {label: 'Guides', items: ['worker-provider-setup', 'upgrade-rollback', 'troubleshooting']},
  {label: 'Configuration', items: ['workers-config', 'repository-config', 'decide-config']},
  {label: 'Reference', items: ['policy-hooks']},
];
export const pageIds = docSections.flatMap(({items}) => items);
export const locales = ['en', 'zh'];

export function markdownLinks(markdown) {
  const events = postprocess(parse().document().write(preprocess()(markdown, undefined, true)));
  return events.filter(([action, {type}]) => action === 'enter' &&
    ['resourceDestinationString', 'definitionDestinationString', 'autolinkProtocol', 'autolinkEmail'].includes(type))
    .map(([, token]) => {
      const {start: {offset: start}, end: {offset: end}} = token;
      const source = markdown.slice(start, end);
      return {start, source, url: decodeString(source)};
    });
}

export function readDocs(siteDir, locale) {
  const directory = locale === 'zh'
    ? 'i18n/zh/docusaurus-plugin-content-docs/current'
    : 'docs';

  return pageIds.map((id) => {
    const source = readFileSync(join(siteDir, directory, id + '.md'), 'utf8');
    const [, metadata, body] = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(source);
    const title = /^title: (.+)$/m.exec(metadata)[1];
    const description = /^description: (.+)$/m.exec(metadata)[1];
    const sections = Array.from(body.matchAll(/^## (.+) \{#([\w-]+)\}$/gm),
      ([, title, anchor]) => ({title, anchor}));

    // Only transform the components used by these pages. Keep fenced code verbatim.
    const markdown = body.split(/(^```[^\n]*\n[\s\S]*?^```[^\n]*$)/gm)
      .map((part, index) => index % 2 ? part : part
        .replace(/^import .*;\n/gm, '')
        .replace(/^<EndpointBar[^\n]*>\n?/gm, '')
        .replace(/^<AgentPrompt title="([^"]+)"[^\n]*>$/gm, '### $1')
        .replace(/^<Step number=\{(\d+)\} title="([^"]+)">$/gm, '### $1. $2')
        .replace(/^<TabItem value="[^"]+" label="([^"]+)">$/gm, '### $1')
        .replace(/^<\/?(?:Tabs|Steps|Step|TabItem|AgentPrompt)>\n?/gm, '')
        .replace(/ \{#[\w-]+\}$/gm, '')
        .replace(/^:::(?:note|caution|tip)?(?:\[(.+)\])?\n?/gm,
          (_match, heading) => heading ? '### ' + heading + '\n' : ''))
      .join('').trim();
    return {id, title, description, sections, markdown: '# ' + title + '\n\n' + markdown + '\n'};
  });
}
