export class ConsoleApiError extends Error {
  constructor(status, code, message, correlationId) {
    super(message);
    this.name = 'ConsoleApiError';
    this.status = status;
    this.code = code;
    this.correlationId = correlationId;
  }
}

async function parsePayload(response) {
  if (response.status === 204) return null;
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    throw new ConsoleApiError(
      response.status,
      'INVALID_RESPONSE',
      '서버 응답을 해석할 수 없습니다.',
      response.headers.get('x-correlation-id'),
    );
  }
}

export async function consoleRequest(path, options = {}) {
  const hasFormData = options.formData instanceof FormData;
  const response = await fetch(path, {
    method: options.method ?? 'GET',
    credentials: 'same-origin',
    headers: {
      accept: 'application/json',
      ...(options.body ? { 'content-type': 'application/json' } : {}),
      ...options.headers,
    },
    body: hasFormData
      ? options.formData
      : options.body
        ? JSON.stringify(options.body)
        : undefined,
  });
  const payload = await parsePayload(response);
  if (!response.ok) {
    const correlationId =
      response.headers.get('x-correlation-id') ??
      payload?.correlationId ??
      payload?.requestId ??
      null;
    throw new ConsoleApiError(
      response.status,
      payload?.code ?? `HTTP_${response.status}`,
      payload?.message ?? '요청을 처리하지 못했습니다.',
      correlationId,
    );
  }
  return payload;
}

