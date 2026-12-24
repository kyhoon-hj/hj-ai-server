import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

const [operation, key, value, ...extra] = process.argv.slice(2);
if (
  !/^(hj-ai-server-releases|hj-ai-server\/releases)\/.+/.test(key ?? '') ||
  key.split('/').some((part) => !part || part === '.' || part === '..') ||
  extra.length ||
  !['publish', 'presign'].includes(operation) ||
  (operation === 'publish' && !value) ||
  (operation === 'presign' && value !== undefined && !/^[1-9]\d*$/.test(value))
) {
  console.error(
    'Usage: node deploy/release-s3.mjs publish KEY LOCAL_FILE | presign KEY [SECONDS]',
  );
  process.exit(2);
}
const bucket = process.env.HJ_AI_RELEASE_BUCKET || 'hj-ai-service';
const uri = `s3://${bucket}/${key}`;
const args =
  operation === 'publish'
    ? ['s3', 'cp', resolve(value), uri, '--sse', 'AES256', '--only-show-errors']
    : ['s3', 'presign', uri, '--expires-in', value ?? '1800'];
const result = spawnSync(
  'aws',
  [...args, '--region', 'ap-northeast-2', '--no-cli-pager'],
  { stdio: 'inherit' },
);
if (result.error) console.error(result.error.message);
process.exitCode = result.status ?? 1;
