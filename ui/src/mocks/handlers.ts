import { http, HttpResponse } from 'msw';
import type {
  ApprovalDecisionRequest,
  ApprovalItem,
  BulkReviewRequest,
  CreateConnectionRequest,
  CreateSinkRequest,
  MaskedPreviewRequest,
  PipelineRun,
  PolicySummary,
  Role,
  UnmaskSampleRequest,
  UpdatePolicyVersionRequest,
} from '../api/types';
import {
  buildDryRunPlan,
  createInitialMockState,
  SERVER_ONLY_UNMASKED_SAMPLES,
  validatePolicyVersionServerSide,
  type MockState,
} from './data';

let state: MockState = createInitialMockState();

export function resetMockState(): void {
  state = createInitialMockState();
}

export function getMockAuditEvents() {
  return [...state.auditEvents];
}

function getCallerFromRequest(request: Request): { role: Role; username: string } {
  const roleHeader = (request.headers.get('X-Unbak-Role') ?? 'DataSteward') as Role;
  const userHeader = request.headers.get('X-Unbak-User') ?? 'alex.steward';
  return { role: roleHeader, username: userHeader };
}

function evaluateApprovalPermissions(
  item: ApprovalItem,
  role: Role,
  username: string,
): ApprovalItem {
  if (item.state !== 'in_review') {
    return {
      ...item,
      can_approve: false,
      four_eyes_block_reason: `Version is already ${item.state}.`,
    };
  }
  if (role !== 'Approver') {
    return {
      ...item,
      can_approve: false,
      four_eyes_block_reason: `Requires Approver role (current role: ${role}).`,
    };
  }
  if (item.author === username) {
    return {
      ...item,
      can_approve: false,
      four_eyes_block_reason: `Four-eyes violation: author (${item.author}) cannot approve their own policy version.`,
    };
  }
  return {
    ...item,
    can_approve: true,
    four_eyes_block_reason: null,
  };
}

