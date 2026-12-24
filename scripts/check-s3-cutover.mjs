import { S3Client, paginateListObjectsV2 } from '@aws-sdk/client-s3';
import { createHash } from 'node:crypto';

const client = new S3Client({ region: 'ap-northeast-2' });
const source = 'hj-erp-saas-s3';
const target = 'hj-ai-service';
// SHA-256 of the sorted [key, size, ETag] rows read from the source on 2026-12-04.
const verifiedSource = {
  'hj-ai-demo-store-a/':
    '7f3666a6da7ba46b8d7199b289e2dfe85d4436e5cd2e24707dc9d7be02425749',
  'hj-ai-server-releases/':
    '5e72f6e0f9f6ee5bd04c8d00b2b3056e78832750259cdf1e43dde5e781c1552e',
  'hj-ai-server/':
    'c04446e2a6b2d0187ffcbfab413526ec456cf04dbf0ddde717ba20e29b9af965',
  'hj-ai-service-demo-store-a/':
    'f29c42dfaa44578bfc3ac889558b4b67165c3c855f0281f4f9a6b5ecd136f6a3',
};

async function inventory(Bucket, Prefix) {
  const objects = new Map();
  for await (const page of paginateListObjectsV2(
    { client },
    { Bucket, Prefix },
  )) {
    for (const object of page.Contents ?? []) {
      objects.set(object.Key, { size: object.Size, etag: object.ETag });
    }
  }
  return objects;
}

try {
  for (const [prefix, verifiedHash] of Object.entries(verifiedSource)) {
    const [original, copy] = await Promise.all([
      inventory(source, prefix),
      inventory(target, prefix),
    ]);
    let differences = 0;
    for (const key of new Set([...original.keys(), ...copy.keys()])) {
      const from = original.get(key);
      const to = copy.get(key);
      if (from && to && from.size === to.size && from.etag === to.etag)
        continue;
      differences++;
      console.log(
        JSON.stringify({ key, source: from ?? null, destination: to ?? null }),
      );
    }
    const entries = [...original.keys()]
      .sort()
      .map((key) => [key, original.get(key).size, original.get(key).etag]);
    const sourceHash = createHash('sha256')
      .update(JSON.stringify(entries))
      .digest('hex');
    const sourceChanged = sourceHash !== verifiedHash;
    console.log(
      `${prefix} source=${original.size} destination=${copy.size} differences=${differences} sourceChanged=${sourceChanged} sourceSHA256=${sourceHash}`,
    );
    if (differences || sourceChanged) process.exitCode = 1;
  }
} catch (error) {
  console.error('Inventory incomplete:', error.name, error.message);
  process.exitCode = 2;
} finally {
  client.destroy();
}
