import { spawnSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';

function readDatabaseUrl(file, role) {
  const metadata = lstatSync(file);
  if (!metadata.isFile() || (metadata.mode & 0o077) !== 0) {
    throw new Error('Database URL files must be regular files with owner-only access');
  }

  let url;
  try {
    url = new URL(readFileSync(file, 'utf8').trim());
  } catch {
    throw new Error('Invalid PostgreSQL URL in the deployment credential file');
  }
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    !url.hostname.endsWith('.rds.amazonaws.com') ||
    url.pathname !== '/hj-ai' ||
    (url.searchParams.get('schema') ?? 'public') !== 'public' ||
    url.username !== role ||
    !url.password ||
    !['require', 'verify-ca', 'verify-full'].includes(url.searchParams.get('sslmode'))
  ) {
    throw new Error('Expected an RDS TLS URL for the configured HJ AI account');
  }
  return url;
}

function compose(options, args, env, readConfig = false) {
  const result = spawnSync('docker', ['compose', ...options, ...args], {
    env,
    encoding: 'utf8',
    timeout: 10 * 60 * 1000,
  });
  if (result.status !== 0) {
    const prismaCode = (result.stderr ?? '').match(/\bP\d{4}\b/)?.[0];
    throw new Error('Docker Compose ' + args[0] + ' failed' + (prismaCode ? ' (' + prismaCode + ')' : ''));
  }
  if (readConfig) {
    try {
      return JSON.parse(result.stdout);
    } catch {
      throw new Error('Docker Compose returned invalid JSON');
    }
  }
}

function deploy() {
  const args = process.argv.slice(2);
  const checkOnly = args[0] === '--check';
  if (checkOnly) args.shift();
  const [service, runtimeFile, migrationFile, separator, ...options] = args;
  if (
    !['app', 'customer-inquiry'].includes(service) ||
    !runtimeFile || !migrationFile || separator !== '--' || options.length === 0 ||
    (service === 'app') !== (migrationFile !== '-')
  ) {
    throw new Error(
      'Usage: node deploy/deploy-production.mjs [--check] <app|customer-inquiry> <runtime-url-file> <migration-url-file|-> -- <compose options>',
    );
  }

  const runtime = readDatabaseUrl(runtimeFile, 'hj_ai_runtime');
  const migration = service === 'app' ? readDatabaseUrl(migrationFile, 'hj_ai_migrator') : null;
  if (
    migration &&
    (migration.hostname !== runtime.hostname ||
      (migration.port || '5432') !== (runtime.port || '5432') ||
      migration.password === runtime.password)
  ) {
    throw new Error('Migration must use separate credentials on the same RDS instance');
  }

  const env = { ...process.env, HJ_AI_RUNTIME_DATABASE_URL: runtime.href };
  delete env.DATABASE_URL;
  delete env.HJ_AI_MIGRATION_DATABASE_URL;
  const config = compose(options, ['config', '--format', 'json'], env, true);
  const target = config.services?.[service];
  const command = ['node', 'dist/src/main.js'];
  if (
    target?.environment?.DATABASE_URL !== runtime.href ||
    JSON.stringify(target?.command) !== JSON.stringify(command) ||
    'HJ_AI_MIGRATION_DATABASE_URL' in target.environment
  ) {
    throw new Error('Production Compose must start the service with runtime credentials only');
  }

  if (migration) {
    compose(
      options,
      ['run', '--rm', '--no-deps', '-T', '--pull', 'never', '-e', 'DATABASE_URL', service,
        'node', 'node_modules/prisma/build/index.js', 'migrate', checkOnly ? 'status' : 'deploy'],
      { ...env, DATABASE_URL: migration.href },
    );
    console.log(checkOnly ? 'HJ AI database migration status checked' : 'HJ AI database migration completed');
  }

  if (checkOnly) {
    console.log('HJ AI deployment configuration checked: ' + service);
    return;
  }
  compose(options, ['up', '-d', '--wait', '--wait-timeout', '90', '--no-deps',
    '--no-build', '--pull', 'never', service], env);
  console.log('HJ AI service is ready: ' + service);
}

try {
  deploy();
} catch (error) {
  console.error(error instanceof Error ? error.message : 'HJ AI deployment failed');
  process.exitCode = 1;
}