export const handlers = [
  http.get('/api/v1/auth/me', ({ request }) => {
    const { role, username } = getCallerFromRequest(request);
    return HttpResponse.json({
      id: `usr-${role.toLowerCase()}`,
      username,
      display_name: username,
      role,
    });
  }),

  http.get('/api/v1/connections', () => HttpResponse.json(state.connections)),

  http.post('/api/v1/connections', async ({ request }) => {
    const body = (await request.json()) as CreateConnectionRequest;
    const created = {
      id: `conn-${state.connections.length + 1}`,
      name: body.name,
      kind: body.kind,
      uri: body.uri,
      region: body.region,
      status: 'healthy' as const,
      secret_ref: body.secret_ref || 'sec-auto-ref',
      created_at: new Date().toISOString(),
      snapshot_count: 0,
    };
    state.connections = [created, ...state.connections];
    return HttpResponse.json(created, { status: 201 });
  }),

  http.get('/api/v1/sinks', () => HttpResponse.json(state.sinks)),

  http.post('/api/v1/sinks', async ({ request }) => {
    const body = (await request.json()) as CreateSinkRequest;
    const created = {
      id: `sink-${state.sinks.length + 1}`,
      name: body.name,
      kind: body.kind,
      endpoint: body.endpoint,
      default_namespace: body.default_namespace,
      status: 'healthy' as const,
      created_at: new Date().toISOString(),
    };
    state.sinks = [created, ...state.sinks];
    return HttpResponse.json(created, { status: 201 });
  }),

  http.get('/api/v1/snapshots', () => HttpResponse.json(state.snapshots)),

  http.get('/api/v1/snapshots/:snapshotId/catalog/tables', ({ params }) => {
    const snapshotId = String(params.snapshotId);
    const tables =
      state.tablesBySnapshot[snapshotId] ?? state.tablesBySnapshot['snap-clin-full-01'] ?? [];
    return HttpResponse.json(tables);
  }),

  http.get('/api/v1/snapshots/:snapshotId/catalog/tables/:tableId/columns', ({ params }) => {
    const tableId = String(params.tableId);
    const columns = state.columnsByTable[tableId] ?? [];
    return HttpResponse.json(columns);
  }),

  http.get('/api/v1/classifications/suggestions', () => HttpResponse.json(state.suggestions)),

  http.post('/api/v1/classifications/suggestions/bulk-review', async ({ request }) => {
    const { username } = getCallerFromRequest(request);
    const body = (await request.json()) as BulkReviewRequest;
    const idSet = new Set(body.suggestion_ids);
    const now = new Date().toISOString();
    let updatedCount = 0;

    state.suggestions = state.suggestions.map((sug) => {
      if (!idSet.has(sug.id)) {
        return sug;
      }
      updatedCount += 1;
      return {
        ...sug,
        status: body.decision === 'accept' ? 'accepted' : 'rejected',
        suggested_label: body.override_label ?? sug.suggested_label,
        reviewed_by: username,
        reviewed_at: now,
      };
    });

    return HttpResponse.json({
      updated_count: updatedCount,
      suggestions: state.suggestions,
    });
  }),

  http.post(
    '/api/v1/classifications/suggestions/:suggestionId/unmask',
    async ({ params, request }) => {
      const { role, username } = getCallerFromRequest(request);
      const suggestionId = String(params.suggestionId);

      if (role !== 'Approver') {
        return HttpResponse.json(
          {
            code: 'FORBIDDEN_UNMASK',
            message: `Audited unmask requires Approver role (caller has ${role}).`,
          },
          { status: 403 },
        );
      }

      const body = (await request.json()) as UnmaskSampleRequest;
      if (!body.reason.trim()) {
        return HttpResponse.json(
          {
            code: 'UNMASK_REASON_REQUIRED',
            message: 'An audit justification reason is required to unmask samples.',
          },
          { status: 422 },
        );
      }

      const unmasked = SERVER_ONLY_UNMASKED_SAMPLES[suggestionId] ?? ['<no synthetic samples>'];
      const auditEventId = `aud-unmask-${String(state.auditEvents.length + 1).padStart(4, '0')}`;
      const timestamp = new Date().toISOString();

      state.auditEvents.push({
        id: auditEventId,
        suggestionId,
        actor: username,
        reason: body.reason.trim(),
        timestamp,
      });

      return HttpResponse.json({
        suggestion_id: suggestionId,
        audit_event_id: auditEventId,
        unmasked_samples: unmasked,
        expires_at: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
        audited_by: username,
      });
    },
  ),

  http.get('/api/v1/policies', () => {
    const summaries: PolicySummary[] = Object.values(state.policyVersions).map((pv) => ({
      id: pv.policy_id,
      name: pv.policy_name,
      latest_version_id: pv.id,
      latest_version_number: pv.version_number,
      state: pv.state,
      environment_tag: pv.environment_tag,
      author: pv.author,
      updated_at: pv.created_at,
    }));
    return HttpResponse.json(summaries);
  }),

  http.get('/api/v1/policies/:policyId/versions/:versionId', ({ params }) => {
    const key = `${String(params.policyId)}:${String(params.versionId)}`;
    const policy = state.policyVersions[key];
    if (!policy) {
      return HttpResponse.json(
        { code: 'NOT_FOUND', message: 'Policy version not found.' },
        { status: 404 },
      );
    }
    return HttpResponse.json(policy);
  }),

  http.put('/api/v1/policies/:policyId/versions/:versionId', async ({ params, request }) => {
    const key = `${String(params.policyId)}:${String(params.versionId)}`;
    const existing = state.policyVersions[key];
    if (!existing) {
      return HttpResponse.json(
        { code: 'NOT_FOUND', message: 'Policy version not found.' },
        { status: 404 },
      );
    }
    const body = (await request.json()) as UpdatePolicyVersionRequest;
    const updated = {
      ...existing,
      environment_tag: body.environment_tag,
      target_type_mode: body.target_type_mode,
      tables: body.tables,
      validation_errors: [] as typeof existing.validation_errors,
    };
    updated.validation_errors = validatePolicyVersionServerSide(updated);
    state.policyVersions[key] = updated;
    return HttpResponse.json(updated);
  }),

  http.post('/api/v1/policies/:policyId/versions/:versionId/submit', ({ params }) => {
    const key = `${String(params.policyId)}:${String(params.versionId)}`;
    const existing = state.policyVersions[key];
    if (!existing) {
      return HttpResponse.json(
        { code: 'NOT_FOUND', message: 'Policy version not found.' },
        { status: 404 },
      );
    }
    const errors = validatePolicyVersionServerSide(existing);
    if (errors.length > 0) {
      return HttpResponse.json(
        {
          code: 'POLICY_VALIDATION_FAILED',
          message: errors[0]?.message ?? 'Policy failed server validation.',
        },
        { status: 422 },
      );
    }
    const submitted = { ...existing, state: 'in_review' as const, validation_errors: [] };
    state.policyVersions[key] = submitted;
    return HttpResponse.json(submitted);
  }),

  http.post(
    '/api/v1/policies/:policyId/versions/:versionId/preview',
    async ({ params, request }) => {
      const key = `${String(params.policyId)}:${String(params.versionId)}`;
      const policy = state.policyVersions[key];
      if (!policy) {
        return HttpResponse.json(
          { code: 'NOT_FOUND', message: 'Policy version not found.' },
          { status: 404 },
        );
      }
      const body = (await request.json()) as MaskedPreviewRequest;
      const tableCfg = policy.tables.find(
        (t) =>
          `${t.schema_name}.${t.table_name}` === body.table_name ||
          t.table_name === body.table_name,
      );
      const includedCols = (tableCfg?.columns ?? []).filter((c) => c.included && c.rule !== 'drop');
      const colNames = includedCols.map((c) => c.column_name);

      const previewRows: Array<Record<string, string>> = [0, 1, 2].map((idx) => {
        const row: Record<string, string> = {};
        for (const col of includedCols) {
          switch (col.rule) {
            case 'tokenize':
              row[col.column_name] = `tok_${col.entity_type ?? 'ent'}_${(idx + 1) * 1947}a9`;
              break;
            case 'fake':
              row[col.column_name] =
                ['Synthetic Jordan Lee', 'Synthetic Casey Morgan', 'Synthetic Taylor Kim'][idx] ??
                'Synthetic Name';
              break;
            case 'redact':
              row[col.column_name] = '***-**-****';
              break;
            case 'date_shift':
              row[col.column_name] =
                ['1984-06-11', '1973-01-22', '1991-09-14'][idx] ?? '1980-01-01';
              break;
            case 'generalize':
              row[col.column_name] = ['02100', '10000', '94100'][idx] ?? '00000';
              break;
            case 'null':
              row[col.column_name] = 'NULL';
              break;
            case 'cast':
              row[col.column_name] = `cast_val_${idx + 1}`;
              break;
            default:
              row[col.column_name] =
                col.logical_type === 'Boolean'
                  ? idx % 2 === 0
                    ? 'true'
                    : 'false'
                  : col.logical_type === 'Int64'
                    ? String(104200 + idx * 17)
                    : `syn_${col.column_name}_${idx + 1}`;
          }
        }
        return row;
      });

      return HttpResponse.json({
        table_name: body.table_name,
        columns: colNames,
        rows: previewRows.slice(0, body.limit),
        row_rules_excluded_count: tableCfg?.row_rules.filter((r) => r.kind === 'exclude_when')
          .length
          ? 2
          : 0,
        masked: true,
        worker_id: 'worker-preview-01',
      });
    },
  ),

  http.get('/api/v1/approvals', ({ request }) => {
    const { role, username } = getCallerFromRequest(request);
    const enriched = state.approvals.map((item) =>
      evaluateApprovalPermissions(item, role, username),
    );
    return HttpResponse.json(enriched);
  }),

  http.post(
    '/api/v1/policies/:policyId/versions/:versionId/decisions',
    async ({ params, request }) => {
      const { role, username } = getCallerFromRequest(request);
      const policyId = String(params.policyId);
      const versionId = String(params.versionId);

      const idx = state.approvals.findIndex(
        (a) => a.policy_id === policyId && a.version_id === versionId,
      );
      const existing = state.approvals[idx];
      if (idx === -1 || !existing) {
        return HttpResponse.json(
          { code: 'NOT_FOUND', message: 'Approval item not found.' },
          { status: 404 },
        );
      }

      if (role !== 'Approver') {
        return HttpResponse.json(
          {
            code: 'FORBIDDEN_ROLE',
            message: `Approval decision requires Approver role (caller has ${role}).`,
          },
          { status: 403 },
        );
      }

      if (existing.author === username) {
        return HttpResponse.json(
          {
            code: 'FOUR_EYES_VIOLATION',
            message: `Four-eyes enforcement blocked self-approval by ${username}.`,
          },
          { status: 403 },
        );
      }

      const body = (await request.json()) as ApprovalDecisionRequest;
      const updatedItem: ApprovalItem = {
        ...existing,
        state: body.decision === 'approve' ? 'approved' : 'draft',
        decisions: [
          ...existing.decisions,
          {
            id: `dec-${existing.decisions.length + 1}`,
            reviewer: username,
            decision: body.decision,
            comment: body.comment,
            decided_at: new Date().toISOString(),
          },
        ],
      };

      state.approvals[idx] = updatedItem;
      return HttpResponse.json(evaluateApprovalPermissions(updatedItem, role, username));
    },
  ),

  http.get('/api/v1/pipelines', () => HttpResponse.json(state.pipelines)),

  http.post('/api/v1/pipelines/:pipelineId/dry-run', ({ params }) => {
    const pipelineId = String(params.pipelineId);
    const pipeline = state.pipelines.find((p) => p.id === pipelineId);
    if (!pipeline) {
      return HttpResponse.json(
        { code: 'NOT_FOUND', message: 'Pipeline not found.' },
        { status: 404 },
      );
    }
    return HttpResponse.json(buildDryRunPlan(pipeline));
  }),

  http.post('/api/v1/pipelines/:pipelineId/runs', ({ params }) => {
    const pipelineId = String(params.pipelineId);
    const pipeline = state.pipelines.find((p) => p.id === pipelineId);
    if (!pipeline) {
      return HttpResponse.json(
        { code: 'NOT_FOUND', message: 'Pipeline not found.' },
        { status: 404 },
      );
    }

    const runId = `run-20261206-${String(state.runs.length + 1).padStart(3, '0')}`;
    const reportId = `cr-${runId}`;
    const newRun: PipelineRun = {
      id: runId,
      pipeline_id: pipeline.id,
      pipeline_name: pipeline.name,
      policy_version_label: pipeline.policy_version_label,
      status: 'succeeded',
      started_at: new Date().toISOString(),
      completed_at: new Date().toISOString(),
      read_mode: pipeline.id === 'pipe-prod-iceberg' ? 'Streaming' : 'Selective',
      progress: {
        byte_budget_used_bytes: 0,
        byte_budget_limit_bytes: 2_147_483_648,
        leased_partitions: 0,
        completed_partitions: 42,
        total_partitions: 42,
        rows_per_sec: 171_800,
        rows_read: 51_362_400,
        rows_emitted: 51_349_120,
        active_workers: 0,
      },
      compliance_report_id: reportId,
    };

    const baseReport = state.complianceReports['run-20261205-001'];
    if (baseReport) {
      state.complianceReports[runId] = {
        ...baseReport,
        id: reportId,
        run_id: runId,
        generated_at: new Date().toISOString(),
      };
    }

    state.runs = [newRun, ...state.runs];
    return HttpResponse.json(newRun, { status: 201 });
  }),

  http.get('/api/v1/runs', () => HttpResponse.json(state.runs)),

  http.get('/api/v1/runs/:runId/compliance-report', ({ params }) => {
    const runId = String(params.runId);
    const report = state.complianceReports[runId];
    if (!report) {
      return HttpResponse.json(
        {
          code: 'NOT_FOUND',
          message: 'Compliance report is not available until the run completes.',
        },
        { status: 404 },
      );
    }
    return HttpResponse.json(report);
  }),
];
