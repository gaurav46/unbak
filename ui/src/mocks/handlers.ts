/**
 * MSW handlers that mirror the control-plane API: the same paths (built from `API_BASE` and the
 * generated route types), the same `Authorization: Bearer` auth, the same role checks and the
 * same `{ error: { code, message } }` envelope as `crates/unbak-server/src/api.rs`.
 */
import { http, HttpResponse, type HttpHandler } from 'msw';
import {
  API_BASE,
  type ApiRoute,
  type MethodOf,
  type Operation,
  type SuccessBody,
} from '../api/client';
import type {
  AbortRunRequest,
  ApprovalDecisionRequest,
  ComplianceReport,
  CreateConnectionRequest,
  CreatePipelineRequest,
  CreatePolicyRequest,
  CreatePolicyVersionRequest,
  CreateSinkRequest,
  LoginRequest,
  ReviewClassificationRequest,
  Role,
  Run,
  RunPartition,
  StartRunRequest,
  UnmaskSampleRequest,
  UserProfile,
} from '../api/types';
import {
  createInitialMockState,
  definitionHash,
  MOCK_ID_KIND,
  nextAuditId,
  nextMockId,
  toProfile,
  validatePolicyDefinition,
  type MockState,
} from './data';

let state: MockState = createInitialMockState();

export function resetMockState(): void {
  state = createInitialMockState();
}

/** Issue a mock bearer token without going through the login form (tests only). */
export function issueMockSession(username: string): { accessToken: string; user: UserProfile } {
  const u = state.users.find((candidate) => candidate.username === username);
  if (!u) throw new Error(`unknown mock user ${username}`);
  const token = `mock-token-${username}-${state.tokens.size + 1}`;
  state.tokens.set(token, u.id);
  return { accessToken: token, user: toProfile(u) };
}

class MockHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const unauthorized = (detail: string) =>
  new MockHttpError(401, 'unauthorized', `authentication failed: ${detail}`);
const forbidden = (detail: string) =>
  new MockHttpError(403, 'forbidden', `access denied: ${detail}`);
const notFound = (resource: string, id: string) =>
  new MockHttpError(404, 'not_found', `${resource} \`${id}\` not found`);
const conflict = (detail: string) => new MockHttpError(409, 'conflict', `conflict: ${detail}`);
const validation = (detail: string) =>
  new MockHttpError(422, 'validation_error', `validation error: ${detail}`);

function requireAnyRole(caller: UserProfile, allowed: Role[]): void {
  if (!allowed.some((role) => caller.roles.includes(role))) {
    throw forbidden(`endpoint requires one of roles [${allowed.join(', ')}]`);
  }
}

interface ResolverContext {
  request: Request;
  url: URL;
  params: Record<string, string>;
  caller: UserProfile;
}

interface RouteOptions {
  /** Endpoints that need no bearer token (login, health). */
  public?: boolean;
  status?: number;
}

function authenticate(request: Request): UserProfile {
  const header = request.headers.get('Authorization');
  if (!header) throw unauthorized('missing Authorization Bearer header');
  if (!header.startsWith('Bearer ')) {
    throw unauthorized('Authorization header must use Bearer scheme');
  }
  const userId = state.tokens.get(header.slice('Bearer '.length));
  const u = state.users.find((candidate) => candidate.id === userId);
  if (!u) throw unauthorized('invalid or expired bearer token');
  return toProfile(u);
}

/** Register a handler for a route the server serves; the result type is the server's. */
function route<R extends ApiRoute, M extends MethodOf<R>>(
  method: M,
  apiRoute: R,
  resolver: (
    ctx: ResolverContext,
  ) => SuccessBody<Operation<R, M>> | Promise<SuccessBody<Operation<R, M>>>,
  options: RouteOptions = {},
): HttpHandler {
  const mswPath = `${API_BASE}${apiRoute.replace(/\{([^}]+)\}/g, ':$1')}`;
  return http[method](mswPath, async ({ request, params }) => {
    try {
      const caller = options.public ? (undefined as unknown as UserProfile) : authenticate(request);
      const body = await resolver({
        request,
        url: new URL(request.url),
        params: params as Record<string, string>,
        caller,
      });
      return HttpResponse.json(body as object, { status: options.status ?? 200 });
    } catch (err) {
      if (err instanceof MockHttpError) {
        return HttpResponse.json(
          { error: { code: err.code, message: err.message } },
          { status: err.status },
        );
      }
      throw err;
    }
  });
}

