import { isUUID } from 'class-validator';
import { isAmanoIdentifier } from '../amano/amano-scope.contract';
import { validateJevOptions } from '../jev/jev-client';

const REQUIRED_ENVIRONMENT_KEYS = [
  'DATABASE_URL',
  'APPKEY_JWT_SECRET',
  'ADMIN_API_KEY',
  'KNOWLEDGE_OPERATOR_API_KEY',
  'AWS_REGION',
  'BEDROCK_MODEL_ID',
  'BEDROCK_EMBEDDING_MODEL_ID',
  'AWS_S3_BUCKET',
  'AWS_S3_REGION',
] as const;

const BOOLEAN_ENVIRONMENT_KEYS = [
  'SWAGGER_ENABLED',
  'ENABLE_TEST_TABLE_API',
  'ENABLE_LEGACY_BEDROCK_INSPECTION_API',
  'ENABLE_LEGACY_KNOWLEDGE_WRITE_API',
  'ENABLE_CONSOLE_DEV_IDENTITY',
  'CONSOLE_WORKS_SSO_ENABLED',
  'CONSOLE_WORKS_COMMON_API_ENABLED',
  'CONSOLE_WORKS_DIRECTORY_ENABLED',
  'FRAME_FAMILY_RAG_ENABLED',
  'AMANO_SCOPE_ENABLED',
] as const;

const ISO_DATE_TIME_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function valueOf(config: Record<string, unknown>, key: string): string {
  const value = config[key];
  return typeof value === 'string' || typeof value === 'number'
    ? String(value).trim()
    : '';
}

