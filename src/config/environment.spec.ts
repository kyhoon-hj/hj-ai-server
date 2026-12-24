import { validateEnvironment } from './environment';

const validEnvironment = {
  DATABASE_URL: 'postgresql://user:password@localhost:5432/hj-ai',
  APPKEY_JWT_SECRET: 'a'.repeat(32),
  ADMIN_API_KEY: 'b'.repeat(32),
  KNOWLEDGE_OPERATOR_API_KEY: 'c'.repeat(32),
  AWS_REGION: 'us-west-2',
  BEDROCK_MODEL_ID: 'model-id',
  BEDROCK_EMBEDDING_MODEL_ID: 'embedding-model-id',
  AWS_S3_BUCKET: 'bucket-name',
  AWS_S3_REGION: 'ap-northeast-2',
  API_BASE_URL: 'https://ai.example.com',
};

describe('validateEnvironment', () => {
  it('keeps Jev off by default and validates explicit server-side opt-in', () => {
    expect(validateEnvironment(validEnvironment)).toMatchObject({
      JEV_AI_RAG_MODE: 'off',
      JEV_AI_BASE_URL: 'https://jev-ai.pro/api',
      JEV_AI_MODEL: 'jev-latest',
      JEV_AI_TIMEOUT_MS: '3000',
    });
    expect(() =>
      validateEnvironment({ ...validEnvironment, JEV_AI_RAG_MODE: 'shadow' }),
    ).toThrow(/JEV_AI_API_KEY.*JEV_AI_RAG_APPCODES/);
    expect(() =>
      validateEnvironment({
        ...validEnvironment,
        JEV_AI_BASE_URL: 'https://api.typesafe.ai',
      }),
    ).toThrow(/Jev requires base URL/);
    expect(() =>
      validateEnvironment({ ...validEnvironment, JEV_AI_RAG_APPCODES: '*' }),
    ).toThrow(/exact appcodes/);
    expect(() =>
      validateEnvironment({ ...validEnvironment, JEV_AI_RAG_MODE: 'enforce' }),
    ).toThrow(/off or shadow/);
    expect(
      validateEnvironment({
        ...validEnvironment,
        JEV_AI_RAG_MODE: 'shadow',
        JEV_AI_API_KEY: 'test-only-key',
        JEV_AI_RAG_APPCODES: 'test-app',
      }),
    ).toMatchObject({ JEV_AI_RAG_MODE: 'shadow' });
  });
  it('requires credentials and exact appcodes for pre-generation classification', () => {
    expect(() =>
      validateEnvironment({ ...validEnvironment, JEV_AI_RAG_MODE: 'classify' }),
    ).toThrow(/JEV_AI_API_KEY.*JEV_AI_RAG_APPCODES/);
    expect(
      validateEnvironment({
        ...validEnvironment,
        JEV_AI_RAG_MODE: 'classify',
        JEV_AI_API_KEY: 'test-only-key',
        JEV_AI_RAG_APPCODES: 'test-app',
      }),
    ).toMatchObject({ JEV_AI_RAG_MODE: 'classify' });
  });
  it('requires registered Works origins and credentials before enabling production SSO', () => {
    expect(() =>
      validateEnvironment({
        ...validEnvironment,
        NODE_ENV: 'production',
        CONSOLE_WORKS_SSO_ENABLED: 'true',
      }),
    ).toThrow(
      /CONSOLE_PUBLIC_ORIGIN.*WORKS_PUBLIC_ORIGIN.*WORKS_API_ORIGIN.*WORKS_CONSOLE_CLIENT_ID.*WORKS_CONSOLE_CLIENT_SECRET/,
    );
    expect(() =>
      validateEnvironment({
        ...validEnvironment,
        NODE_ENV: 'production',
        CONSOLE_WORKS_SSO_ENABLED: 'true',
        CONSOLE_PUBLIC_ORIGIN: 'http://console.test',
        WORKS_PUBLIC_ORIGIN: 'https://works.test',
        WORKS_API_ORIGIN: 'https://api.test',
        WORKS_CONSOLE_CLIENT_ID: 'client',
        WORKS_CONSOLE_CLIENT_SECRET: 'secret',
      }),
    ).toThrow(/CONSOLE_PUBLIC_ORIGIN/);
    expect(
      validateEnvironment({
        ...validEnvironment,
        NODE_ENV: 'production',
        CONSOLE_WORKS_SSO_ENABLED: 'true',
        CONSOLE_PUBLIC_ORIGIN: 'https://console.test',
        WORKS_PUBLIC_ORIGIN: 'https://works.test',
        WORKS_API_ORIGIN: 'https://api.test',
        WORKS_CONSOLE_CLIENT_ID: 'client',
        WORKS_CONSOLE_CLIENT_SECRET: 'secret',
      }),
    ).toMatchObject({ CONSOLE_WORKS_SSO_ENABLED: 'true' });
  });
  it('필수 설정과 기본 포트를 검증한다', () => {
    expect(validateEnvironment(validEnvironment)).toMatchObject({
      PORT: '11000',
      API_GLOBAL_PREFIX: '',
      APPKEY_TTL_DAYS: '90',
      APPKEY_MAX_ROTATION_GRACE_SECONDS: '86400',
      KNOWLEDGE_MAX_FILE_SIZE_MB: '30',
      KNOWLEDGE_INDEX_MAX_ATTEMPTS: '3',
      KNOWLEDGE_INDEX_RETRY_DELAY_MS: '1000',
      KNOWLEDGE_EMBEDDING_CONCURRENCY: '4',
      AWS_CONNECTION_TIMEOUT_MS: '5000',
      AWS_REQUEST_TIMEOUT_MS: '30000',
    });
  });

  it('AWS 연결과 요청 timeout 범위를 검증한다', () => {
    expect(() =>
      validateEnvironment({
        ...validEnvironment,
        AWS_CONNECTION_TIMEOUT_MS: '99',
        AWS_REQUEST_TIMEOUT_MS: '300001',
      }),
    ).toThrow(
      /AWS_CONNECTION_TIMEOUT_MS must be.*AWS_REQUEST_TIMEOUT_MS must be/,
    );
  });

  it('인덱싱 재시도와 embedding 동시성 범위를 검증한다', () => {
    expect(() =>
      validateEnvironment({
        ...validEnvironment,
        KNOWLEDGE_INDEX_MAX_ATTEMPTS: '11',
        KNOWLEDGE_INDEX_RETRY_DELAY_MS: '99',
        KNOWLEDGE_EMBEDDING_CONCURRENCY: '17',
      }),
    ).toThrow(
      /KNOWLEDGE_INDEX_MAX_ATTEMPTS must be.*KNOWLEDGE_INDEX_RETRY_DELAY_MS must be.*KNOWLEDGE_EMBEDDING_CONCURRENCY must be/,
    );
  });

  it('필수 설정 누락을 한 번에 보고한다', () => {
    expect(() => validateEnvironment({})).toThrow(
      /DATABASE_URL is required.*APPKEY_JWT_SECRET is required.*AWS_S3_BUCKET is required/,
    );
  });

  it('잘못된 포트와 prefix를 거절한다', () => {
    expect(() =>
      validateEnvironment({
        ...validEnvironment,
        PORT: '70000',
        API_GLOBAL_PREFIX: '/ai',
      }),
    ).toThrow(/PORT must be.*API_GLOBAL_PREFIX must be/);
  });

  it('지식 파일 크기 제한은 1MB에서 100MB 사이의 정수여야 한다', () => {
    expect(() =>
      validateEnvironment({
        ...validEnvironment,
        KNOWLEDGE_MAX_FILE_SIZE_MB: '101',
      }),
    ).toThrow(
      /KNOWLEDGE_MAX_FILE_SIZE_MB must be an integer between 1 and 100/,
    );
  });

  it('관리자 키를 appkey 서명 secret과 분리한다', () => {
    expect(() =>
      validateEnvironment({
        ...validEnvironment,
        ADMIN_API_KEY: validEnvironment.APPKEY_JWT_SECRET,
      }),
    ).toThrow(/ADMIN_API_KEY must differ/);
  });

  it('지식 운영자 키를 다른 credential과 분리한다', () => {
    expect(() =>
      validateEnvironment({
        ...validEnvironment,
        KNOWLEDGE_OPERATOR_API_KEY: validEnvironment.ADMIN_API_KEY,
      }),
    ).toThrow(/KNOWLEDGE_OPERATOR_API_KEY must differ/);
  });

  it('운영 HTTP 노출 설정의 형식을 검증한다', () => {
    expect(() =>
      validateEnvironment({
        ...validEnvironment,
        SWAGGER_ENABLED: 'yes',
        SWAGGER_PATH: '/api-docs',
        CORS_ALLOWED_ORIGINS: '*,https://app.example.com/path',
      }),
    ).toThrow(
      /SWAGGER_ENABLED must be.*SWAGGER_PATH must be.*CORS_ALLOWED_ORIGINS contains.*CORS_ALLOWED_ORIGINS contains/,
    );
  });

  it('운영 제외 API 플래그는 명시적 boolean만 허용한다', () => {
    expect(() =>
      validateEnvironment({
        ...validEnvironment,
        ENABLE_TEST_TABLE_API: 'yes',
        ENABLE_LEGACY_BEDROCK_INSPECTION_API: '1',
        ENABLE_LEGACY_KNOWLEDGE_WRITE_API: 'enabled',
        FRAME_FAMILY_RAG_ENABLED: 'enabled',
      }),
    ).toThrow(
      /ENABLE_TEST_TABLE_API must be.*ENABLE_LEGACY_BEDROCK_INSPECTION_API must be.*ENABLE_LEGACY_KNOWLEDGE_WRITE_API must be.*FRAME_FAMILY_RAG_ENABLED must be/,
    );
  });

  it('Console fixture identity는 명시적인 development 환경에서만 허용한다', () => {
    expect(() =>
      validateEnvironment({
        ...validEnvironment,
        NODE_ENV: 'production',
        ENABLE_CONSOLE_DEV_IDENTITY: 'true',
      }),
    ).toThrow(/ENABLE_CONSOLE_DEV_IDENTITY may only be true/);

    expect(
      validateEnvironment({
        ...validEnvironment,
        NODE_ENV: 'development',
        ENABLE_CONSOLE_DEV_IDENTITY: 'true',
      }),
    ).toMatchObject({ ENABLE_CONSOLE_DEV_IDENTITY: 'true' });
  });

  it('Family RAG allowlist는 wildcard 없는 정확한 appcode만 허용한다', () => {
    expect(() =>
      validateEnvironment({
        ...validEnvironment,
        FRAME_FAMILY_RAG_APPCODES: 'zinframe-app,*',
      }),
    ).toThrow(/FRAME_FAMILY_RAG_APPCODES must contain exact/);
    expect(
      validateEnvironment({
        ...validEnvironment,
        FRAME_FAMILY_RAG_ENABLED: 'false',
        FRAME_FAMILY_RAG_APPCODES: 'zinframe-app,zinframe-staging',
      }),
    ).toMatchObject({
      FRAME_FAMILY_RAG_APPCODES: 'zinframe-app,zinframe-staging',
    });
  });

  it('Family embedding 월 상한은 양의 정수만 허용한다', () => {
    expect(() =>
      validateEnvironment({
        ...validEnvironment,
        FRAME_FAMILY_EMBEDDING_MONTHLY_LIMIT: '0',
      }),
    ).toThrow(/FRAME_FAMILY_EMBEDDING_MONTHLY_LIMIT must be/);
    expect(
      validateEnvironment({
        ...validEnvironment,
        FRAME_FAMILY_EMBEDDING_MONTHLY_LIMIT: '100',
      }),
    ).toMatchObject({ FRAME_FAMILY_EMBEDDING_MONTHLY_LIMIT: '100' });
  });

  it('appkey TTL과 최대 rotation grace 범위를 검증한다', () => {
    expect(() =>
      validateEnvironment({
        ...validEnvironment,
        APPKEY_TTL_DAYS: '0',
        APPKEY_MAX_ROTATION_GRACE_SECONDS: '86401',
      }),
    ).toThrow(/APPKEY_TTL_DAYS must be.*APPKEY_MAX_ROTATION_GRACE_SECONDS/);
  });

  it('이전 관리자 credential은 만료 시각과 함께 설정해야 한다', () => {
    expect(() =>
      validateEnvironment({
        ...validEnvironment,
        ADMIN_API_KEY_PREVIOUS: 'd'.repeat(32),
      }),
    ).toThrow(/ADMIN_API_KEY_PREVIOUS.*must be set together/);
  });

  it('이전 관리자 credential의 만료 시각과 값 분리를 검증한다', () => {
    expect(() =>
      validateEnvironment({
        ...validEnvironment,
        ADMIN_API_KEY_PREVIOUS: validEnvironment.ADMIN_API_KEY,
        ADMIN_API_KEY_PREVIOUS_VALID_UNTIL: 'not-a-date',
      }),
    ).toThrow(
      /ADMIN_API_KEY_PREVIOUS_VALID_UNTIL must be.*ADMIN_API_KEY must differ from ADMIN_API_KEY_PREVIOUS/,
    );
  });

  it('이전 관리자 credential 종료 시각은 완전한 ISO date-time이어야 한다', () => {
    expect(() =>
      validateEnvironment({
        ...validEnvironment,
        ADMIN_API_KEY_PREVIOUS: 'd'.repeat(32),
        ADMIN_API_KEY_PREVIOUS_VALID_UNTIL: '2026',
      }),
    ).toThrow(
      /ADMIN_API_KEY_PREVIOUS_VALID_UNTIL must be a valid ISO date-time/,
    );
  });

  it('정확한 CORS origin allowlist와 Swagger 설정을 허용한다', () => {
    expect(
      validateEnvironment({
        ...validEnvironment,
        SWAGGER_ENABLED: 'false',
        SWAGGER_PATH: 'internal/api-docs',
        CORS_ALLOWED_ORIGINS:
          'https://app.example.com,http://127.0.0.1:11001,http://127.0.0.1:11002',
      }),
    ).toMatchObject({
      SWAGGER_PATH: 'internal/api-docs',
    });
  });
});

