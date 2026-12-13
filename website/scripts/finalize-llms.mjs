import {mkdir, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {locales, markdownLinks, readDocs} from './docs-source.mjs';

const siteDir = fileURLToPath(new URL('../', import.meta.url));
const build = join(siteDir, 'build');

function canonicalDocLinks(markdown, prefix) {
  // Edit only the destination in the original text, working from the end so
  // that the Markdown parser's offsets stay valid.
  let rewritten = markdown;
  for (const {start, source} of markdownLinks(markdown).reverse()) {
    const target = /^\.\/([\w-]+)(?:\.md)?(?=[?#]|$)/.exec(source);
    if (!target) continue;
    rewritten = rewritten.slice(0, start) + prefix + '/docs/' + target[1] + '.md'
      + rewritten.slice(start + target[0].length);
  }
  return rewritten;
}

for (const locale of locales) {
  const prefix = locale === 'zh' ? '/zh' : '';
  const directory = join(build, prefix);
  const docs = readDocs(siteDir, locale).map((doc) => ({
    ...doc, markdown: canonicalDocLinks(doc.markdown, prefix),
  }));
  const intro = locale === 'zh'
    ? '面向 Claude Code 和 Codex 的共享全局指令、可移植技能和策略钩子。'
    : 'Shared global instructions, portable skills, and policy hooks for Claude Code and Codex.';

  // Canonicalize the plugin's output using the sidebar sources. This gives both
  // locales the same URLs and preserves the text inside prompts, steps and tabs.
  await mkdir(join(directory, 'docs'), {recursive: true});
  for (const {id, markdown} of docs) {
    await writeFile(join(directory, 'docs', id + '.md'), markdown);
  }
  const links = docs.map(({id, title, description}) =>
    '- [' + title + '](' + prefix + '/docs/' + id + '.md): ' + description);
  await writeFile(join(directory, 'llms.txt'),
    ['# Agent Workbench', '', '> ' + intro, '', '## Docs', '', ...links, ''].join('\n'));
  await writeFile(join(directory, 'llms-full.txt'),
    '# Agent Workbench\n\n> ' + intro + '\n\n' + docs.map(({markdown}) => markdown).join('\n---\n\n'));
}
