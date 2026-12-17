import { build } from 'esbuild';
import { chmod, readFile } from 'node:fs/promises';

const license = await readFile('LICENSE', 'utf8');
const notice = '/* CIFER Vault plugin and companion source\n' + license +
  '\nThe bundled CIFER Vault SDK is proprietary and excluded from the MIT license.\n*/\n';

const shared = {
  bundle: true, platform: 'node', format: 'cjs', target: 'node22',
  external: ['obsidian', 'electron'], charset: 'utf8', legalComments: 'inline',
};

await build({
  ...shared,
  entryPoints: ['src/main.ts'],
  outfile: 'main.js',
  banner: { js: notice + 'const { Buffer } = require("node:buffer");' },
  footer: { js: 'module.exports = module.exports.default;' },
});

await build({
  ...shared,
  entryPoints: ['src/headless.ts'],
  outfile: 'dist/cifer-obsidian.cjs',
  banner: { js: '#!/usr/bin/env node\n' + notice },
});
await chmod('dist/cifer-obsidian.cjs', 0o755);