async function jsonBody<T>(request: Request): Promise<T> {
  try {
    return (await request.json()) as T;
  } catch {
    throw validation('request body must be valid JSON');
  }
}

function findPolicy(id: string) {
  const policy = state.policies.find((p) => p.id === id);
  if (!policy) throw notFound('policy', id);
  return policy;
}

function findVersion(policyId: string, v: number) {
  const pv = state.policyVersions.find((x) => x.policy_id === policyId && x.version === v);
  if (!pv) throw notFound('policy version', `${policyId}@v${v}`);
  return pv;
}

function parseVersion(raw: string | undefined): number {
  const v = Number(raw);
  if (!Number.isInteger(v) || v < 1) throw validation('version must be a positive integer');
  return v;
}

function findRun(id: string): Run {
  const run = state.runs.find((r) => r.id === id);
  if (!run) throw notFound('run', id);
  return run;
}

function decide(
  ctx: ResolverContext,
  decision: 'approved' | 'rejected',
  body: ApprovalDecisionRequest,
) {
  requireAnyRole(ctx.caller, ['approver']);
  const policyId = ctx.params.id ?? '';
  findPolicy(policyId);
  const pv = findVersion(policyId, parseVersion(ctx.params.v));
  if (pv.state !== 'in_review') {
    throw conflict(`policy version v${pv.version} is not in review (state ${pv.state})`);
  }
  if (pv.author_id === ctx.caller.id) {
    throw new MockHttpError(
      403,
      'four_eyes_violation',
      'four-eyes approval required: policy author cannot approve their own policy version',
    );
  }
  const now = new Date().toISOString();
  if (decision === 'approved') {
    for (const other of state.policyVersions) {
      if (other.policy_id === policyId && other.state === 'approved') other.state = 'retired';
    }
  }
  pv.state = decision;
  pv.finalized_at = now;
  const approval = {
    id: nextMockId(MOCK_ID_KIND.approval),
    policy_version_id: pv.id,
    approver_id: ctx.caller.id,
    decision,
    comment: body.comment ?? '',
    created_at: now,
  };
  state.approvals.push(approval);
  return { approval, policy_version: pv };
}

/** Advance a mock run one step per poll, standing in for workers and the commit step. */
function advanceRun(run: Run): void {
  if (run.status === 'planned') {
    run.status = 'running';
    return;
  }
  if (run.status !== 'running') return;
  const next = run.partitions.find((p) => p.status !== 'completed');
  if (next) {
    const rows = 25_000 + run.partitions.indexOf(next) * 1_250;
    next.status = 'completed';
    next.attempts = 1;
    next.write_manifest = {
      partition_id: next.partition_id,
      rows_in: rows,
      rows_out: rows - 40,
      bytes_written: rows * 96,
      artifact_ids: [`part-${next.partition_id}`],
    };
    run.rows_in += rows;
    run.rows_out += rows - 40;
    run.bytes_written += rows * 96;
    return;
  }
  run.status = 'committed';
  run.commit_id = `commit-${run.id.slice(-6)}`;
  run.finished_at = new Date().toISOString();
  const pipeline = state.pipelines.find((p) => p.id === run.pipeline_id);
  const pv = state.policyVersions.find((v) => v.id === run.policy_version_id);
  if (!pipeline || !pv) return;
  const report: ComplianceReport = {
    id: nextMockId(MOCK_ID_KIND.report),
    run_id: run.id,
    policy_version_id: pv.id,
    approver_ids: state.approvals
      .filter((a) => a.policy_version_id === pv.id && a.decision === 'approved')
      .map((a) => a.approver_id),
    column_summary: pv.definition.tables.flatMap((t) =>
      t.columns.map((c) => ({
        table: `${t.schema_name}.${t.table_name}`,
        column: c.column,
        rule: c.action,
        classification: c.classification ?? 'unclassified',
      })),
    ),
    row_rule_hits: Object.fromEntries(
      pv.definition.tables.flatMap((t) =>
        (t.rows ?? []).map((_rule, idx) => [`${t.schema_name}.${t.table_name}#${idx + 1}`, 40]),
      ),
    ),
    key_versions: run.key_versions,
    rows_in: run.rows_in,
    rows_out: run.rows_out,
    leak_scan_passed: true,
    fuzzy_pages_measured: 0,
    snapshot_hash: 'sha256:synthetic-snapshot',
    report_hash: `sha256:${definitionHash(pv.definition).slice(6)}${run.id.slice(-8)}`,
    created_at: run.finished_at,
  };
  state.reports.push(report);
  for (const t of pv.definition.tables) {
    for (const c of t.columns) {
      state.lineage.push({
        id: nextMockId(MOCK_ID_KIND.lineage),
        run_id: run.id,
        policy_version_id: pv.id,
        source_table: `${t.schema_name}.${t.table_name}`,
        source_column: c.column,
        dest_table: `${t.schema_name.toLowerCase()}_${t.table_name.toLowerCase()}`,
        dest_column: c.column,
        rule: c.action,
        created_at: run.finished_at ?? new Date().toISOString(),
      });
    }
  }
}

