import { execFileSync } from 'node:child_process';
import { readFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../', import.meta.url));
const work = mkdtempSync(join(tmpdir(), 'motosync-gate-'));
let initialized = false;
function cli(args, capture = false) {
  return execFileSync('supabase', args, {
    cwd: work, encoding: 'utf8', stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit',
  });
}
try {
  execFileSync('docker', ['info', '--format', '{{.ServerVersion}}'], { stdio: 'inherit' });
  execFileSync(process.execPath, ['node_modules/@nestjs/cli/bin/nest.js', 'build'], { cwd: repo, stdio: 'inherit' });
  cli(['init']);
  initialized = true;
  const migrations = join(repo, 'supabase', 'migrations');
  const project = readFileSync(join(work, 'supabase/config.toml'), 'utf8').match(/^project_id = "([^"]+)"/m)?.[1];
  if (!project) throw new Error('Missing disposable project ID');
  cli(['start']);
  // Existing migrations maintain their own Supabase history rows. Execute the SQL
  // verbatim with psql and record a version only if the migration did not.
  function sql(input) {
    execFileSync('docker', ['exec', '-i', 'supabase_db_' + project, 'psql',
      '-X', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', 'postgres'],
      { input, stdio: ['pipe', 'inherit', 'inherit'] });
  }
  sql('create schema if not exists supabase_migrations; create table if not exists supabase_migrations.schema_migrations (version text primary key, statements text[], name text);');
  for (const file of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
    const match = /^(\d+)_([a-z0-9_]+)\.sql$/.exec(file);
    if (!match) throw new Error('Unexpected migration filename ' + file);
    console.log('Applying', file);
    sql(readFileSync(join(migrations, file)));
    sql("insert into supabase_migrations.schema_migrations(version,name) values ('" + match[1] + "','" + match[2] + "') on conflict do nothing;");
  }
  sql("notify pgrst, 'reload schema';");
  const local = JSON.parse(cli(['status', '-o', 'json'], true));
  for (const key of ['DB_URL', 'API_URL', 'ANON_KEY', 'SERVICE_ROLE_KEY']) {
    if (!local[key]) throw new Error('Missing local stack setting ' + key);
  }
  for (const key of ['DB_URL', 'API_URL']) {
    if (!['localhost', '127.0.0.1'].includes(new URL(local[key]).hostname))
      throw new Error('Gate requires a disposable loopback stack');
  }
  execFileSync(process.execPath, ['node_modules/jest/bin/jest.js', '--runInBand',
    '--runTestsByPath', 'src/auth/batch2-integration.spec.ts'], {
    cwd: repo, stdio: 'inherit', env: { ...process.env,
      BATCH1B_GATE: 'local', BATCH1B_VERSIONS: readdirSync(migrations).filter(x => x.endsWith('.sql')).sort().map(x => x.split('_')[0]).join(','),
      DATABASE_URL: local.DB_URL, SUPABASE_URL: local.API_URL, SUPABASE_ANON_KEY: local.ANON_KEY,
      SUPABASE_SECRET_KEY: local.SERVICE_ROLE_KEY, SUPABASE_SERVICE_ROLE_KEY: local.SERVICE_ROLE_KEY,
      RIDER_JWT_SECRET: randomBytes(48).toString('hex'),
    },
  });
} catch (error) {
  console.error(error.code === 'ENOENT' ? 'Missing required executable: ' + error.path : error.message);
  process.exitCode = 1;
} finally {
  if (initialized) cli(['stop', '--no-backup']);
  rmSync(work, { recursive: true, force: true });
}
