import { readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const schema = readFileSync(new URL('../prisma/schema.prisma', import.meta.url), 'utf8');
const generated = new URL('../node_modules/.prisma/client/schema.prisma', import.meta.url);
const generatedEntry = new URL('../node_modules/.prisma/client/index.js', import.meta.url);
// Prisma formats the emitted schema. Compare tokens while preserving string values.
const normalize = value => JSON.stringify(
  (value.match(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|[A-Za-z_][A-Za-z0-9_]*|\d+(?:\.\d+)?|[^\s]/g) || [])
    .filter(token => !token.startsWith('//')),
);
let compatible = false;
if (existsSync(generated) && existsSync(generatedEntry)) {
  const client = require('../node_modules/.prisma/client/index.js');
  compatible = client.Prisma?.prismaVersion?.client === require('@prisma/client/package.json').version
    && client.Prisma?.prismaVersion?.client === require('prisma/package.json').version
    && normalize(schema) === normalize(readFileSync(generated, 'utf8'));
}
if (compatible) {
  console.log('Prisma client matches the schema and installed versions.');
} else {
  execFileSync(process.execPath, [require.resolve('prisma/build/index.js'), 'generate'], { stdio: 'inherit' });
}

