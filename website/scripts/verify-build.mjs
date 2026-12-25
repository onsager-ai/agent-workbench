import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readdirSync, readFileSync, statSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {locales, markdownLinks, pageIds} from './docs-source.mjs';

const build = fileURLToPath(new URL('../build/', import.meta.url));
const isFile = (path) => statSync(path, {throwIfNoEntry: false})?.isFile();

function nonempty(path) {
  const content = readFileSync(join(build, path), 'utf8');
  assert.ok(content.trim(), path + ' is empty');
  return content;
}

function verifyLinks(path) {
  const links = markdownLinks(nonempty(path)).map(({url}) => url);
  for (const url of links) {
    assert.ok(!url.startsWith('./'), path + ' has a relative link to ' + url);
    if (!url.startsWith('/') || url.startsWith('//')) continue;

    const pathname = decodeURIComponent(new URL(url, 'https://docs.example').pathname);
    const target = resolve(build, '.' + pathname);
    assert.ok(target === resolve(build) || target.startsWith(build), path + ' links outside build to ' + url);
    const files = [target, join(target, 'index.html')];
    if (!pathname.endsWith('/')) files.push(target + '.html');
    assert.ok(files.some(isFile),
      path + ' has a missing local target ' + url);
  }
  return links;
}

for (const locale of locales) {
  const prefix = locale === 'zh' ? '/zh' : '';
  const links = verifyLinks(prefix + '/llms.txt');
  assert.deepEqual(links, pageIds.map((id) => prefix + '/docs/' + id + '.md'));
  links.forEach(nonempty);
  verifyLinks(prefix + '/llms-full.txt');

  for (const route of [prefix, prefix + '/docs', ...pageIds.map((id) => prefix + '/docs/' + id)]) {
    const formats = [route + '/index.html', route + '.html'];
    const html = formats.find((path) => isFile(join(build, path)));
    assert.ok(html, 'Missing HTML for ' + (route || '/'));
    nonempty(html);
  }

  const install = nonempty(prefix + '/docs/install.md');
  const upgrade = nonempty(prefix + '/docs/upgrade-rollback.md');
  assert.ok(install.includes('\nnpx --yes @onsager/awb@latest setup\n'),
    'Missing one-shot fresh install in ' + locale);
  for (const guide of [install, upgrade]) {
    const uninstall = guide.indexOf('\nawb uninstall\n');
    const removeSkills = guide.indexOf('\nnpx skills remove -g manage-lane orchestrate-harnesses prompt-for-decisions host-ops workbench-setup\n');
    const removeLauncher = guide.indexOf('\nnpm uninstall -g @onsager/awb\n');
    assert.ok(uninstall !== -1 && uninstall < removeSkills && removeSkills < removeLauncher,
      'Rollback must uninstall managed setup before removing skills and the npm launcher in ' + locale);
    assert.ok(!/^\s*npx skills remove .+--all\b/m.test(guide),
      'Found a blanket skill removal command in ' + locale);
  }
  const setup = '\nnpm install -g @onsager/awb\nawb setup\n';
  assert.ok(install.includes(setup) && install.indexOf(setup) !== install.lastIndexOf(setup),
    'Expected npm install and setup in both the agent prompt and install steps in ' + locale);
  const status = '\nawb status --verbose\nawb status --json\n';
  assert.ok(install.includes(status), 'Missing verification commands in ' + locale);
  for (const command of [
    '\nawb update' + status,
    '\nbootstrap=$(mktemp -d)\n',
    '\nnpm install -g --prefix "$bootstrap" --ignore-scripts "$TARGET_ARCHIVE"\n' +
      '"$bootstrap/bin/awb" upgrade --npm-prefix "$ACTIVE_PREFIX" ',
    '\n  --package "$TARGET_ARCHIVE" --sha256 "$TARGET_SHA256" --public "$PUBLIC_COMMIT"\n',
    '\n"$bootstrap/bin/awb" upgrade --recover\n',
    '\nawb upgrade --rollback\n',
    '\nawb install --recover\n',
  ]) {
    assert.ok(upgrade.includes(command), 'Missing upgrade or recovery command in ' + locale + ': ' + command.trim());
  }
  assert.ok(!/^\s*(?:npm install .*@onsager\/awb@latest|npx .*@onsager\/awb@latest setup)\s*$/m.test(upgrade),
    'Found an unpinned npm replacement command in ' + locale);
}

// Keep blocked identifiers out of public source by storing their SHA-256 hashes.
const blocked = new Set([
  '63475b0664946b7e837c0e08cccb1145a45230d5caf2f119288c6cec70702bf7',
  'def213051280580e752ae5f642c416f3fa9ea7e26a5b439a6435c8051f299de4',
  '6ec6ef8fa0a5024e7073a5e42a54cd32ed9e5f59f1269ade20582030c49e65fd',
  'f79716929d2ba49e070a78310a04091c1f1d40ebdfda82e3111869dd9ef917de',
  '204f5e76d58e8db485cbd18b3ceaf09b7e7cd9b46b2a72b5030dbc77444610a1',
  '677ba2531dcde64c2c9ebde20878b445ab67e36b8f63caf0c574632cebd3c864',
  'ddc2fe92e53d24aeca08138285a4324d5d8575a3244b8b322fe8326358acdfd4',
  '9ee82920fd0b11d72b28ac77b9d8688cbe0a573fa83902e5706a56ec0912379e',
  'e39a351698409d46aafc4a0fdfa1da367c15e0ce422e98ba23626b4027540144',
  '86272a980082e9f2d5bc77c34990f209528604f2b7db5906b96b7ed3ee89ba33',
  '34c216a1fd0b4d60e90868bcdf38528645c54f776113489beea6833c0d096ddd',
  '651de06ca266a7d7443a3336b14dab8476614036296b58b9cedfe3b0578649eb',
  '7bd6723b1175750cff2188470924f9e149121a741bc157c1aa2279e017c9ab33',
  'b7dba7037e01d5c3250b1e929b3a3f85def2d350c57e41455a485363528d8d4e',
  'ee6de2e51d1fd45e8e994ab9d1732c2cfcc93641752de80adc8ce74a319299b3',
  '4c666b0fb266ea7681dd9a3513b250250bfa6082330f7bb8424b0712ac66d6da',
  '1333497cf1c30c320f9053fc28fe2a2b050651b323ec735787adb26c20b4ad07',
  '8d5d663e1ec9d8927450b2c2c44ce7725f37cde5677c886cc70c670baa41ca92',
]);

function checkMarkers(content, path) {
  assert.ok(!/(?<![0-9a-f:])[0-9a-f]{8}:[0-9]+(?![0-9a-f:])|\b(?:goal|chk)_[0-9a-f]{8,}\b/i.test(content),
    'Internal reference in ' + path);
  const tokens = new Set(content.toLowerCase().match(/[a-z0-9]+(?:-[a-z0-9]+)*(?:\.md)?/g));
  for (const token of tokens) {
    for (const candidate of [token, token.replace(/\.md$/, '')]) {
      assert.ok(!blocked.has(createHash('sha256').update(candidate).digest('hex')),
        'Blocked identifier in ' + path);
    }
  }
}

function scan(directory) {
  for (const entry of readdirSync(directory, {withFileTypes: true})) {
    const path = join(directory, entry.name);
    checkMarkers(entry.name, 'artifact filename');
    if (entry.isDirectory()) scan(path);
    else checkMarkers(readFileSync(path, 'utf8'), path);
  }
}

scan(build);
console.log('Verified English and Chinese pages, Markdown, indexes and bundles.');