export function validateEnvironment(
  config: Record<string, unknown>,
): Record<string, unknown> {
  const errors: string[] = [];
  const jevMode = valueOf(config, 'JEV_AI_RAG_MODE') || 'off';
  const jevAppcodes = valueOf(config, 'JEV_AI_RAG_APPCODES')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
    .join(',');
  const jevTimeoutMs = Number(valueOf(config, 'JEV_AI_TIMEOUT_MS') || 3000);
  try {
    validateJevOptions({
      baseURL: valueOf(config, 'JEV_AI_BASE_URL'),
      model: valueOf(config, 'JEV_AI_MODEL'),
      timeoutMs: jevTimeoutMs,
    });
  } catch {
    errors.push(
      'Jev requires base URL https://jev-ai.pro/api, a Jev model ID, and timeout 100-30000 ms',
    );
  }
  if (!['off', 'shadow', 'classify'].includes(jevMode)) {
    errors.push('JEV_AI_RAG_MODE must be off or shadow or classify');
  }
  if (jevMode !== 'off' && !valueOf(config, 'JEV_AI_API_KEY')) {
    errors.push('JEV_AI_API_KEY is required for enabled Jev mode');
  }
  if (jevMode !== 'off' && !jevAppcodes) {
    errors.push('JEV_AI_RAG_APPCODES is required for enabled Jev mode');
  }
  if (
    jevAppcodes
      .split(',')
      .filter(Boolean)
      .some((item) => !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(item))
  ) {
    errors.push(
      'JEV_AI_RAG_APPCODES must contain exact appcodes without wildcards',
    );
  }

  for (const key of REQUIRED_ENVIRONMENT_KEYS) {
    if (!valueOf(config, key)) errors.push(`${key} is required`);
  }

  const appkeySecret = valueOf(config, 'APPKEY_JWT_SECRET');
  if (appkeySecret && appkeySecret.length < 32) {
    errors.push('APPKEY_JWT_SECRET must be at least 32 characters');
  }

  const adminApiKey = valueOf(config, 'ADMIN_API_KEY');
  if (adminApiKey && adminApiKey.length < 32) {
    errors.push('ADMIN_API_KEY must be at least 32 characters');
  }
  if (adminApiKey && appkeySecret && adminApiKey === appkeySecret) {
    errors.push('ADMIN_API_KEY must differ from APPKEY_JWT_SECRET');
  }

  const knowledgeOperatorApiKey = valueOf(config, 'KNOWLEDGE_OPERATOR_API_KEY');
  if (knowledgeOperatorApiKey && knowledgeOperatorApiKey.length < 32) {
    errors.push('KNOWLEDGE_OPERATOR_API_KEY must be at least 32 characters');
  }
  if (
    knowledgeOperatorApiKey &&
    [appkeySecret, adminApiKey].includes(knowledgeOperatorApiKey)
  ) {
    errors.push(
      'KNOWLEDGE_OPERATOR_API_KEY must differ from ADMIN_API_KEY and APPKEY_JWT_SECRET',
    );
  }

  const previousCredentials = [
    {
      key: 'ADMIN_API_KEY_PREVIOUS',
      validUntilKey: 'ADMIN_API_KEY_PREVIOUS_VALID_UNTIL',
    },
    {
      key: 'KNOWLEDGE_OPERATOR_API_KEY_PREVIOUS',
      validUntilKey: 'KNOWLEDGE_OPERATOR_API_KEY_PREVIOUS_VALID_UNTIL',
    },
  ] as const;
  for (const pair of previousCredentials) {
    const previous = valueOf(config, pair.key);
    const validUntil = valueOf(config, pair.validUntilKey);
    if (Boolean(previous) !== Boolean(validUntil)) {
      errors.push(`${pair.key} and ${pair.validUntilKey} must be set together`);
    }
    if (previous && previous.length < 32) {
      errors.push(`${pair.key} must be at least 32 characters`);
    }
    if (
      validUntil &&
      (!ISO_DATE_TIME_PATTERN.test(validUntil) ||
        !Number.isFinite(Date.parse(validUntil)))
    ) {
      errors.push(`${pair.validUntilKey} must be a valid ISO date-time`);
    }
  }

  const credentialValues = [
    ['APPKEY_JWT_SECRET', appkeySecret],
    ['ADMIN_API_KEY', adminApiKey],
    ['KNOWLEDGE_OPERATOR_API_KEY', knowledgeOperatorApiKey],
    ['ADMIN_API_KEY_PREVIOUS', valueOf(config, 'ADMIN_API_KEY_PREVIOUS')],
    [
      'KNOWLEDGE_OPERATOR_API_KEY_PREVIOUS',
      valueOf(config, 'KNOWLEDGE_OPERATOR_API_KEY_PREVIOUS'),
    ],
  ].filter((entry): entry is [string, string] => Boolean(entry[1]));
  for (let index = 0; index < credentialValues.length; index += 1) {
    for (
      let comparison = index + 1;
      comparison < credentialValues.length;
      comparison += 1
    ) {
      if (credentialValues[index][1] === credentialValues[comparison][1]) {
        errors.push(
          `${credentialValues[index][0]} must differ from ${credentialValues[comparison][0]}`,
        );
      }
    }
  }

  const appkeyTtlDays = Number(valueOf(config, 'APPKEY_TTL_DAYS') || 90);
  if (
    !Number.isInteger(appkeyTtlDays) ||
    appkeyTtlDays < 1 ||
    appkeyTtlDays > 3650
  ) {
    errors.push('APPKEY_TTL_DAYS must be an integer between 1 and 3650');
  }

  const maxRotationGraceSeconds = Number(
    valueOf(config, 'APPKEY_MAX_ROTATION_GRACE_SECONDS') || 86400,
  );
  if (
    !Number.isInteger(maxRotationGraceSeconds) ||
    maxRotationGraceSeconds < 0 ||
    maxRotationGraceSeconds > 86400
  ) {
    errors.push(
      'APPKEY_MAX_ROTATION_GRACE_SECONDS must be an integer between 0 and 86400',
    );
  }

  const port = Number(valueOf(config, 'PORT') || 11000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    errors.push('PORT must be an integer between 1 and 65535');
  }

  const knowledgeMaxFileSizeMb = Number(
    valueOf(config, 'KNOWLEDGE_MAX_FILE_SIZE_MB') || 30,
  );
  if (
    !Number.isInteger(knowledgeMaxFileSizeMb) ||
    knowledgeMaxFileSizeMb < 1 ||
    knowledgeMaxFileSizeMb > 100
  ) {
    errors.push(
      'KNOWLEDGE_MAX_FILE_SIZE_MB must be an integer between 1 and 100',
    );
  }

  const knowledgeIndexMaxAttempts = Number(
    valueOf(config, 'KNOWLEDGE_INDEX_MAX_ATTEMPTS') || 3,
  );
  if (
    !Number.isInteger(knowledgeIndexMaxAttempts) ||
    knowledgeIndexMaxAttempts < 1 ||
    knowledgeIndexMaxAttempts > 10
  ) {
    errors.push(
      'KNOWLEDGE_INDEX_MAX_ATTEMPTS must be an integer between 1 and 10',
    );
  }

  const knowledgeIndexRetryDelayMs = Number(
    valueOf(config, 'KNOWLEDGE_INDEX_RETRY_DELAY_MS') || 1000,
  );
  if (
    !Number.isInteger(knowledgeIndexRetryDelayMs) ||
    knowledgeIndexRetryDelayMs < 100 ||
    knowledgeIndexRetryDelayMs > 60000
  ) {
    errors.push(
      'KNOWLEDGE_INDEX_RETRY_DELAY_MS must be an integer between 100 and 60000',
    );
  }

  const knowledgeEmbeddingConcurrency = Number(
    valueOf(config, 'KNOWLEDGE_EMBEDDING_CONCURRENCY') || 4,
  );
  if (
    !Number.isInteger(knowledgeEmbeddingConcurrency) ||
    knowledgeEmbeddingConcurrency < 1 ||
    knowledgeEmbeddingConcurrency > 16
  ) {
    errors.push(
      'KNOWLEDGE_EMBEDDING_CONCURRENCY must be an integer between 1 and 16',
    );
  }

  const familyEmbeddingMonthlyLimitValue = valueOf(
    config,
    'FRAME_FAMILY_EMBEDDING_MONTHLY_LIMIT',
  );
  const familyEmbeddingMonthlyLimit = Number(familyEmbeddingMonthlyLimitValue);
  if (
    familyEmbeddingMonthlyLimitValue &&
    (!Number.isInteger(familyEmbeddingMonthlyLimit) ||
      familyEmbeddingMonthlyLimit < 1 ||
      familyEmbeddingMonthlyLimit > 1_000_000)
  ) {
    errors.push(
      'FRAME_FAMILY_EMBEDDING_MONTHLY_LIMIT must be an integer between 1 and 1000000',
    );
  }

  const awsConnectionTimeoutMs = Number(
    valueOf(config, 'AWS_CONNECTION_TIMEOUT_MS') || 5000,
  );
  if (
    !Number.isInteger(awsConnectionTimeoutMs) ||
    awsConnectionTimeoutMs < 100 ||
    awsConnectionTimeoutMs > 60000
  ) {
    errors.push(
      'AWS_CONNECTION_TIMEOUT_MS must be an integer between 100 and 60000',
    );
  }

  const awsRequestTimeoutMs = Number(
    valueOf(config, 'AWS_REQUEST_TIMEOUT_MS') || 30000,
  );
  if (
    !Number.isInteger(awsRequestTimeoutMs) ||
    awsRequestTimeoutMs < 100 ||
    awsRequestTimeoutMs > 300000
  ) {
    errors.push(
      'AWS_REQUEST_TIMEOUT_MS must be an integer between 100 and 300000',
    );
  }

  const prefix = valueOf(config, 'API_GLOBAL_PREFIX');
  if (
    prefix &&
    (!/^[A-Za-z0-9][A-Za-z0-9/_-]*$/.test(prefix) ||
      prefix.includes('..') ||
      prefix.endsWith('/'))
  ) {
    errors.push(
      'API_GLOBAL_PREFIX must be a relative path without leading or trailing slashes',
    );
  }

  const baseUrl = valueOf(config, 'API_BASE_URL');
  if (baseUrl) {
    try {
      const parsed = new URL(baseUrl);
      if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error();
    } catch {
      errors.push('API_BASE_URL must be a valid http or https URL');
    }
  }

  for (const key of BOOLEAN_ENVIRONMENT_KEYS) {
    const value = valueOf(config, key).toLowerCase();
    if (value && !['true', 'false'].includes(value)) {
      errors.push(`${key} must be true or false`);
    }
  }

  if (
    valueOf(config, 'ENABLE_CONSOLE_DEV_IDENTITY').toLowerCase() === 'true' &&
    valueOf(config, 'NODE_ENV') !== 'development'
  ) {
    errors.push(
      'ENABLE_CONSOLE_DEV_IDENTITY may only be true when NODE_ENV is development',
    );
  }

  const familyRagAppcodes = valueOf(config, 'FRAME_FAMILY_RAG_APPCODES');
  const invalidFamilyRagAppcode = familyRagAppcodes
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
    .find((item) => !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(item));
  if (invalidFamilyRagAppcode) {
    errors.push(
      'FRAME_FAMILY_RAG_APPCODES must contain exact comma-separated appcodes without wildcards',
    );
  }

  const swaggerPath = valueOf(config, 'SWAGGER_PATH') || 'api-docs';
  if (
    !/^[A-Za-z0-9][A-Za-z0-9/_-]*$/.test(swaggerPath) ||
    swaggerPath.includes('..') ||
    swaggerPath.endsWith('/')
  ) {
    errors.push(
      'SWAGGER_PATH must be a relative path without leading or trailing slashes',
    );
  }

  const corsAllowedOrigins = valueOf(config, 'CORS_ALLOWED_ORIGINS');
  for (const origin of corsAllowedOrigins
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)) {
    try {
      const parsed = new URL(origin);
      if (
        origin === '*' ||
        !['http:', 'https:'].includes(parsed.protocol) ||
        parsed.origin !== origin
      ) {
        throw new Error();
      }
    } catch {
      errors.push(
        `CORS_ALLOWED_ORIGINS contains an invalid exact http(s) origin: ${origin}`,
      );
    }
  }

  if (
    valueOf(config, 'CONSOLE_WORKS_DIRECTORY_ENABLED') === 'true' &&
    valueOf(config, 'CONSOLE_WORKS_COMMON_API_ENABLED') !== 'true'
  ) {
    errors.push(
      'CONSOLE_WORKS_DIRECTORY_ENABLED requires Console Works common API',
    );
  }

  if (valueOf(config, 'CONSOLE_WORKS_COMMON_API_ENABLED') === 'true') {
    if (valueOf(config, 'CONSOLE_WORKS_SSO_ENABLED') !== 'true')
      errors.push(
        'CONSOLE_WORKS_COMMON_API_ENABLED requires Console Works SSO',
      );
    const issuer = valueOf(config, 'WORKS_CONSOLE_IDENTITY_ISSUER');
    try {
      const url = new URL(issuer);
      if (
        url.origin !== issuer ||
        !['http:', 'https:'].includes(url.protocol) ||
        (valueOf(config, 'NODE_ENV') === 'production' &&
          url.protocol !== 'https:')
      )
        throw new Error();
    } catch {
      errors.push(
        'WORKS_CONSOLE_IDENTITY_ISSUER must be the registered Works origin',
      );
    }
  }

  if (valueOf(config, 'CONSOLE_WORKS_SSO_ENABLED') === 'true') {
    for (const key of [
      'CONSOLE_PUBLIC_ORIGIN',
      'WORKS_PUBLIC_ORIGIN',
      'WORKS_API_ORIGIN',
    ]) {
      const value = valueOf(config, key);
      try {
        const url = new URL(value);
        if (
          url.origin !== value ||
          url.username ||
          url.password ||
          !['http:', 'https:'].includes(url.protocol) ||
          (valueOf(config, 'NODE_ENV') === 'production' &&
            url.protocol !== 'https:')
        )
          throw new Error();
      } catch {
        errors.push(`${key} must be an exact HTTPS origin in production`);
      }
    }
    for (const key of [
      'WORKS_CONSOLE_CLIENT_ID',
      'WORKS_CONSOLE_CLIENT_SECRET',
    ]) {
      if (!valueOf(config, key))
        errors.push(`${key} is required when Console SSO is enabled`);
    }
    if (valueOf(config, 'ENABLE_CONSOLE_DEV_IDENTITY') === 'true')
      errors.push(
        'Console SSO and development identity cannot both be enabled',
      );
    if (prefix)
      errors.push('Console SSO requires API_GLOBAL_PREFIX to be empty');
  }

  const amanoScopeEnabled =
    valueOf(config, 'AMANO_SCOPE_ENABLED').toLowerCase() || 'false';
  const amanoScopeAppId = valueOf(config, 'AMANO_SCOPE_APP_ID').toLowerCase();
  const amanoScopeOrganizationId = valueOf(
    config,
    'AMANO_SCOPE_ORGANIZATION_ID',
  ).toLowerCase();
  const amanoScopeIssuer = valueOf(config, 'AMANO_SCOPE_ISSUER');
  const amanoScopeAudience = valueOf(config, 'AMANO_SCOPE_AUDIENCE');
  const amanoScopeUrl = valueOf(config, 'AMANO_SCOPE_INTROSPECTION_URL');
  const amanoScopeKey = valueOf(config, 'AMANO_SCOPE_INTROSPECTION_KEY');
  if (amanoScopeAppId && !isUUID(amanoScopeAppId)) {
    errors.push('AMANO_SCOPE_APP_ID must be a UUID');
  }
  if (amanoScopeEnabled === 'true') {
    if (!amanoScopeAppId)
      errors.push('AMANO_SCOPE_APP_ID is required for AMANO scope');
    if (!isUUID(amanoScopeOrganizationId))
      errors.push('AMANO_SCOPE_ORGANIZATION_ID must be a UUID');
    if (!isAmanoIdentifier(amanoScopeIssuer))
      errors.push(
        'AMANO_SCOPE_ISSUER must be an environment-specific identifier',
      );
    if (!isAmanoIdentifier(amanoScopeAudience))
      errors.push(
        'AMANO_SCOPE_AUDIENCE must be an environment-specific identifier',
      );
    try {
      const endpoint = new URL(amanoScopeUrl);
      if (
        endpoint.protocol !== 'https:' ||
        endpoint.username ||
        endpoint.password ||
        endpoint.search ||
        endpoint.hash ||
        endpoint.pathname === '/'
      )
        throw new Error();
    } catch {
      errors.push(
        'AMANO_SCOPE_INTROSPECTION_URL must be a fixed HTTPS endpoint without credentials, query or fragment',
      );
    }
    if (
      !/^[A-Za-z0-9_-]{43,128}$/.test(amanoScopeKey) ||
      [
        appkeySecret,
        valueOf(config, 'ADMIN_API_KEY'),
        valueOf(config, 'KNOWLEDGE_OPERATOR_API_KEY'),
      ].includes(amanoScopeKey)
    )
      errors.push(
        'AMANO_SCOPE_INTROSPECTION_KEY must be a distinct 43–128 character base64url credential',
      );
  }

  const amanoPolicySource = valueOf(config, 'AMANO_POLICY_SOURCE') || 'fixture';
  if (!['database', 'fixture'].includes(amanoPolicySource))
    errors.push('AMANO_POLICY_SOURCE must be database or fixture');
  if (errors.length > 0) {
    throw new Error(`Environment validation failed: ${errors.join('; ')}`);
  }

  return {
    ...config,
    PORT: String(port),
    API_GLOBAL_PREFIX: prefix,
    AMANO_SCOPE_ENABLED: amanoScopeEnabled,
    AMANO_POLICY_SOURCE: amanoPolicySource,
    AMANO_SCOPE_APP_ID: amanoScopeAppId,
    AMANO_SCOPE_ORGANIZATION_ID: amanoScopeOrganizationId,
    AMANO_SCOPE_ISSUER: amanoScopeIssuer,
    AMANO_SCOPE_AUDIENCE: amanoScopeAudience,
    AMANO_SCOPE_INTROSPECTION_URL: amanoScopeUrl,
    AMANO_SCOPE_INTROSPECTION_KEY: amanoScopeKey,
    SWAGGER_PATH: swaggerPath,
    APPKEY_TTL_DAYS: String(appkeyTtlDays),
    APPKEY_MAX_ROTATION_GRACE_SECONDS: String(maxRotationGraceSeconds),
    KNOWLEDGE_MAX_FILE_SIZE_MB: String(knowledgeMaxFileSizeMb),
    KNOWLEDGE_INDEX_MAX_ATTEMPTS: String(knowledgeIndexMaxAttempts),
    KNOWLEDGE_INDEX_RETRY_DELAY_MS: String(knowledgeIndexRetryDelayMs),
    KNOWLEDGE_EMBEDDING_CONCURRENCY: String(knowledgeEmbeddingConcurrency),
    FRAME_FAMILY_EMBEDDING_MONTHLY_LIMIT: familyEmbeddingMonthlyLimitValue,
    AWS_CONNECTION_TIMEOUT_MS: String(awsConnectionTimeoutMs),
    AWS_REQUEST_TIMEOUT_MS: String(awsRequestTimeoutMs),
    FRAME_FAMILY_RAG_APPCODES: familyRagAppcodes,
    JEV_AI_RAG_MODE: jevMode,
    JEV_AI_BASE_URL:
      valueOf(config, 'JEV_AI_BASE_URL') || 'https://jev-ai.pro/api',
    JEV_AI_MODEL: valueOf(config, 'JEV_AI_MODEL') || 'jev-latest',
    JEV_AI_TIMEOUT_MS: String(jevTimeoutMs),
    JEV_AI_RAG_APPCODES: jevAppcodes,
  };
}