describe('AMANO scope configuration', () => {
  const amanoEnvironment = {
    ...validEnvironment,
    AMANO_SCOPE_ENABLED: 'true',
    AMANO_SCOPE_APP_ID: '2aba2ca9-a243-4c27-9b2e-ab42b0f27f51',
    AMANO_SCOPE_ORGANIZATION_ID: '3bb96780-581e-48f3-83ac-8e6c7e087605',
    AMANO_SCOPE_ISSUER: 'amano-dev',
    AMANO_SCOPE_AUDIENCE: 'hj-ai-amano-dev',
    AMANO_SCOPE_INTROSPECTION_URL: 'https://amano.test/internal/introspect',
    AMANO_SCOPE_INTROSPECTION_KEY: 'i'.repeat(43),
  };

  it('defaults to disabled and preserves the dedicated app reservation', () => {
    expect(validateEnvironment(validEnvironment)).toMatchObject({
      AMANO_SCOPE_ENABLED: 'false',
      AMANO_SCOPE_APP_ID: '',
    });
    expect(
      validateEnvironment({
        ...validEnvironment,
        AMANO_SCOPE_APP_ID: amanoEnvironment.AMANO_SCOPE_APP_ID.toUpperCase(),
      }),
    ).toMatchObject({
      AMANO_SCOPE_ENABLED: 'false',
      AMANO_SCOPE_APP_ID: amanoEnvironment.AMANO_SCOPE_APP_ID,
    });
  });

  it('requires all service bindings and accepts validated configuration', () => {
    expect(() =>
      validateEnvironment({
        ...validEnvironment,
        AMANO_SCOPE_ENABLED: 'true',
      }),
    ).toThrow(
      /AMANO_SCOPE_APP_ID.*AMANO_SCOPE_ORGANIZATION_ID.*AMANO_SCOPE_ISSUER.*AMANO_SCOPE_AUDIENCE.*AMANO_SCOPE_INTROSPECTION_URL.*AMANO_SCOPE_INTROSPECTION_KEY/,
    );
    expect(validateEnvironment(amanoEnvironment)).toMatchObject(
      amanoEnvironment,
    );
  });

  it('defaults to fixture policies and rejects an unknown source', () => {
    expect(validateEnvironment(validEnvironment).AMANO_POLICY_SOURCE).toBe(
      'fixture',
    );
    expect(
      validateEnvironment({
        ...amanoEnvironment,
        AMANO_POLICY_SOURCE: 'database',
      }).AMANO_POLICY_SOURCE,
    ).toBe('database');
    expect(() =>
      validateEnvironment({
        ...amanoEnvironment,
        AMANO_POLICY_SOURCE: 'postgre',
      }),
    ).toThrow(/AMANO_POLICY_SOURCE/);
  });

  it.each([
    'http://amano.test/internal/introspect',
    'https://username@amano.test/internal/introspect',
    'https://amano.test/internal/introspect?token=leak',
    'https://amano.test/internal/introspect#fragment',
  ])('rejects an unsafe introspection endpoint (%s)', (url) => {
    expect(() =>
      validateEnvironment({
        ...amanoEnvironment,
        AMANO_SCOPE_INTROSPECTION_URL: url,
      }),
    ).toThrow(/AMANO_SCOPE_INTROSPECTION_URL/);
  });

  it('rejects reusing an existing key', () => {
    expect(() =>
      validateEnvironment({
        ...amanoEnvironment,
        ADMIN_API_KEY: amanoEnvironment.AMANO_SCOPE_INTROSPECTION_KEY,
      }),
    ).toThrow(/AMANO_SCOPE_INTROSPECTION_KEY/);
  });
});
