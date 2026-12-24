/** Real Bedrock generation through KnowledgeService, with isolated empty retrieval.
 * The run command receives only a public ticket/id-query input, never the gold.
 */
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ConfigService } from '@nestjs/config';
import type {
  BedrockRuntimeClient,
  ConverseCommand,
  ConverseCommandOutput,
} from '@aws-sdk/client-bedrock-runtime';
import type { readAwsAttempts } from '../src/common/aws/aws-attempts';
import { KnowledgeService } from '../src/knowledge/knowledge.service';
import { parkingDiagnosticDelay } from './bedrock-parking-pacing';
import {
  PARKING_JOINT_VERSION,
  type ParkingJointClassification,
  type ParkingCategory,
} from '../src/knowledge/parking-joint-contract';

type FileRecord = { path: string; sha256: string };
type InputCase = { id: string; query: string };
type GoldCase = InputCase & { expected: ParkingCategory; ambiguous: boolean };
type Environment = {
  region: string;
  modelId: string;
  policyVersion: string;
  maxTokens: number;
  temperature: number;
  maxAttempts: number;
  concurrency: number;
  requestTimeoutMs: number;
  minimumRequestIntervalMs: number;
  maximumRequestsPerMinute: number;
  strict: boolean;
  approvedSources: number;
  harness: string;
};
type Price = {
  inputUsdPerMillion: number;
  outputUsdPerMillion: number;
  kind: string;
  source: string;
  checkedAt: string;
  excludes: string[];
  maxReferenceEstimateUsd: number;
};
type Frozen = {
  environment: Environment;
  artifacts: FileRecord[];
  gold: FileRecord;
  input: FileRecord;
  collection: FileRecord;
  annotations: FileRecord[];
  price: Price;
};
type Ticket = {
  environment: Environment;
  artifacts: FileRecord[];
  input: FileRecord;
  price: Price;
  freezeSha256: string;
  finalAdoptionEligible: boolean;
  humanIndependentGold: boolean;
};
type ResultRow = {
  id: string;
  classification?: ParkingJointClassification | null;
  answerable: boolean;
  answerStatus: string;
  answer?: string;
  sourceCount?: number;
  usage: ConverseCommandOutput['usage'] | null;
  sdk?: ReturnType<typeof readAwsAttempts> | null;
  stopReason?: string | null;
  converseCalls: number;
  outcome: string;
  errorName?: string;
  ms: number;
  referenceEstimateUsd?: number | null;
  providerOutputSha256?: string | null;
  requestErrorMessage?: string;
  scheduledWaitMs?: number;
};
type Event =
  | { event: 'attempt_started'; id: string; at: string }
  | (ResultRow & { event: 'attempt_finished'; at: string });
type GuardReport = {
  status: string;
  worker_exit_code: number;
  guard_reason: string | null;
  startedAt: string;
  endedAt: string;
  start_available_gib: number;
};
type Sample = {
  elapsed_seconds: number;
  host_available_bytes: number;
  tree_private_bytes: number;
};

const root = path.resolve(__dirname, '..');
const baseline = path.join(
  root,
  'work/laya-validation/parking-provisional-diagnostic-20261023-v1',
);
const read = <T>(file: string): T =>
  JSON.parse(fs.readFileSync(file, 'utf8')) as T;
