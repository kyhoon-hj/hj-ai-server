import { Readable } from 'node:stream';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigService } from '@nestjs/config';
import { BadRequestException } from '@nestjs/common';
import { Upload } from '@aws-sdk/lib-storage';
import { StorageService } from './storage.service';
import { resolveKnowledgeLocation } from './knowledge-location';

describe('StorageService streaming', () => {
  const tempDirectories: string[] = [];

  afterEach(async () => {
    jest.restoreAllMocks();
    await Promise.all(
      tempDirectories
        .splice(0)
        .map((directory) => rm(directory, { recursive: true, force: true })),
    );
  });

  const createService = (
    send: jest.Mock,
    settings: Record<string, string> = {},
  ) => {
    const configService = {
      get: jest.fn((key: string) => {
        if (key in settings) return settings[key];
        if (key === 'AWS_S3_BUCKET') return 'test-bucket';
        if (key === 'AWS_S3_REGION') return 'ap-northeast-2';
        return undefined;
      }),
    } as unknown as ConfigService;
    const service = new StorageService(configService);
    Object.defineProperty(service, 's3Client', { value: { send } });
    Object.defineProperty(service, 'dedicatedClient', { value: { send } });
    return service;
  };

  const routing = {
    HJ_AI_S3_BUCKET: 'hj-ai-service',
    AWS_S3_CDN_URL: 'https://shared.example',
    API_BASE_URL: 'https://api.example',
    API_GLOBAL_PREFIX: 'ai',
  };

  it.each([
    ['hj-ai-demo-store-a', 'hj-ai-service'],
    ['hj-ai-service-demo-store-a', 'hj-ai-service'],
    ['hj-ai-demo-store-ab', 'test-bucket'],
    ['hj-ai-demo-store-b', 'test-bucket'],
    ['uploads', 'test-bucket'],
    ['hj-ai-server', 'test-bucket'],
    ['hj-ai-server-releases', 'test-bucket'],
  ])('routes storage operations for %s to %s', async (appcode, bucket) => {
    const key = appcode + '/knowledge/a b#.md';
    const send = jest.fn().mockResolvedValue({
      Contents: [{ Key: key }],
      Body: Readable.from(['data']),
    });
    const service = createService(send, routing);
    const url =
      bucket === 'hj-ai-service'
        ? 'https://api.example/ai/storage/download?key=' +
          encodeURIComponent(key)
        : 'https://shared.example/' + appcode + '/knowledge/a%20b%23.md';
    expect((await service.listFiles(appcode, {})).files[0].url).toBe(url);
    expect(await service.getFileInfo(key, appcode)).toMatchObject({
      bucket,
      key,
      url,
    });
    expect(
      (await service.downloadFileBuffer(key, appcode, 10)).body.toString(),
    ).toBe('data');
    await service.deleteFile(key, appcode);
    expect(
      send.mock.calls.map(([command]: [{ input: unknown }]) => command.input),
    ).toEqual([
      expect.objectContaining({ Bucket: bucket, Prefix: appcode + '/' }),
      ...Array.from({ length: 3 }, () => ({ Bucket: bucket, Key: key })),
    ]);
    await expect(
      service.downloadFile('other/knowledge/doc', appcode),
    ).rejects.toMatchObject({ status: 403 });
    expect(send).toHaveBeenCalledTimes(4);
  });

  it('resolves a copied database file by its stored key without rewriting unrelated records', () => {
    const config = new ConfigService({ ...routing, AWS_S3_BUCKET: 'shared' });
    const appcode = 'hj-ai-demo-store-a';
    const key = appcode + '/knowledge/file.md';
    const file = {
      appcode,
      bucket: 'shared',
      key,
      url: 'https://shared.example/' + key,
    };
    expect(resolveKnowledgeLocation(config, file)).toEqual({
      ...file,
      bucket: 'hj-ai-service',
      url:
        routing.API_BASE_URL +
        '/ai/storage/download?key=' +
        encodeURIComponent(key),
    });
    expect(file.bucket).toBe('shared');
    const prefixedConfig = new ConfigService({
      ...routing,
      API_BASE_URL: routing.API_BASE_URL + '/ai/',
      AWS_S3_BUCKET: 'shared',
    });
    expect(resolveKnowledgeLocation(prefixedConfig, file)).toEqual(
      resolveKnowledgeLocation(config, file),
    );
    for (const record of [
      { ...file, bucket: 'direct-text' },
      { ...file, bucket: 'third-party' },
      { ...file, key: 'uploads/file' },
      { ...file, appcode: 'another-app' },
    ]) {
      expect(resolveKnowledgeLocation(config, record)).toBe(record);
    }
  });

  it('sends uploads to the regional endpoint for each bucket with the same key layout', async () => {
    const received: { path: string; authorization: string; bytes: string }[] =
      [];
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        received.push({
          path: request.url!,
          authorization: request.headers.authorization!,
          bytes: Buffer.concat(chunks).toString(),
        });
        response.writeHead(200, { ETag: '"test-etag"' }).end();
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    try {
      const config = new ConfigService({
        ...routing,
        NODE_ENV: 'development',
        AWS_S3_BUCKET: 'shared',
        AWS_S3_REGION: 'us-east-2',
        LOCAL_S3_ENDPOINT:
          'http://127.0.0.1:' + (server.address() as AddressInfo).port,
        LOCAL_S3_ACCESS_KEY: 'local',
        LOCAL_S3_SECRET_KEY: 'local',
      });
      const service = new StorageService(config);
      const dir = await mkdtemp(join(tmpdir(), 'hj-ai-storage-test-'));
      tempDirectories.push(dir);
      for (const [appcode, bucket, region] of [
        ['hj-ai-demo-store-a', 'hj-ai-service', 'ap-northeast-2'],
        ['hj-ai-service-demo-store-a', 'hj-ai-service', 'ap-northeast-2'],
        ['hj-ai-demo-store-b', 'shared', 'us-east-2'],
      ]) {
        const path = join(dir, 'input');
        await writeFile(path, 'probe');
        const result = await service.uploadFile(
          {
            path,
            originalname: 'probe.md',
            size: 5,
            mimetype: 'text/plain',
          } as Express.Multer.File,
          appcode,
        );
        expect(result.bucket).toBe(bucket);
        expect(result.key.startsWith(appcode + '/knowledge/')).toBe(true);
        const upload = received.at(-1);
        expect(upload?.path).toContain('/' + bucket + '/' + result.key);
        expect(upload?.authorization).toContain('/' + region + '/s3/');
        expect(upload?.bytes).toBe('probe');
      }
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('returns the S3 response body as a readable stream', async () => {
    const body = Readable.from([Buffer.from('streamed-body')]);
    const service = createService(
      jest.fn().mockResolvedValue({
        Body: body,
        ContentLength: 13,
        ContentType: 'text/plain',
      }),
    );

    const result = await service.downloadFile(
      'store-a/knowledge/file.txt',
      'store-a',
    );

    expect(result.body).toBe(body);
    const chunks: Buffer[] = [];
    for await (const chunk of result.body) {
      chunks.push(Buffer.from(chunk as Uint8Array));
    }
    expect(Buffer.concat(chunks).toString()).toBe('streamed-body');
  });

  it('buffers parser input only within the explicit byte limit', async () => {
    const service = createService(
      jest.fn().mockResolvedValue({
        Body: Readable.from([Buffer.from('bounded')]),
        ContentLength: 7,
      }),
    );

    const result = await service.downloadFileBuffer(
      'store-a/knowledge/file.txt',
      'store-a',
      7,
    );

    expect(result.body.toString()).toBe('bounded');
  });

  it('destroys the S3 stream when parser input exceeds the limit', async () => {
    const body = Readable.from([Buffer.from('too-large')]);
    const destroy = jest.spyOn(body, 'destroy');
    const service = createService(
      jest.fn().mockResolvedValue({ Body: body, ContentLength: 9 }),
    );

    await expect(
      service.downloadFileBuffer('store-a/knowledge/file.txt', 'store-a', 4),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(destroy).toHaveBeenCalled();
  });

  it('destroys an in-progress parser stream when the caller aborts', async () => {
    const body = new Readable({ read() {} });
    const destroy = jest.spyOn(body, 'destroy');
    const service = createService(
      jest.fn().mockResolvedValue({ Body: body, ContentLength: 7 }),
    );
    const parent = new AbortController();
    const download = service.downloadFileBuffer(
      'store-a/knowledge/file.txt',
      'store-a',
      7,
      parent.signal,
    );
    const rejection = expect(download).rejects.toMatchObject({
      name: 'AbortError',
    });

    await new Promise((resolve) => setImmediate(resolve));
    parent.abort();

    await rejection;
    expect(destroy).toHaveBeenCalled();
  });

  it('removes the staged file when multipart upload fails', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'hj-ai-storage-test-'));
    tempDirectories.push(directory);
    const path = join(directory, 'fixture.upload');
    await writeFile(path, 'fixture');
    jest
      .spyOn(Upload.prototype, 'done')
      .mockRejectedValue(new Error('S3 failed'));
    const service = createService(jest.fn());
    const file = {
      path,
      originalname: 'fixture.md',
      mimetype: 'text/markdown',
      size: 7,
    } as Express.Multer.File;

    await expect(service.uploadFile(file, 'store-a')).rejects.toThrow(
      'S3 failed',
    );
    await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
