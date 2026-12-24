import type { ConfigService } from '@nestjs/config';

// These two appcode roots were copied. Release artifacts have separate writers.
const migratedAppcodes = new Set([
  'hj-ai-demo-store-a',
  'hj-ai-service-demo-store-a',
]);

export function dedicatedBucket(config: ConfigService, appcode: string) {
  return migratedAppcodes.has(appcode)
    ? config.get<string>('HJ_AI_S3_BUCKET')?.trim() || undefined
    : undefined;
}

export function downloadUrl(config: ConfigService, key: string) {
  const base = (
    config.get<string>('API_BASE_URL') || 'https://ai.hjshub.com'
  ).replace(/\/+$/, '');
  const prefix = config.get<string>('API_GLOBAL_PREFIX')?.trim();
  const api =
    prefix && !new URL(base).pathname.endsWith('/' + prefix)
      ? base + '/' + prefix
      : base;
  return `${api}/storage/download?key=${encodeURIComponent(key)}`;
}

export function resolveKnowledgeLocation<
  T extends { appcode: string; bucket: string; key: string },
>(config: ConfigService, file: T) {
  const bucket = dedicatedBucket(config, file.appcode);
  if (
    !bucket ||
    !file.key.startsWith(file.appcode + '/') ||
    (file.bucket !== config.get<string>('AWS_S3_BUCKET') &&
      file.bucket !== bucket)
  )
    return file;
  return { ...file, bucket, url: downloadUrl(config, file.key) };
}