const hash = (file: string) =>
  createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const record = (file: string) => ({
  path: path.resolve(file),
  sha256: hash(file),
});
const write = (file: string, data: unknown) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', { flag: 'wx' });
};
function requireThat(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
const stamp = () => new Date().toISOString();
function check(records: { path: string; sha256: string }[]) {
  for (const r of records)
    requireThat(hash(r.path) === r.sha256, 'frozen_file_changed');
}

function prepare(workspace: string) {
  requireThat(!fs.existsSync(workspace), 'destination_exists');
  const old = read<{
    files: FileRecord[];
    source_collection: FileRecord;
    annotations: FileRecord[];
    label_policy: FileRecord;
    label_guide: FileRecord;
  }>(path.join(baseline, 'private/prepared.json'));
  check([
    ...old.files,
    old.source_collection,
    ...old.annotations,
    old.label_policy,
    old.label_guide,
  ]);
  const goldFile = path.join(baseline, 'private/gold-provisional.json');
  const inputFile = path.join(baseline, 'public/inputs/development.json');
  requireThat(
    read<{ cases: GoldCase[] }>(goldFile).cases.length === 200,
    'wrong_gold_size',
  );
  const environment = {
    region: process.env.AWS_REGION ?? '',
    modelId: process.env.BEDROCK_MODEL_ID ?? '',
    policyVersion: PARKING_JOINT_VERSION,
    maxTokens: 512,
    temperature: 0,
    maxAttempts: 1,
    concurrency: 1,
    requestTimeoutMs: 120000,
    minimumRequestIntervalMs: 8000,
    maximumRequestsPerMinute: 8,
    strict: false,
    approvedSources: 0,
    harness:
      'production_service_real_bedrock_empty_retrieval_inmemory_persistence',
  };
  requireThat(
    environment.region === 'us-west-2' &&
      environment.modelId === 'us.anthropic.claude-sonnet-4-6',
    'unexpected_model_region',
  );
  const artifacts = [
    'src/knowledge/knowledge.service.ts',
    'src/knowledge/parking-joint-contract.ts',
    'src/knowledge/parking-joint.spec.ts',
    'src/knowledge/rag-answer-contract.ts',
    'src/knowledge/rag-query-guidance.ts',
    'src/knowledge/dto/knowledge-rag-response.dto.ts',
    'src/knowledge/entities/knowledge-answer.entity.ts',
    'src/common/aws/aws-request-control.ts',
    'src/common/aws/aws-attempts.ts',
    'scripts/bedrock-parking-diagnostic.ts',
    'scripts/bedrock-parking-pacing.ts',
    'package-lock.json',
    'work/laya-validation/bedrock-command-guard.py',
    'scripts/laya_blind_runner.py',
  ].map((p) => record(path.join(root, p)));
  fs.mkdirSync(path.join(workspace, 'public'), { recursive: true });
  fs.mkdirSync(path.join(workspace, 'private'));
  fs.copyFileSync(inputFile, path.join(workspace, 'public/inputs.json'));
  fs.copyFileSync(
    goldFile,
    path.join(workspace, 'private/gold-provisional.json'),
  );
  const price = {
    inputUsdPerMillion: 3,
    outputUsdPerMillion: 15,
    kind: 'public_reference_rate_estimate_not_invoice',
    source:
      'https://aws.amazon.com/blogs/database/automate-oracle-pl-sql-to-postgresql-migration-with-amazon-bedrock-and-strands-agents/',
    checkedAt: stamp(),
    excludes: [
      'account_discount',
      'tax',
      'retrieval_embedding',
      'database',
      'hosting',
    ],
    maxReferenceEstimateUsd: 5,
  };
  const freeze = {
    createdAt: stamp(),
    environment,
    artifacts,
    gold: record(goldFile),
    input: record(inputFile),
    annotations: old.annotations,
    collection: old.source_collection,
    price,
    humanIndependentGold: false,
    humanPrivacyApproved: 0,
    finalAdoptionEligible: false,
  };
  write(path.join(workspace, 'private/freeze.json'), freeze);
  write(path.join(workspace, 'public/ticket.json'), {
    environment,
    artifacts,
    price,
    input: record(path.join(workspace, 'public/inputs.json')),
    freezeSha256: hash(path.join(workspace, 'private/freeze.json')),
    finalAdoptionEligible: false,
    humanIndependentGold: false,
  });
  console.log(
    JSON.stringify({
      status: 'PREPARED',
      cases: 200,
      environment,
      freezeSha256: hash(path.join(workspace, 'private/freeze.json')),
    }),
  );
}

async function run(workspace: string) {
  const ticket = read<Ticket>(path.join(workspace, 'public/ticket.json'));
  requireThat(
    ticket.finalAdoptionEligible === false &&
      ticket.humanIndependentGold === false,
    'wrong_scope',
  );
  check([...ticket.artifacts, ticket.input]);
  const cases = read<{ cases: InputCase[] }>(ticket.input.path).cases;
  requireThat(
    cases.length === 200 && new Set(cases.map((c) => c.id)).size === 200,
    'wrong_input_size',
  );
  requireThat(
    cases.every((c) => Object.keys(c).sort().join(',') === 'id,query'),
    'labels_in_public_input',
  );
  const folder = path.join(workspace, 'runs');
  requireThat(!fs.existsSync(folder), 'runs_exist_no_automatic_resend');
  fs.mkdirSync(folder);
  const journal = path.join(folder, 'events.jsonl');
  fs.writeFileSync(journal, '', { flag: 'wx' });
  const event = (value: unknown) =>
    fs.appendFileSync(journal, JSON.stringify(value) + '\n');
  const config = {
    get: (key: string) =>
      (
        ({
          AWS_REGION: ticket.environment.region,
          BEDROCK_MODEL_ID: ticket.environment.modelId,
          AWS_REQUEST_TIMEOUT_MS: String(ticket.environment.requestTimeoutMs),
        }) as Record<string, string>
      )[key],
  };
  let logData:
    | { execution: { inquiryClassification?: ParkingJointClassification } }
    | undefined;
  const getLogData = ():
    | { execution: { inquiryClassification?: ParkingJointClassification } }
    | undefined => logData;
  let jevCalls = 0;
  const forbidden = () => {
    jevCalls++;
    throw new Error('unexpected_jev_call');
  };
  const service = new KnowledgeService(
    config as unknown as ConfigService,
    {
      knowledgeQueryLog: {
        create: (input: { data: typeof logData }) => {
          logData = input.data;
          return Promise.resolve({});
        },
      },
    } as never,
    {} as never,
    {} as never,
    {} as never,
    {
      getDefaultEmbeddingModelId: () => 'not_invoked_empty_retrieval',
    } as never,
    undefined,
    { classifyInquiry: forbidden, evaluateRag: forbidden } as never,
  );
  // No approved parking FAQ or tenant is supplied. Never fabricate knowledge or
  // borrow another application's data. This is an isolated service/provider harness.
  Object.defineProperty(service, 'findMatches', {
    value: () => Promise.resolve([]),
  });
  const client = Object.getOwnPropertyDescriptor(
    service,
    'parkingBedrockClient',
  )?.value as BedrockRuntimeClient;
  requireThat((await client.config.maxAttempts()) === 1, 'sdk_retry_enabled');
  let calls = 0;
  let provider: ConverseCommandOutput | undefined;
  const getProvider = (): ConverseCommandOutput | undefined => provider;
  Object.defineProperty(service, 'parkingBedrockClient', {
    value: {
      send: async (
        command: ConverseCommand,
        options: { abortSignal?: AbortSignal },
      ) => {
        calls++;
        requireThat(calls === 1, 'more_than_one_generation_call');
        provider = await client.send(command, options);
        return provider;
      },
    },
  });
  Object.defineProperty(service, 'bedrockClient', {
    value: {
      send: () => {
        throw new Error('unexpected_legacy_call');
      },
    },
  });
  let totalEstimate = 0;
  let completed = true;
  const startedAt = stamp();
  const requestStarts: number[] = [];
  try {
    for (const [i, c] of cases.entries()) {
      requireThat(
        totalEstimate < ticket.price.maxReferenceEstimateUsd,
        'reference_budget_limit',
      );
      calls = 0;
      provider = undefined;
      logData = undefined;
      const scheduledWaitMs = parkingDiagnosticDelay(
        requestStarts,
        performance.now(),
        ticket.environment.minimumRequestIntervalMs,
        ticket.environment.maximumRequestsPerMinute,
      );
      if (scheduledWaitMs > 0)
        await new Promise((resolve) => setTimeout(resolve, scheduledWaitMs));
      requestStarts.push(performance.now());
      event({ event: 'attempt_started', id: c.id, at: stamp() });
      const start = performance.now();
      let row: ResultRow;
      try {
        const response = await service.createRagResponse(
          {
            query: c.query,
            inquiryMode: 'parking_joint_v1',
            strict: false,
            maxTokens: ticket.environment.maxTokens,
            temperature: ticket.environment.temperature,
          },
          'parking-inquiry-service-draft',
          randomUUID(),
        );
        requireThat(
          getLogData()?.execution.inquiryClassification?.category ===
            response.inquiryClassification?.category,
          'log_response_mismatch',
        );
        row = {
          id: c.id,
          classification: response.inquiryClassification,
          answerStatus: response.answerStatus,
          answerable: response.answerable,
          answer: response.answer,
          sourceCount: response.sources?.length ?? 0,
          usage: response.usage ?? null,
          sdk: response.sdk ?? null,
          stopReason: response.stopReason,
          converseCalls: calls,
          outcome: 'ok',
          ms: performance.now() - start,
        };
      } catch (error) {
        row = {
          id: c.id,
          classification: null,
          answerable: false,
          answerStatus: 'request_failed',
          usage: getProvider()?.usage ?? null,
          converseCalls: calls,
          outcome: 'request_failed',
          errorName: error instanceof Error ? error.name : 'Error',
          requestErrorMessage:
            error instanceof Error ? error.message.slice(0, 1000) : undefined,
          ms: performance.now() - start,
        };
      }
      const inputTokens = row.usage?.inputTokens;
      row.scheduledWaitMs = scheduledWaitMs;
      const outputTokens = row.usage?.outputTokens;
      const output = getProvider()
        ?.output?.message?.content?.map((block) => block.text ?? '')
        .join('\n');
      row.providerOutputSha256 =
        output === undefined
          ? null
          : createHash('sha256').update(output).digest('hex');
      row.referenceEstimateUsd =
        typeof inputTokens === 'number' && typeof outputTokens === 'number'
          ? (inputTokens * ticket.price.inputUsdPerMillion +
              outputTokens * ticket.price.outputUsdPerMillion) /
            1e6
          : null;
      totalEstimate += row.referenceEstimateUsd ?? 0;
      event({ event: 'attempt_finished', ...row, at: stamp() });
      if ((i + 1) % 10 === 0)
        console.log(
          JSON.stringify({
            processed: i + 1,
            total: 200,
            referenceEstimateUsd: totalEstimate,
          }),
        );
      if (
        [
          'AccessDeniedException',
          'ValidationException',
          'ResourceNotFoundException',
          'UnrecognizedClientException',
          'ThrottlingException',
        ].includes(row.errorName ?? '')
      ) {
        completed = false;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  } finally {
    client.destroy();
  }
  write(path.join(folder, 'execution.json'), {
    completed,
    startedAt,
    endedAt: stamp(),
    jevCalls,
    referenceEstimateUsd: totalEstimate,
    freezeSha256: ticket.freezeSha256,
    environment: ticket.environment,
    humanIndependentGold: false,
    finalAdoptionEligible: false,
  });
  console.log(
    JSON.stringify({
      status: completed ? 'EXECUTED_AWAITING_AUDIT' : 'INCOMPLETE',
      jevCalls,
      referenceEstimateUsd: totalEstimate,
    }),
  );
  if (!completed) process.exitCode = 2;
}

function audit(workspace: string, guardPrefix: string) {
  const freeze = read<Frozen>(path.join(workspace, 'private/freeze.json'));
  check([
    ...freeze.artifacts,
    freeze.gold,
    freeze.input,
    freeze.collection,
    ...freeze.annotations,
  ]);
  requireThat(
    hash(path.join(workspace, 'private/gold-provisional.json')) ===
      freeze.gold.sha256,
    'gold_changed',
  );
  requireThat(
    hash(path.join(workspace, 'public/inputs.json')) === freeze.input.sha256,
    'input_changed',
  );
  const execution = read<{
    completed: boolean;
    jevCalls: number;
    freezeSha256: string;
    startedAt: string;
    endedAt: string;
  }>(path.join(workspace, 'runs/execution.json'));
  requireThat(
    execution.completed && execution.jevCalls === 0,
    'execution_incomplete',
  );
  requireThat(
    execution.freezeSha256 ===
      hash(path.join(workspace, 'private/freeze.json')),
    'freeze_mismatch',
  );
  const events = fs
    .readFileSync(path.join(workspace, 'runs/events.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Event);
  const results = events.filter(
    (row): row is ResultRow & { event: 'attempt_finished'; at: string } =>
      row.event === 'attempt_finished',
  );
  const cases = read<{ cases: GoldCase[] }>(
    path.join(workspace, 'private/gold-provisional.json'),
  ).cases;
  requireThat(
    events.filter((row) => row.event === 'attempt_started').length === 200 &&
      results.length === 200,
    'wrong_attempt_count',
  );
  const indexed = new Map(results.map((row) => [row.id, row]));
  requireThat(
    indexed.size === 200 && cases.every((c) => indexed.has(c.id)),
    'ids_missing_duplicate',
  );
  const guard = read<GuardReport>(guardPrefix + '.json');
  requireThat(
    guard.status === 'COMPLETED' &&
      guard.worker_exit_code === 0 &&
      !guard.guard_reason,
    'memory_guard_incomplete',
  );
  requireThat(
    Date.parse(guard.startedAt) <= Date.parse(execution.startedAt) &&
      Date.parse(execution.endedAt) <= Date.parse(guard.endedAt),
    'execution_outside_guard_window',
  );
  const samples = fs
    .readFileSync(guardPrefix + '.memory.jsonl', 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Sample);
  requireThat(
    guard.start_available_gib >= 5 &&
      samples.every(
        (s) =>
          s.host_available_bytes >= 3 * 2 ** 30 &&
          s.tree_private_bytes <= 6 * 2 ** 30,
      ),
    'memory_threshold_violation',
  );
  requireThat(
    samples.every(
      (s, i) =>
        !i ||
        (s.elapsed_seconds - samples[i - 1].elapsed_seconds > 0 &&
          s.elapsed_seconds - samples[i - 1].elapsed_seconds <= 0.5),
    ),
    'monitor_gap',
  );
  const getResult = (id: string) => {
    const row = indexed.get(id);
    requireThat(row, 'missing_id');
    return row;
  };
  const metrics = (subset: GoldCase[]) => {
    let correct = 0,
      A = 0,
      W = 0;
    for (const c of subset) {
      const r = getResult(c.id);
      const predicted = r.classification?.category;
      correct += Number(predicted === c.expected);
      const accepted =
        r.classification?.status === 'classified' &&
        !r.classification.reviewRequired &&
        predicted !== 'other';
      A += Number(accepted);
      W += Number(accepted && predicted !== c.expected);
    }
    return {
      N: subset.length,
      correct,
      accuracy: correct / subset.length,
      A,
      W,
      B: subset.length - A,
      autoRate: A / subset.length,
      autoErrorRate: A ? W / A : null,
      holdRate: (subset.length - A) / subset.length,
    };
  };
  const total = (key: 'inputTokens' | 'outputTokens' | 'totalTokens') =>
    results.reduce((n, r) => n + (r.usage?.[key] ?? 0), 0);
  const report = {
    status: 'PROVISIONAL_JOINT_DIAGNOSTIC_COMPLETE',
    uniqueCases: 200,
    repeats: 1,
    environment: freeze.environment,
    metrics: metrics(cases),
    clear: metrics(cases.filter((c) => !c.ambiguous)),
    ambiguous: metrics(cases.filter((c) => c.ambiguous)),
    answerHold: results.filter((r) => !r.answerable).length,
    answerAnswered: results.filter((r) => r.answerable).length,
    outputContractFailures: results.filter(
      (r) => r.classification?.status === 'unavailable',
    ).length,
    answerStatuses: Object.fromEntries(
      [...new Set(results.map((r) => r.answerStatus))].map((status) => [
        status,
        results.filter((r) => r.answerStatus === status).length,
      ]),
    ),
    answerQualityEvaluated: false,
    approvedKnowledgeSources: 0,
    byCategory: Object.fromEntries(
      [...new Set(cases.map((c) => c.expected))].map((cat) => [
        cat,
        metrics(cases.filter((c) => c.expected === cat)),
      ]),
    ),
    usage: {
      inputTokens: total('inputTokens'),
      outputTokens: total('outputTokens'),
      totalTokens: total('totalTokens'),
    },
    cost: {
      kind: freeze.price.kind,
      referenceEstimateUsd: results.reduce(
        (s, r) => s + (r.referenceEstimateUsd ?? 0),
        0,
      ),
      missingUsageRequests: results.filter(
        (r) => r.referenceEstimateUsd == null,
      ).length,
      rates: freeze.price,
    },
    errors: cases
      .filter((c) => getResult(c.id).classification?.category !== c.expected)
      .map((c) => ({
        id: c.id,
        expected: c.expected,
        predicted: getResult(c.id).classification?.category ?? null,
        reviewRequired: getResult(c.id).classification?.reviewRequired ?? true,
        ambiguous: c.ambiguous,
      })),
    requestFailures: results.filter((r) => r.outcome !== 'ok').length,
    converseCalls: results.reduce((s, r) => s + r.converseCalls, 0),
    sdkAttempts: results.reduce((s, r) => s + (r.sdk?.attempts ?? 0), 0),
    jevCalls: 0,
    guard,
    freezeSha256: hash(path.join(workspace, 'private/freeze.json')),
    goldUnchanged: true,
    humanIndependentGold: false,
    humanPrivacyApproved: 0,
    finalEvaluation: 'NOT_EVALUATED',
    finalAdoptionEligible: false,
    createdAt: stamp(),
  };
  requireThat(report.converseCalls === 200, 'not_single_call_per_case');
  write(path.join(workspace, 'diagnostic-report.json'), report);
  console.log(
    JSON.stringify(
      { ...report, errors: undefined, byCategory: undefined },
      null,
      2,
    ),
  );
}

async function main() {
  const [command, directory, guard] = process.argv.slice(2);
  const workspace = path.resolve(directory);
  if (command === 'prepare') prepare(workspace);
  else if (command === 'run') await run(workspace);
  else if (command === 'audit') audit(workspace, path.resolve(guard));
  else throw new Error('unknown_command');
}
main().catch((error) => {
  console.error(
    JSON.stringify({
      status: 'WAIT',
      errorName: error instanceof Error ? error.name : 'Error',
      reason: error instanceof Error ? error.message.slice(0, 100) : 'unknown',
    }),
  );
  process.exitCode = 2;
});