export const appsApi = {
  list: () => consoleRequest('/console-api/v1/apps'),
  get: (id) => consoleRequest(`/console-api/v1/apps/${encodeURIComponent(id)}`),
  create: (input) =>
    consoleRequest('/console-api/v1/apps', { method: 'POST', body: input }),
  update: (id, input) =>
    consoleRequest(`/console-api/v1/apps/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: input,
    }),
};

export const credentialsApi = {
  list: (appId) =>
    consoleRequest(
      `/console-api/v1/apps/${encodeURIComponent(appId)}/credentials`,
    ),
  issue: (appId, input) =>
    consoleRequest(
      `/console-api/v1/apps/${encodeURIComponent(appId)}/credentials`,
      { method: 'POST', body: input },
    ),
  rotate: (appId, input) =>
    consoleRequest(
      `/console-api/v1/apps/${encodeURIComponent(appId)}/credentials/rotate`,
      { method: 'POST', body: input },
    ),
  revoke: (appId, credentialId) =>
    consoleRequest(
      `/console-api/v1/apps/${encodeURIComponent(appId)}/credentials/${encodeURIComponent(credentialId)}`,
      { method: 'DELETE' },
    ),
};

export const modelSettingsApi = {
  get: () => consoleRequest('/console-api/v1/model-settings'),
  update: (modelIds) => consoleRequest('/console-api/v1/model-settings', { method: 'PATCH', body: { modelIds } }),
};

export const membersApi = {
  list: (source = 'works', cursor) => {
    const query = new URLSearchParams({ source });
    if (cursor) query.set('cursor', cursor);
    return consoleRequest(`/console-api/v1/members?${query}`);
  },
  update: (userId, permissions) => consoleRequest(
    `/console-api/v1/members/${encodeURIComponent(userId)}/permissions`,
    { method: 'PUT', body: { permissions } },
  ),
  revoke: (userId) => consoleRequest(
    `/console-api/v1/members/${encodeURIComponent(userId)}/permissions`,
    { method: 'DELETE' },
  ),
};

export const playgroundApi = {
  answer: (appkey, input, appId) =>
    consoleRequest('/console-playground-api/knowledge/answers', {
      method: 'POST',
      headers: {
        'x-console-playground-appkey': appkey,
        ...(appId ? { 'x-console-playground-app-id': appId } : {}),
      },
      body: input,
    }),
};

export const knowledgeApi = {
  indexFailures: () => consoleRequest('/console-api/v1/knowledge/index-failures'),
  list: (appId, includeArchived = false) =>
    consoleRequest(`/console-api/v1/apps/${encodeURIComponent(appId)}/knowledge/files${includeArchived ? '?includeArchived=true' : ''}`),
  get: (appId, fileId) =>
    consoleRequest(`/console-api/v1/apps/${encodeURIComponent(appId)}/knowledge/files/${encodeURIComponent(fileId)}`),
  source: (appId, fileId, position) =>
    consoleRequest(`/console-api/v1/apps/${encodeURIComponent(appId)}/knowledge/files/${encodeURIComponent(fileId)}/source?${new URLSearchParams(position)}`),
  upload: (appId, file) => {
    const formData = new FormData();
    formData.append('file', file);
    return consoleRequest(
      `/console-api/v1/apps/${encodeURIComponent(appId)}/knowledge/files`,
      { method: 'POST', formData },
    );
  },
  updatePolicy: (appId, fileId, input) =>
    consoleRequest(`/console-api/v1/apps/${encodeURIComponent(appId)}/knowledge/files/${encodeURIComponent(fileId)}/policy`, {
      method: 'PATCH',
      body: input,
    }),
  jobs: (appId, fileId) =>
    consoleRequest(`/console-api/v1/apps/${encodeURIComponent(appId)}/knowledge/files/${encodeURIComponent(fileId)}/index-jobs`),
  job: (appId, jobId) =>
    consoleRequest(`/console-api/v1/apps/${encodeURIComponent(appId)}/knowledge/index-jobs/${encodeURIComponent(jobId)}`),
  submitIndex: (appId, fileId) =>
    consoleRequest(`/console-api/v1/apps/${encodeURIComponent(appId)}/knowledge/files/${encodeURIComponent(fileId)}/index-jobs`, { method: 'POST' }),
  submitReindex: (appId, fileId) =>
    consoleRequest(`/console-api/v1/apps/${encodeURIComponent(appId)}/knowledge/files/${encodeURIComponent(fileId)}/reindex-jobs`, { method: 'POST' }),
  retry: (appId, jobId) =>
    consoleRequest(`/console-api/v1/apps/${encodeURIComponent(appId)}/knowledge/index-jobs/${encodeURIComponent(jobId)}/retry`, { method: 'POST' }),
  archive: (appId, fileId, deleteObject = false) =>
    consoleRequest(`/console-api/v1/apps/${encodeURIComponent(appId)}/knowledge/files/${encodeURIComponent(fileId)}${deleteObject ? '?deleteObject=true' : ''}`, { method: 'DELETE' }),
  retryObjectCleanup: (appId, fileId) =>
    consoleRequest(`/console-api/v1/apps/${encodeURIComponent(appId)}/knowledge/files/${encodeURIComponent(fileId)}/object-cleanup/retry`, { method: 'POST' }),
};

export const usageApi = {
  monthly: () => consoleRequest('/console-api/v1/usage/monthly'),
  alerts: () => consoleRequest('/console-api/v1/usage/alerts'),
  summary: (days, endpoint = '') =>
    consoleRequest(
      `/console-api/v1/usage/summary?days=${days}${endpoint ? `&endpoint=${encodeURIComponent(endpoint)}` : ''}`,
    ),
  timeseries: (days, endpoint = '') =>
    consoleRequest(
      `/console-api/v1/usage/timeseries?days=${days}${endpoint ? `&endpoint=${encodeURIComponent(endpoint)}` : ''}`,
    ),
  breakdown: (days, endpoint = '') =>
    consoleRequest(
      `/console-api/v1/usage/breakdown?days=${days}${endpoint ? `&endpoint=${encodeURIComponent(endpoint)}` : ''}`,
    ),
};

export const requestLogsApi = {
  list: (filters = {}) => {
    const query = new URLSearchParams();
    Object.entries(filters).forEach(([key, value]) => {
      if (value !== undefined && value !== null && value !== '') {
        query.set(key, String(value));
      }
    });
    return consoleRequest(`/console-api/v1/request-logs?${query}`);
  },
  get: (id) =>
    consoleRequest(`/console-api/v1/request-logs/${encodeURIComponent(id)}`),
  exportUrl: (filters = {}) => {
    const query = new URLSearchParams();
    Object.entries(filters).forEach(([key, value]) => {
      if (value !== undefined && value !== null && value !== '') {
        query.set(key, String(value));
      }
    });
    return `/console-api/v1/request-logs/export.csv?${query}`;
  },
};

export const auditApi = {
  list: (filters = {}) => {
    const query = new URLSearchParams();
    Object.entries(filters).forEach(([key, value]) => {
      if (value !== undefined && value !== null && value !== '') {
        query.set(key, String(value));
      }
    });
    return consoleRequest(`/console-api/v1/audit-events?${query}`);
  },
};
