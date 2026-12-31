// Stage AgentWarp's MCP server (packages/live and what it imports) into dist-agentwarp/, with
// production dependencies only. electron-builder ships that folder as Resources/agentwarp.
//
//   node scripts/stage-agentwarp.mjs

import * as childProcess from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

const src = path.resolve(import.meta.dirname, '../../..');
const out = path.resolve(import.meta.dirname, '../dist-agentwarp');
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';

const SKIP = new Set(['node_modules', 'test', 'examples', '.DS_Store']);

fs.rmSync(out, {recursive: true, force: true});
for (const folder of ['packages/core', 'packages/live', 'formats/ts']) {
  fs.cpSync(path.join(src, folder), path.join(out, folder), {
    recursive: true,
    filter: (file) => !SKIP.has(path.basename(file))
  });
}
// package.json marks the tree as ES modules (the app's own package.json says commonjs).
for (const file of ['package.json', 'LICENSE', 'THIRD_PARTY_NOTICES']) {
  fs.copyFileSync(path.join(src, file), path.join(out, file));
}

for (const folder of ['packages/core', 'formats/ts']) {
  const result = childProcess.spawnSync(npm, ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], {
    cwd: path.join(out, folder),
    stdio: 'inherit',
    shell: process.platform === 'win32'
  });
  if (result.status !== 0) throw new Error(`npm ci failed in ${folder}`);
}

// Only TypeScript's parser is used: leave out tsc, the language server and the translations.
const typescript = path.join(out, 'formats/ts/node_modules/typescript');
for (const entry of fs.readdirSync(typescript)) {
  if (!['lib', 'package.json', 'LICENSE.txt', 'ThirdPartyNoticeText.txt'].includes(entry)) {
    fs.rmSync(path.join(typescript, entry), {recursive: true});
  }
}
for (const entry of fs.readdirSync(path.join(typescript, 'lib'))) {
  if (entry !== 'typescript.js') fs.rmSync(path.join(typescript, 'lib', entry), {recursive: true});
}
fs.rmSync(path.join(out, 'formats/ts/node_modules/.bin'), {recursive: true, force: true});

console.log(`staged AgentWarp's MCP server into ${out}`);
