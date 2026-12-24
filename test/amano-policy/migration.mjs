import assert from 'node:assert/strict';
import {
  cp,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
  mkdir,
} from 'node:fs/promises';
import { resolve, dirname, basename, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';

const s2 = '20261130100000_amano_policy_ledger';
export async function preparePolicyMigration(cwd, target, run) {
  assert.match(target.pathname, /^\/queue_e2e_[a-f0-9]{32}$/);
  const root = await realpath(cwd),
    dir = await mkdtemp(join(root, '.amano-migration-'));
  try {
    const migrations = join(root, 'prisma', 'migrations');
    await mkdir(join(dir, 'migrations'));
    for (const name of await readdir(migrations)) {
      if (name < s2 || name === 'migration_lock.toml')
        await cp(join(migrations, name), join(dir, 'migrations', name), {
          recursive: true,
        });
    }
    const config = join(dir, 'prisma.config.ts');
    await writeFile(
      config,
      `export default {schema:${JSON.stringify(join(root, 'prisma/schema.prisma'))},migrations:{path:'./migrations'},datasource:{url:process.env.DATABASE_URL}};`,
    );
    run('../node_modules/prisma/build/index.js', [
      'migrate',
      'deploy',
      '--config',
      config,
    ]);
    const client = new Client({ connectionString: target.href });
    await client.connect();
    try {
      const oldId = randomUUID();
      await client.query(
        `INSERT INTO knowledge_file(id,appcode,bucket,key,original_name,mimetype,size,updated_at)
        VALUES ($1,'s2-legacy','existing','legacy-source','legacy.txt','text/plain',1,now())`,
        [oldId],
      );
      // Cause the second CREATE TABLE to fail. The first table must roll back as well.
      await client.query(
        'CREATE TABLE amano_policy_revision (s2_test_collision int)',
      );
      await assert.rejects(
        client.query(
          await readFile(join(migrations, s2, 'migration.sql'), 'utf8'),
        ),
        { code: '42P07' },
      );
      await client.query('ROLLBACK');
      assert.equal(
        (
          await client.query(
            "SELECT to_regclass('amano_policy_document') AS doc",
          )
        ).rows[0].doc,
        null,
      );
      await client.query('DROP TABLE amano_policy_revision');
      run('../node_modules/prisma/build/index.js', ['migrate', 'deploy']);
      assert.equal(
        (
          await client.query('SELECT key FROM knowledge_file WHERE id=$1', [
            oldId,
          ])
        ).rows[0].key,
        'legacy-source',
      );
      assert.equal(
        (await client.query('SELECT count(*) FROM amano_policy_document'))
          .rows[0].count,
        '0',
      );
      console.log(
        'S2 migration: prior schema, injected DDL failure/rollback, retry, legacy file preserved, no automatic backfill: PASS',
      );
    } finally {
      await client.end();
    }
  } finally {
    const absolute = await realpath(dir);
    assert.ok(
      dirname(absolute) === root &&
        basename(absolute).startsWith('.amano-migration-') &&
        absolute === resolve(dir),
    );
    await rm(absolute, { recursive: true });
  }
}