function partitionsFor(pipelineId: string, partitionCount: number) {
  const pipeline = state.pipelines.find((p) => p.id === pipelineId);
  if (!pipeline) throw notFound('pipeline', pipelineId);
  const pv = findVersion(pipeline.policy_id, pipeline.policy_version);
  const perTable = Math.max(
    1,
    Math.floor(partitionCount / Math.max(1, pv.definition.tables.length)),
  );
  return {
    pipeline,
    pv,
    specs: pv.definition.tables.flatMap((t) =>
      Array.from({ length: perTable }, (_, i) => ({
        schema: t.schema_name,
        table: t.table_name,
        partitionId: `${t.schema_name}.${t.table_name}#${i}`,
      })),
    ),
  };
}

export const handlers: HttpHandler[] = [
  // --- auth -----------------------------------------------------------------------------------
  route(
    'post',
    '/auth/login',
    async ({ request }) => {
      const body = await jsonBody<LoginRequest>(request);
      const u = state.users.find((c) => c.username === body.username);
      if (!u || u.password !== body.password) throw unauthorized('invalid username or password');
      const token = `mock-token-${u.username}-${state.tokens.size + 1}`;
      state.tokens.set(token, u.id);
      return {
        access_token: token,
        token_type: 'Bearer',
        expires_at: new Date(Date.now() + 12 * 3600 * 1000).toISOString(),
        user: toProfile(u),
      };
    },
    { public: true },
  ),
  route('get', '/auth/me', ({ caller }) => caller),

  // --- connections, sinks, snapshots, catalog -------------------------------------------------
  route('get', '/connections', () => state.connections),
  route(
    'post',
    '/connections',
    async ({ request, caller }) => {
      requireAnyRole(caller, ['operator', 'admin']);
      const body = await jsonBody<CreateConnectionRequest>(request);
      if (!body.name?.trim() || !body.kind?.trim()) {
        throw validation('connection name and kind must be non-empty');
      }
      const created = {
        id: nextMockId(MOCK_ID_KIND.connection),
        name: body.name,
        kind: body.kind,
        config: body.config ?? {},
        secret_id: body.secret_id ?? null,
        created_by: caller.id,
        created_at: new Date().toISOString(),
      };
      state.connections.push(created);
      return created;
    },
    { status: 201 },
  ),
  route('get', '/sinks', () => state.sinks),
  route(
    'post',
    '/sinks',
    async ({ request, caller }) => {
      requireAnyRole(caller, ['operator', 'admin']);
      const body = await jsonBody<CreateSinkRequest>(request);
      if (!body.name?.trim() || !body.kind?.trim()) {
        throw validation('sink name and kind must be non-empty');
      }
      if (body.object_store_url && !/^(s3|gs|az|abfss|file):\/\//.test(body.object_store_url)) {
        throw validation('object store URL must use s3://, gs://, az://, abfss:// or file://');
      }
      const created = {
        id: nextMockId(MOCK_ID_KIND.sink),
        name: body.name,
        kind: body.kind,
        config: body.config ?? {},
        object_store_url: body.object_store_url ?? null,
        secret_id: body.secret_id ?? null,
        created_by: caller.id,
        created_at: new Date().toISOString(),
      };
      state.sinks.push(created);
      return created;
    },
    { status: 201 },
  ),
  route('get', '/connections/{id}/snapshots', ({ params }) => {
    const id = params.id ?? '';
    if (!state.connections.some((c) => c.id === id)) throw notFound('connection', id);
    return state.snapshots.filter((s) => s.connection_id === id);
  }),
  route('get', '/snapshots/{id}/catalog', ({ params }) => {
    const id = params.id ?? '';
    const snapshot = state.snapshots.find((s) => s.id === id);
    const catalog = state.catalogs.get(id);
    if (!snapshot || !catalog) throw notFound('snapshot', id);
    return { snapshot, tables: catalog.tables };
  }),

  // --- classifications ------------------------------------------------------------------------
  route('get', '/snapshots/{id}/classifications', ({ params, caller }) => {
    const id = params.id ?? '';
    if (!state.snapshots.some((s) => s.id === id)) throw notFound('snapshot', id);
    // Viewers never see sample values, even masked ones (as on the server).
    const includeSamples = ['data_steward', 'approver', 'admin'].some((r) =>
      caller.roles.includes(r as Role),
    );
    return state.suggestions
      .filter((s) => s.snapshot_id === id)
      .map((s) => (includeSamples ? s : { ...s, masked_samples: [] }));
  }),
  route('post', '/classifications/{id}/review', async ({ request, params, caller }) => {
    requireAnyRole(caller, ['data_steward', 'approver', 'admin']);
    const body = await jsonBody<ReviewClassificationRequest>(request);
    const suggestion = state.suggestions.find((s) => s.id === params.id);
    if (!suggestion) throw notFound('classification suggestion', params.id ?? '');
    if (body.decision === 'override' && !body.label) {
      throw validation('override decision requires a label');
    }
    const label = body.decision === 'override' ? body.label! : suggestion.suggested_label;
    const record = {
      id: nextMockId(MOCK_ID_KIND.classification),
      column_id: suggestion.column_id,
      suggestion_id: suggestion.id,
      label,
      rationale: body.rationale ?? null,
      reviewed_by: caller.id,
      version: 1,
      created_at: new Date().toISOString(),
    };
    suggestion.status =
      body.decision === 'accept'
        ? 'accepted'
        : body.decision === 'reject'
          ? 'rejected'
          : 'overridden';
    if (body.decision !== 'reject') {
      suggestion.approved_classification = record;
      const column = state.catalogs
        .get(suggestion.snapshot_id)
        ?.tables.flatMap((t) => t.columns)
        .find((c) => c.id === suggestion.column_id);
      if (column) column.classification_label = label;
    }
    return record;
  }),
  route('post', '/samples/{id}/unmask', async ({ request, params, caller }) => {
    requireAnyRole(caller, ['approver']);
    const body = await jsonBody<UnmaskSampleRequest>(request);
    if (!body.reason?.trim()) throw validation('unmasking samples requires a non-empty reason');
    const samples = state.unmaskedSamples.get(params.id ?? '');
    if (!samples) throw notFound('sample', params.id ?? '');
    return {
      sample_id: params.id ?? '',
      unmasked_samples: [...samples],
      audit_entry_id: nextAuditId(state),
      accessed_at: new Date().toISOString(),
    };
  }),

  // --- policies -------------------------------------------------------------------------------
  route('get', '/policies', () => state.policies),
  route(
    'post',
    '/policies',
    async ({ request, caller }) => {
      requireAnyRole(caller, ['data_steward', 'admin']);
      const body = await jsonBody<CreatePolicyRequest>(request);
      if (!body.name?.trim()) throw validation('policy name must be non-empty');
      if (state.policies.some((p) => p.name === body.name)) {
        throw conflict(`policy named \`${body.name}\` already exists`);
      }
      if (!state.connections.some((c) => c.id === body.connection_id)) {
        throw notFound('connection', body.connection_id);
      }
      if (!state.sinks.some((s) => s.id === body.sink_id)) throw notFound('sink', body.sink_id);
      const created = {
        id: nextMockId(MOCK_ID_KIND.policy),
        name: body.name,
        description: body.description ?? '',
        environment: body.environment,
        target_mode: body.target_mode,
        connection_id: body.connection_id,
        sink_id: body.sink_id,
        latest_version: 0,
        created_by: caller.id,
        created_at: new Date().toISOString(),
      };
      state.policies.push(created);
      return created;
    },
    { status: 201 },
  ),
  route(
    'post',
    '/policies/{id}/versions',
    async ({ request, params, caller }) => {
      requireAnyRole(caller, ['data_steward', 'admin']);
      const body = await jsonBody<CreatePolicyVersionRequest>(request);
      const policy = findPolicy(params.id ?? '');
      const problem = validatePolicyDefinition(policy.environment, body.definition);
      if (problem) throw validation(problem);
      policy.latest_version += 1;
      const created = {
        id: nextMockId(MOCK_ID_KIND.policyVersion),
        policy_id: policy.id,
        version: policy.latest_version,
        definition: body.definition,
        definition_hash: definitionHash(body.definition),
        state: 'draft' as const,
        author_id: caller.id,
        created_at: new Date().toISOString(),
        submitted_at: null,
        finalized_at: null,
      };
      state.policyVersions.push(created);
      return created;
    },
    { status: 201 },
  ),
  route('post', '/policies/{id}/versions/{v}/submit', ({ params, caller }) => {
    requireAnyRole(caller, ['data_steward', 'admin']);
    findPolicy(params.id ?? '');
    const v = parseVersion(params.v);
    const pv = findVersion(params.id ?? '', v);
    if (pv.state !== 'draft') {
      throw conflict(`policy version v${v} cannot be submitted from state ${pv.state}`);
    }
    pv.state = 'in_review';
    pv.submitted_at = new Date().toISOString();
    return pv;
  }),
  route('post', '/policies/{id}/versions/{v}/approve', async (ctx) =>
    decide(ctx, 'approved', await jsonBody<ApprovalDecisionRequest>(ctx.request)),
  ),
  route('post', '/policies/{id}/versions/{v}/reject', async (ctx) =>
    decide(ctx, 'rejected', await jsonBody<ApprovalDecisionRequest>(ctx.request)),
  ),
  route('get', '/policies/{id}/export', ({ params, url }) => {
    const policy = findPolicy(params.id ?? '');
    const raw = url.searchParams.get('version');
    const v =
      raw !== null
        ? parseVersion(raw)
        : Math.max(
            0,
            ...state.policyVersions
              .filter((x) => x.policy_id === policy.id && x.state === 'approved')
              .map((x) => x.version),
          ) || policy.latest_version;
    const pv = findVersion(policy.id, v);
    return {
      export_version: '1',
      policy,
      version: pv,
      approvals: state.approvals.filter((a) => a.policy_version_id === pv.id),
    };
  }),

  // --- pipelines and runs ---------------------------------------------------------------------
  route('get', '/pipelines', () => state.pipelines),
  route(
    'post',
    '/pipelines',
    async ({ request, caller }) => {
      requireAnyRole(caller, ['operator', 'admin']);
      const body = await jsonBody<CreatePipelineRequest>(request);
      if (!body.name?.trim()) throw validation('pipeline name must be non-empty');
      findPolicy(body.policy_id);
      const pv = findVersion(body.policy_id, body.policy_version);
      if (pv.state !== 'approved') {
        throw validation(
          `pipeline must reference an approved policy version (v${pv.version} is ${pv.state})`,
        );
      }
      const created = {
        id: nextMockId(MOCK_ID_KIND.pipeline),
        name: body.name,
        connection_id: body.connection_id,
        policy_id: body.policy_id,
        policy_version: body.policy_version,
        sink_id: body.sink_id,
        target_mode: body.target_mode,
        schedule_cron: body.schedule_cron ?? null,
        created_by: caller.id,
        created_at: new Date().toISOString(),
      };
      state.pipelines.push(created);
      return created;
    },
    { status: 201 },
  ),
  route('post', '/pipelines/{id}/dry-run', ({ params, caller }) => {
    requireAnyRole(caller, ['data_steward', 'operator', 'admin']);
    const { pipeline, pv, specs } = partitionsFor(params.id ?? '', 4);
    const warnings =
      pv.state === 'approved' ? [] : [`policy version v${pv.version} is ${pv.state}, not approved`];
    return {
      pipeline_id: pipeline.id,
      read_mode: 'selective' as const,
      partition_count: specs.length,
      partition_ids: specs.map((s) => s.partitionId),
      estimated_rows: specs.length * 26_000,
      estimated_bytes: specs.length * 26_000 * 96,
      warnings,
    };
  }),
  route(
    'post',
    '/pipelines/{id}/runs',
    async ({ request, params, caller }) => {
      requireAnyRole(caller, ['operator', 'admin']);
      const body = await jsonBody<StartRunRequest>(request);
      const { pipeline, pv, specs } = partitionsFor(params.id ?? '', body.partition_count ?? 4);
      if (pv.state !== 'approved') {
        throw validation(`run requires an approved policy version (v${pv.version} is ${pv.state})`);
      }
      const runId = nextMockId(MOCK_ID_KIND.run);
      const partitions: RunPartition[] = specs.map((s) => ({
        id: nextMockId(MOCK_ID_KIND.partition),
        run_id: runId,
        partition_id: s.partitionId,
        table_schema: s.schema,
        table_name: s.table,
        spec: {},
        status: 'pending',
        attempts: 0,
        max_attempts: 3,
        lease_owner: null,
        lease_expires_at: null,
        checkpoint: null,
        error_kind: null,
        error_detail: null,
        write_manifest: null,
      }));
      const keyNames = new Set(
        pv.definition.tables.flatMap((t) => t.columns.map((c) => c.key_name).filter(Boolean)),
      );
      const run: Run = {
        id: runId,
        pipeline_id: pipeline.id,
        policy_version_id: pv.id,
        snapshot_id: body.snapshot_id ?? null,
        status: 'planned',
        read_mode: 'selective',
        partitions,
        rows_in: 0,
        rows_out: 0,
        bytes_written: 0,
        key_versions: Object.fromEntries([...keyNames].map((k) => [k as string, 3])),
        triggered_by: caller.id,
        started_at: new Date().toISOString(),
        finished_at: null,
        commit_id: null,
        stage_id: `stage-${runId.slice(-6)}`,
      };
      state.runs.push(run);
      return run;
    },
    { status: 201 },
  ),
  route('get', '/runs/{id}', ({ params }) => {
    const run = findRun(params.id ?? '');
    advanceRun(run);
    return run;
  }),
  route('post', '/runs/{id}/abort', async ({ request, params, caller }) => {
    requireAnyRole(caller, ['operator', 'admin']);
    const body = await jsonBody<AbortRunRequest>(request);
    if (!body.reason?.trim()) throw validation('aborting a run requires a reason');
    const run = findRun(params.id ?? '');
    if (run.status === 'committed' || run.status === 'aborted') {
      throw conflict(`run cannot be aborted from status ${run.status}`);
    }
    run.status = 'aborted';
    run.finished_at = new Date().toISOString();
    return run;
  }),
  route('get', '/runs/{id}/compliance-report', ({ params }) => {
    const report = state.reports.find((r) => r.run_id === params.id);
    if (!report) throw notFound('compliance report', params.id ?? '');
    return report;
  }),
  route('get', '/runs/{id}/lineage', ({ params }) => {
    findRun(params.id ?? '');
    return state.lineage.filter((e) => e.run_id === params.id);
  }),
];
