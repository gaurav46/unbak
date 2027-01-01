import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { API_BASE } from '../api/client';
import type { Permission } from '../api/types';
import { formatTimestamp } from '../lib/format';
import * as pqcVerifyClient from '../lib/pqcVerifyClient';
import { issueMockSession } from '../mocks/handlers';
import { server } from '../mocks/server';
import { renderAppAs } from '../test/renderApp';

describe('SecurityAuditScreen (Post-Quantum Security & Audit)', () => {
  it('gates Audit Log for Viewer without audit:read and skips pqc-keys and audit fetches', async () => {
    let pqcKeysCalled = false;
    let auditCalled = false;
    server.use(
      http.get(`${API_BASE}/crypto/pqc-keys`, () => {
        pqcKeysCalled = true;
        return HttpResponse.json({}, { status: 500 });
      }),
      http.get(`${API_BASE}/audit`, () => {
        auditCalled = true;
        return HttpResponse.json({}, { status: 403 });
      }),
    );

    renderAppAs('pat.viewer', 'security');

    expect(await screen.findByRole('heading', { name: 'Audit Log', level: 1 })).toBeVisible();
    expect(
      await screen.findByRole('heading', { name: /audit log access requires audit:read/i }),
    ).toBeInTheDocument();
    expect(pqcKeysCalled).toBe(false);
    expect(auditCalled).toBe(false);
    expect(
      screen.queryByRole('region', { name: /post-quantum signed audit log/i }),
    ).not.toBeInTheDocument();
  });

  it('redirects legacy /security?tab=system to /system for Viewer without permission banners', async () => {
    window.history.replaceState(null, '', '/security?tab=system');
    renderAppAs('pat.viewer');

    expect(await screen.findByRole('heading', { name: 'System Status', level: 1 })).toBeVisible();
    expect(await screen.findByTestId('system-status-panel')).toBeInTheDocument();
    expect(window.location.pathname).toBe('/system');
    expect(screen.queryByTestId('security-restricted-tab-notice')).not.toBeInTheDocument();
  });

  it('gives Approver read-only access to the Security & Audit screen without key rotation', async () => {
    const user = userEvent.setup();
    renderAppAs('morgan.approver', 'security');

    expect(
      await screen.findByText(/end-to-end nist post-quantum cryptography active/i),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('form', { name: /rotate post-quantum keys/i }),
    ).not.toBeInTheDocument();

    // Wait for seeded ML-DSA-65 audit entries to load, then verify locally in browser.
    expect(await screen.findByText('system.pqc.bootstrap')).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { level: 2, name: /tamper-evident audit log/i }),
    ).toBeInTheDocument();

    const clientStatus = screen.getByTestId('client-verify-status');
    expect(clientStatus).toHaveAttribute('role', 'status');
    expect(clientStatus).toHaveAttribute('aria-live', 'polite');
    expect(clientStatus).toHaveAttribute('aria-atomic', 'true');
    expect(clientStatus).toBeEmptyDOMElement();

    const serverStatus = screen.getByTestId('server-verify-status');
    expect(serverStatus).toHaveAttribute('role', 'status');
    expect(serverStatus).toHaveAttribute('aria-live', 'polite');
    expect(serverStatus).toHaveAttribute('aria-atomic', 'true');
    expect(serverStatus).toBeEmptyDOMElement();

    await user.click(
      screen.getByRole('button', { name: /verify ml-dsa-65 signatures \(client-side\)/i }),
    );
    await waitFor(() => {
      expect(clientStatus).toHaveTextContent(/audit signatures verified locally in browser/i);
    });
    expect(screen.getByTestId('client-verify-status')).toBe(clientStatus);

    await user.click(screen.getByRole('button', { name: /server verify/i }));
    await waitFor(() => {
      expect(serverStatus).toHaveTextContent(/server cryptographic audit verification/i);
    });
    expect(screen.getByTestId('server-verify-status')).toBe(serverStatus);
  });

  it('lets Admin rotate ML-KEM-768 & ML-DSA-65 keys in Keys & Secrets and verify all pre- and post-rotation audit signatures locally', async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, '', '/keys?tab=pqc');
    renderAppAs('casey.admin');

    expect(
      await screen.findByText(/end-to-end nist post-quantum cryptography active/i),
    ).toBeInTheDocument();

    const activeKeysRegion = await screen.findByRole('region', {
      name: /active post-quantum keys/i,
    });
    expect(within(activeKeysRegion).getByText('pqc-kem-v1')).toBeInTheDocument();
    expect(within(activeKeysRegion).getByText('pqc-audit-v1')).toBeInTheDocument();

    const rotateForm = screen.getByRole('form', { name: /rotate post-quantum keys/i });
    expect(
      screen.getByRole('heading', { level: 2, name: /rotate post-quantum keys/i }),
    ).toBeInTheDocument();
    await user.type(
      within(rotateForm).getByLabelText(/rotation justification/i),
      'Scheduled Q4 NIST PQC rotation',
    );
    await user.click(within(rotateForm).getByRole('button', { name: /rotate pqc keys/i }));
    const confirmDialog = await screen.findByRole('dialog', {
      name: /confirm global post-quantum key rotation/i,
    });
    await user.click(within(confirmDialog).getByRole('button', { name: /confirm pqc rotation/i }));

    expect(await screen.findByText(/rotated pqc keys cleanly/i)).toBeInTheDocument();
    expect(within(activeKeysRegion).getByText('pqc-kem-v2')).toBeInTheDocument();
    expect(within(activeKeysRegion).getByText('pqc-audit-v2')).toBeInTheDocument();
    expect(screen.getByText(/retired ml-dsa-65 verifying keys/i)).toBeInTheDocument();

    // Navigate to Audit Log and verify all entries (v1-signed and v2-signed) client-side.
    const nav = screen.getByRole('navigation', { name: 'Primary navigation' });
    await user.click(within(nav).getByRole('link', { name: /audit log/i }));
    await user.click(
      await screen.findByRole('button', {
        name: /verify ml-dsa-65 signatures \(client-side\)/i,
      }),
    );
    expect(
      await screen.findByText(/audit signatures verified locally in browser/i),
    ).toBeInTheDocument();
    expect(screen.getAllByText('ML-DSA-65 valid').length).toBeGreaterThanOrEqual(3);

    // Format timestamp fallback edge case coverage.
    expect(formatTimestamp('not-a-date')).toBe('not-a-date');
    expect(formatTimestamp('2026-12-07T09:00:00Z')).toBe('2026-12-07 09:00:00 UTC');
  });

  it('paginates the audit log and warns when client-side verification checks only a partial page', async () => {
    const user = userEvent.setup();
    const seenQueries: { limit: string | null; offset: string | null; order: string | null }[] = [];

    server.use(
      http.get(`${API_BASE}/audit`, ({ request }) => {
        const url = new URL(request.url);
        const limit = Number.parseInt(url.searchParams.get('limit') ?? '100', 10);
        const offset = Number.parseInt(url.searchParams.get('offset') ?? '0', 10);
        const order = url.searchParams.get('order');
        seenQueries.push({
          limit: url.searchParams.get('limit'),
          offset: url.searchParams.get('offset'),
          order,
        });
        const total = 150;
        const pageEntries =
          order === 'asc'
            ? [
                {
                  id: 'audit-asc-page-1-entry',
                  seq: 1,
                  actor_id: null,
                  actor_role: 'admin',
                  action: 'audit.oldest.event',
                  resource_kind: 'doc',
                  resource_id: 'dbo.oldest_doc',
                  metadata: {},
                  prev_hash: '0'.repeat(64),
                  entry_hash: 'c'.repeat(64),
                  pqc_key_id: null,
                  pqc_algorithm: null,
                  pqc_signature_b64: null,
                  occurred_at: '2026-12-07T08:00:00Z',
                },
              ]
            : offset === 0
              ? [
                  {
                    id: 'audit-page-1-entry',
                    seq: 150,
                    actor_id: null,
                    actor_role: 'admin',
                    action: 'audit.page1.event',
                    resource_kind: 'doc',
                    resource_id: 'dbo.page1_doc',
                    metadata: {},
                    prev_hash: '0'.repeat(64),
                    entry_hash: 'a'.repeat(64),
                    pqc_key_id: null,
                    pqc_algorithm: null,
                    pqc_signature_b64: null,
                    occurred_at: '2026-12-07T09:00:00Z',
                  },
                ]
              : [
                  {
                    id: 'audit-page-2-entry',
                    seq: 50,
                    actor_id: null,
                    actor_role: 'admin',
                    action: 'audit.page2.event',
                    resource_kind: 'doc',
                    resource_id: 'dbo.page2_doc',
                    metadata: {},
                    prev_hash: 'a'.repeat(64),
                    entry_hash: 'b'.repeat(64),
                    pqc_key_id: null,
                    pqc_algorithm: null,
                    pqc_signature_b64: null,
                    occurred_at: '2026-12-07T10:00:00Z',
                  },
                ];

        return HttpResponse.json({
          chain_valid: true,
          pqc_verified: true,
          entries: pageEntries,
          total,
          limit,
          offset,
          has_more: offset + limit < total,
        });
      }),
    );

    renderAppAs('morgan.approver', 'security');

    expect(await screen.findByText('audit.page1.event')).toBeInTheDocument();
    expect(
      screen.getByText(/client-side verification checks only the currently loaded page/i),
    ).toBeInTheDocument();

    const paginationNav = screen.getByRole('navigation', { name: /audit log pagination/i });
    expect(within(paginationNav).getByRole('button', { name: /^newest$/i })).toBeDisabled();
    expect(within(paginationNav).getByRole('button', { name: /^newer$/i })).toBeDisabled();
    expect(within(paginationNav).getByRole('button', { name: /^older$/i })).toBeEnabled();
    expect(within(paginationNav).getByRole('button', { name: /^oldest$/i })).toBeEnabled();

    await user.click(
      screen.getByRole('button', { name: /verify ml-dsa-65 signatures \(client-side\)/i }),
    );
    expect(
      await screen.findByText(
        /audit signatures on this page verified locally in browser \(150 total entries/i,
      ),
    ).toBeInTheDocument();

    await user.click(within(paginationNav).getByRole('button', { name: /^older$/i }));
    expect(await screen.findByText('audit.page2.event')).toBeInTheDocument();
    expect(
      screen.queryByText(/audit signatures on this page verified locally in browser/i),
    ).not.toBeInTheDocument();
    const page2Nav = screen.getByRole('navigation', { name: /audit log pagination/i });
    expect(within(page2Nav).getByRole('button', { name: /^newer$/i })).toBeEnabled();
    expect(within(page2Nav).getByRole('button', { name: /^older$/i })).toBeDisabled();
    expect(seenQueries).toContainEqual({ limit: '100', offset: '0', order: 'desc' });
    expect(seenQueries).toContainEqual({ limit: '100', offset: '100', order: 'desc' });

    // Switching Sort order to Oldest first resets offset to 0 and aligns pagination labels.
    await user.selectOptions(screen.getByLabelText(/^sort order$/i), 'asc');
    expect(await screen.findByText('audit.oldest.event')).toBeInTheDocument();
    expect(seenQueries).toContainEqual({ limit: '100', offset: '0', order: 'asc' });
    const ascNav = screen.getByRole('navigation', { name: /audit log pagination/i });
    expect(within(ascNav).getByRole('button', { name: /^oldest$/i })).toBeDisabled();
    expect(within(ascNav).getByRole('button', { name: /^previous$/i })).toBeDisabled();
    expect(within(ascNav).getByRole('button', { name: /^next$/i })).toBeEnabled();
    expect(within(ascNav).getByRole('button', { name: /^newest$/i })).toBeEnabled();

    // Reset filters restores Newest first sort order.
    await user.click(screen.getByRole('button', { name: /reset filters/i }));
    expect(screen.getByLabelText(/^sort order$/i)).toHaveValue('desc');
    expect(await screen.findByText('audit.page1.event')).toBeInTheDocument();
  });

  it('hides partial-page range and banner while page 2 is loading or fails with 429', async () => {
    const user = userEvent.setup();
    let resolvePage2: (() => void) | null = null;
    const page2Pending = new Promise<void>((resolve) => {
      resolvePage2 = resolve;
    });

    server.use(
      http.get(`${API_BASE}/audit`, async ({ request }) => {
        const url = new URL(request.url);
        const limit = Number.parseInt(url.searchParams.get('limit') ?? '100', 10);
        const offset = Number.parseInt(url.searchParams.get('offset') ?? '0', 10);
        if (offset === 0) {
          return HttpResponse.json({
            chain_valid: true,
            pqc_verified: true,
            entries: [
              {
                id: 'audit-page-1-entry',
                seq: 1,
                actor_id: null,
                actor_role: 'admin',
                action: 'audit.page1.event',
                resource_kind: 'doc',
                resource_id: 'dbo.page1_doc',
                metadata: {},
                prev_hash: '0'.repeat(64),
                entry_hash: 'a'.repeat(64),
                pqc_key_id: null,
                pqc_algorithm: null,
                pqc_signature_b64: null,
                occurred_at: '2026-12-07T09:00:00Z',
              },
            ],
            total: 150,
            limit,
            offset: 0,
            has_more: true,
          });
        }

        await page2Pending;
        return HttpResponse.json(
          {
            error: {
              code: 'too_many_requests',
              message: 'Audit verification busy; please retry shortly.',
            },
          },
          { status: 429 },
        );
      }),
    );

    renderAppAs('morgan.approver', 'security');

    expect(await screen.findByText('audit.page1.event')).toBeInTheDocument();
    const paginationNav = screen.getByRole('navigation', { name: /audit log pagination/i });

    await user.click(within(paginationNav).getByRole('button', { name: /^older$/i }));

    expect(await screen.findByText(/loading audit log/i)).toBeInTheDocument();
    expect(screen.queryByText(/showing 0–100 of 0 entries/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/viewing page 2 of 1/i)).not.toBeInTheDocument();

    resolvePage2!();
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/audit verification busy/i);
    expect(screen.queryByText(/showing 0–100 of 0 entries/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/viewing page 2 of 1/i)).not.toBeInTheDocument();
  });

  it('disables client verify while in flight and aborts pending verification on key rotation or unmount', async () => {
    const user = userEvent.setup();
    const signals: Array<AbortSignal | undefined> = [];
    let resolvePending: ((value: pqcVerifyClient.ClientAuditVerifyResult) => void) | null = null;

    const spy = vi
      .spyOn(pqcVerifyClient, 'verifyAuditEntriesInWorker')
      .mockImplementation((_entries, _keysById, signal) => {
        signals.push(signal);
        return new Promise((resolve, reject) => {
          resolvePending = resolve;
          signal?.addEventListener(
            'abort',
            () => {
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            },
            { once: true },
          );
        });
      });

    try {
      const rendered = renderAppAs('casey.admin', 'security');
      expect(await screen.findByText('system.pqc.bootstrap')).toBeInTheDocument();

      const verifyBtn = screen.getByRole('button', {
        name: /verify ml-dsa-65 signatures \(client-side\)/i,
      });
      await user.click(verifyBtn);

      expect(verifyBtn).toHaveAttribute('aria-disabled', 'true');
      expect(verifyBtn).toHaveAttribute('aria-busy', 'true');
      expect(signals).toHaveLength(1);
      expect(signals[0]?.aborted).toBe(false);

      // Navigate to Keys & Secrets -> Post-Quantum Keys while verification is in flight -> aborts first run.
      const nav = screen.getByRole('navigation', { name: 'Primary navigation' });
      await user.click(within(nav).getByRole('link', { name: /keys & secrets/i }));
      await user.click(await screen.findByRole('tab', { name: /post-quantum keys/i }));
      expect(signals[0]?.aborted).toBe(true);

      const rotateForm = await screen.findByRole('form', { name: /rotate post-quantum keys/i });
      await user.type(
        within(rotateForm).getByLabelText(/rotation justification/i),
        'Rotate mid-verify',
      );
      await user.click(within(rotateForm).getByRole('button', { name: /rotate pqc keys/i }));
      const confirmDialog = await screen.findByRole('dialog', {
        name: /confirm global post-quantum key rotation/i,
      });
      await user.click(
        within(confirmDialog).getByRole('button', { name: /confirm pqc rotation/i }),
      );

      expect(await screen.findByText(/rotated pqc keys cleanly/i)).toBeInTheDocument();

      await user.click(within(nav).getByRole('link', { name: /audit log/i }));
      const verifyBtnAfterRotate = await screen.findByRole('button', {
        name: /verify ml-dsa-65 signatures \(client-side\)/i,
      });
      expect(verifyBtnAfterRotate).toBeEnabled();
      expect(
        screen.queryByText(/audit signatures verified locally in browser/i),
      ).not.toBeInTheDocument();

      // Start a second verification and resolve it cleanly.
      await user.click(verifyBtnAfterRotate);
      expect(verifyBtnAfterRotate).toHaveAttribute('aria-disabled', 'true');
      expect(verifyBtnAfterRotate).toHaveAttribute('aria-busy', 'true');
      expect(signals).toHaveLength(2);
      resolvePending!({
        checked: 2,
        validCount: 2,
        allValid: true,
        bySeq: new Map([
          [1, true],
          [2, true],
        ]),
      });

      expect(
        await screen.findByText(/audit signatures verified locally in browser/i),
      ).toBeInTheDocument();
      expect(verifyBtnAfterRotate).toBeEnabled();

      // Start a third verification and unmount -> aborts cleanly.
      await user.click(verifyBtnAfterRotate);
      expect(signals).toHaveLength(3);
      expect(signals[2]?.aborted).toBe(false);
      rendered.unmount();
      expect(signals[2]?.aborted).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('clears stale verified banner and surfaces an accessible alert on non-abort verification failure', async () => {
    const user = userEvent.setup();
    let shouldFail = false;

    const spy = vi.spyOn(pqcVerifyClient, 'verifyAuditEntriesInWorker').mockImplementation(() => {
      if (shouldFail) {
        return Promise.reject(new Error('Worker verification crashed'));
      }
      return Promise.resolve({
        checked: 2,
        validCount: 2,
        allValid: true,
        bySeq: new Map([
          [1, true],
          [2, true],
        ]),
      });
    });

    try {
      renderAppAs('morgan.approver', 'security');
      expect(await screen.findByText('system.pqc.bootstrap')).toBeInTheDocument();

      const verifyBtn = screen.getByRole('button', {
        name: /verify ml-dsa-65 signatures \(client-side\)/i,
      });

      await user.click(verifyBtn);
      expect(
        await screen.findByText(/audit signatures verified locally in browser/i),
      ).toBeInTheDocument();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();

      shouldFail = true;
      await user.click(verifyBtn);
      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent(/worker verification crashed/i);
      expect(
        screen.queryByText(/audit signatures verified locally in browser/i),
      ).not.toBeInTheDocument();
      expect(verifyBtn).toBeEnabled();
    } finally {
      spy.mockRestore();
    }
  });

  it('filters audit entries, shows filtered verification scope banner, resets filters, and exports CSV/JSON', async () => {
    const user = userEvent.setup();
    const createObjectUrlSpy = vi
      .spyOn(URL, 'createObjectURL')
      .mockReturnValue('blob:mock-audit-export');
    const revokeObjectUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const anchorClickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => {});

    try {
      server.use(
        http.get(`${API_BASE}/roles`, () =>
          HttpResponse.json([
            {
              id: '00000000-0000-4000-8002-000000000099',
              name: 'compliance_auditor',
              display_name: 'Compliance Auditor',
              description: 'Custom read-only compliance auditor role',
              is_builtin: false,
              permissions: ['audit:read'],
              user_count: 1,
              created_at: '2026-12-06T00:00:00Z',
              updated_at: '2026-12-06T00:00:00Z',
            },
          ]),
        ),
      );
      renderAppAs('casey.admin', 'security');

      const auditSection = await screen.findByRole('region', {
        name: /post-quantum signed audit log/i,
      });

      await within(auditSection).findByText(/intact & pqc-signed/i);

      // Custom roles from useRoles() are populated dynamically in the Actor role filter.
      const actorRoleSelect = within(auditSection).getByLabelText(/^actor role$/i);
      expect(
        await within(actorRoleSelect).findByRole('option', { name: /compliance auditor/i }),
      ).toBeInTheDocument();

      // Filter by action = policy.version.approve and actor role = approver.
      await user.type(within(auditSection).getByLabelText(/^action$/i), 'policy.version.approve');
      await user.selectOptions(actorRoleSelect, 'approver');

      // Filtered verification scope banner must warn that client-side verification covers only visible filtered entries.
      expect(
        await within(auditSection).findByText(
          /client-side ml-dsa-65 verification covers only the visible filtered entries/i,
        ),
      ).toBeInTheDocument();
      // Must match >= 1 real audit entry (not 0 matching entries).
      expect(await within(auditSection).findByText(/1 matching entry/i)).toBeInTheDocument();
      expect(
        within(auditSection).getAllByText('policy.version.approve', { selector: 'span' }).length,
      ).toBeGreaterThanOrEqual(1);

      // Export CSV and JSON trigger blob downloads.
      await user.click(within(auditSection).getByRole('button', { name: /export csv/i }));
      await waitFor(() => {
        expect(createObjectUrlSpy).toHaveBeenCalledTimes(1);
      });
      await user.click(within(auditSection).getByRole('button', { name: /export json/i }));
      await waitFor(() => {
        expect(createObjectUrlSpy).toHaveBeenCalledTimes(2);
      });

      // Surface X-Audit-Export-Truncated warning notice when an export is capped.
      server.use(
        http.get(`${API_BASE}/audit/export`, () => {
          return new HttpResponse('seq,action\r\n1,policy.version.approve\r\n', {
            status: 200,
            headers: {
              'Content-Type': 'text/csv; charset=utf-8',
              'Content-Disposition': 'attachment; filename="unbak-audit-log.csv"',
              'X-Audit-Export-Truncated': 'true',
            },
          });
        }),
      );
      await user.click(within(auditSection).getByRole('button', { name: /export csv/i }));
      expect(
        await within(auditSection).findByText(
          /audit export was capped at the server export limit/i,
        ),
      ).toBeInTheDocument();

      // Invalid date range shows clear alert.
      await user.type(within(auditSection).getByLabelText(/start date/i), '2026-12-20');
      await user.type(within(auditSection).getByLabelText(/end date/i), '2026-12-01');
      expect(await within(auditSection).findByRole('alert')).toHaveTextContent(
        /start date must be on or before end date/i,
      );

      // Reset filters clears all filter controls and restores the unfiltered audit log including audit.export entries.
      await user.click(within(auditSection).getByRole('button', { name: /reset filters/i }));
      expect(within(auditSection).getByLabelText(/^action$/i)).toHaveValue('');
      expect(within(auditSection).getByLabelText(/^resource$/i)).toHaveValue('');
      expect(within(auditSection).getByLabelText(/^actor$/i)).toHaveValue('');
      expect(within(auditSection).getByLabelText(/^actor role$/i)).toHaveValue('');
      expect(within(auditSection).getByLabelText(/^resource id$/i)).toHaveValue('');
      expect(within(auditSection).getByLabelText(/start date/i)).toHaveValue('');
      expect(within(auditSection).getByLabelText(/end date/i)).toHaveValue('');
      expect(
        await within(auditSection).findAllByText('audit.export', { selector: 'span' }),
      ).toHaveLength(2);
    } finally {
      createObjectUrlSpy.mockRestore();
      revokeObjectUrlSpy.mockRestore();
      anchorClickSpy.mockRestore();
    }
  });

  it('supports actor selector, resource ID filter, updated action/resource options, and export forwarding for users:manage', async () => {
    const user = userEvent.setup();
    const exportQueries: Array<{ actorId: string | null; resourceId: string | null }> = [];
    const createObjectUrlSpy = vi
      .spyOn(URL, 'createObjectURL')
      .mockReturnValue('blob:mock-audit-export');
    const revokeObjectUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const anchorClickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => {});

    try {
      server.use(
        http.get(`${API_BASE}/audit/export`, ({ request }) => {
          const url = new URL(request.url);
          exportQueries.push({
            actorId: url.searchParams.get('actor_id'),
            resourceId: url.searchParams.get('resource_id'),
          });
          return new HttpResponse('[]', {
            status: 200,
            headers: {
              'Content-Type': 'application/json; charset=utf-8',
              'Content-Disposition': 'attachment; filename="unbak-audit-log.json"',
              'X-Audit-Export-Truncated': 'false',
            },
          });
        }),
      );

      renderAppAs('casey.admin', 'security');
      const auditSection = await screen.findByRole('region', {
        name: /post-quantum signed audit log/i,
      });
      await within(auditSection).findByText(/intact & pqc-signed/i);

      // Verify updated action datalist options and resource select options exist.
      const datalist = document.getElementById('audit-action-options');
      expect(datalist).not.toBeNull();
      const actionValues = Array.from(datalist!.querySelectorAll('option')).map((opt) =>
        opt.getAttribute('value'),
      );
      expect(actionValues).toEqual(
        expect.arrayContaining([
          'auth.logout',
          'auth.password_changed',
          'auth.token.create',
          'auth.token.revoke',
          'classification_rule_pack.create',
          'classification_rule_pack.update',
          'classification_rule_pack.delete',
          'pipeline.update',
          'pipeline.delete',
          'pipeline.schedule.update',
          'pipeline.schedule.skipped',
          'sample.preview_unmasked',
        ]),
      );

      const resourceInput = within(auditSection).getByLabelText(/^resource$/i);
      expect(resourceInput.tagName).toBe('INPUT');
      expect(resourceInput).toHaveAttribute('type', 'search');
      expect(resourceInput).toHaveAttribute('list', 'audit-resource-options');
      const resourceDatalist = document.getElementById('audit-resource-options');
      expect(resourceDatalist).not.toBeNull();
      const resourceValues = Array.from(resourceDatalist!.querySelectorAll('option')).map((opt) =>
        opt.getAttribute('value'),
      );
      expect(resourceValues).toEqual(
        expect.arrayContaining(['api_token', 'classification_rule_pack', 'doc', 'schema_change']),
      );

      // Admin sees Actor <select> populated with usernames and UUIDs.
      const actorSelect = within(auditSection).getByLabelText(/^actor$/i);
      expect(actorSelect.tagName).toBe('SELECT');
      const approverOption = await within(actorSelect).findByRole('option', {
        name: /morgan\.approver/i,
      });
      const approverUuid = approverOption.getAttribute('value')!;
      expect(approverUuid).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      );

      await user.selectOptions(actorSelect, approverUuid);
      await user.type(within(auditSection).getByLabelText(/^resource id$/i), 'pol_v2_approved_123');
      await user.click(within(auditSection).getByRole('button', { name: /export json/i }));

      await waitFor(() => {
        expect(exportQueries).toContainEqual({
          actorId: approverUuid,
          resourceId: 'pol_v2_approved_123',
        });
      });
    } finally {
      createObjectUrlSpy.mockRestore();
      revokeObjectUrlSpy.mockRestore();
      anchorClickSpy.mockRestore();
    }
  });

  it('skips /api/users and /api/roles directory calls for workspace admins with users:manage and roles:manage while keeping actor ID filter usable', async () => {
    let usersCalled = false;
    let rolesCalled = false;

    server.use(
      http.get(`${API_BASE}/users`, () => {
        usersCalled = true;
        return HttpResponse.json(
          { error: { code: 'forbidden', message: 'Platform admin required' } },
          { status: 403 },
        );
      }),
      http.get(`${API_BASE}/roles`, () => {
        rolesCalled = true;
        return HttpResponse.json(
          { error: { code: 'forbidden', message: 'Platform admin required' } },
          { status: 403 },
        );
      }),
    );

    const baseSession = issueMockSession('casey.admin');
    const workspaceAdminSession = {
      ...baseSession,
      user: {
        ...baseSession.user,
        username: 'alex.workspace-admin',
        is_platform_admin: false,
        permissions: [
          'audit:read' as const,
          'users:manage' as const,
          'roles:manage' as const,
          'keys:manage' as const,
        ],
      },
    };

    render(<App initialScreen="security" initialSession={workspaceAdminSession} />);
    const auditSection = await screen.findByRole('region', {
      name: /post-quantum signed audit log/i,
    });
    await within(auditSection).findByText(/intact & pqc-signed/i);

    expect(usersCalled).toBe(false);
    expect(rolesCalled).toBe(false);
    expect(within(auditSection).queryByText(/unable to load.*directory/i)).not.toBeInTheDocument();

    const actorInput = within(auditSection).getByLabelText(/^actor$/i);
    expect(actorInput.tagName).toBe('INPUT');
  });

  it('uses a validated UUID text input for Actor without calling /api/users when lacking users:manage', async () => {
    const user = userEvent.setup();
    let usersCalled = false;
    const auditActorQueries: Array<string | null> = [];

    server.use(
      http.get(`${API_BASE}/users`, () => {
        usersCalled = true;
        return HttpResponse.json([]);
      }),
      http.get(`${API_BASE}/audit`, ({ request }) => {
        const url = new URL(request.url);
        auditActorQueries.push(url.searchParams.get('actor_id'));
        return HttpResponse.json({
          chain_valid: true,
          pqc_verified: true,
          entries: [],
          total: 0,
          limit: 100,
          offset: 0,
          has_more: false,
        });
      }),
    );

    renderAppAs('morgan.approver', 'security');
    const auditSection = await screen.findByRole('region', {
      name: /post-quantum signed audit log/i,
    });
    await within(auditSection).findByText(/intact & pqc-signed/i);

    expect(usersCalled).toBe(false);

    const actorInput = within(auditSection).getByLabelText(/^actor$/i);
    expect(actorInput.tagName).toBe('INPUT');

    const countBeforeInvalid = auditActorQueries.length;
    await user.type(actorInput, 'not-a-uuid');

    expect(await within(auditSection).findByRole('alert')).toHaveTextContent(
      /enter a valid actor uuid/i,
    );
    expect(within(auditSection).getByRole('button', { name: /export csv/i })).toBeDisabled();
    expect(within(auditSection).getByRole('button', { name: /export json/i })).toBeDisabled();
    expect(auditActorQueries.length).toBe(countBeforeInvalid);

    const validUuid = '00000000-0000-4000-8000-000000000002';
    await user.clear(actorInput);
    await user.type(actorInput, validUuid);

    await waitFor(() => {
      expect(auditActorQueries).toContain(validUuid);
    });
    expect(usersCalled).toBe(false);
  });

  it('opens the Audit Event Details drawer with full IDs, metadata, copy buttons, quick filters, fallbacks, and Escape close', async () => {
    const user = userEvent.setup();
    const writeTextMock = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: writeTextMock },
    });

    const actorUuid = '00000000-0000-4000-8000-000000000001';
    const longResourceId = 'pol_v2_9f8a1c4d7e2b3a90_full_identifier';
    const fullEntryHash = '8'.repeat(64);
    const fullPrevHash = '4'.repeat(64);

    server.use(
      http.get(`${API_BASE}/audit`, () =>
        HttpResponse.json({
          chain_valid: true,
          pqc_verified: true,
          entries: [
            {
              id: 'evt-system-empty',
              seq: 1,
              actor_id: null,
              actor_role: 'system',
              action: 'system.pqc.bootstrap',
              resource_kind: 'system',
              resource_id: 'pqc_root',
              metadata: {},
              prev_hash: '0'.repeat(64),
              entry_hash: '1'.repeat(64),
              pqc_key_id: 'pqc-audit-v1',
              pqc_algorithm: 'ML-DSA-65',
              pqc_signature_b64: 'sig1',
              occurred_at: '2026-12-07T09:00:00Z',
            },
            {
              id: 'evt-policy-approve',
              seq: 2,
              actor_id: actorUuid,
              actor_role: 'admin',
              action: 'policy.version.approve',
              resource_kind: 'policy_version',
              resource_id: longResourceId,
              metadata: {
                policy_version: 'v2.4.0',
                ticket_ref: 'SEC-4812',
              },
              prev_hash: fullPrevHash,
              entry_hash: fullEntryHash,
              pqc_key_id: 'pqc-audit-v1',
              pqc_algorithm: 'ML-DSA-65',
              pqc_signature_b64: 'sig2',
              occurred_at: '2026-12-07T14:22:18Z',
            },
          ],
          total: 2,
          limit: 100,
          offset: 0,
          has_more: false,
        }),
      ),
    );

    renderAppAs('casey.admin', 'security');
    const auditSection = await screen.findByRole('region', {
      name: /post-quantum signed audit log/i,
    });

    const approveRow = await within(auditSection).findByRole('button', {
      name: /policy\.version\.approve/i,
    });
    await user.click(approveRow);

    const drawer = await within(auditSection).findByTestId('audit-event-detail-drawer');
    expect(within(drawer).getByText('Audit Event Details')).toBeInTheDocument();
    expect(within(drawer).getByText(actorUuid)).toBeInTheDocument();
    expect(within(drawer).getByText(longResourceId)).toBeInTheDocument();
    expect(within(drawer).getByText(fullEntryHash)).toBeInTheDocument();
    expect(within(drawer).getByText(fullPrevHash)).toBeInTheDocument();
    expect(within(drawer).getByText(/pqc-audit-v1 \(ML-DSA-65\)/i)).toBeInTheDocument();
    expect(within(drawer).getByTestId('audit-event-metadata-json')).toHaveTextContent(
      '"ticket_ref": "SEC-4812"',
    );

    // Copy JSON, actor ID, and resource ID.
    await user.click(within(drawer).getByRole('button', { name: /copy json/i }));
    expect(writeTextMock).toHaveBeenLastCalledWith(expect.stringContaining('"SEC-4812"'));

    await user.click(within(drawer).getByRole('button', { name: /copy actor id/i }));
    expect(writeTextMock).toHaveBeenLastCalledWith(actorUuid);

    await user.click(within(drawer).getByRole('button', { name: /copy resource id/i }));
    expect(writeTextMock).toHaveBeenLastCalledWith(longResourceId);

    // Quick filter actions populate the filter bar and close the stale drawer.
    await user.click(within(drawer).getByRole('button', { name: /filter by resource/i }));
    expect(within(auditSection).getByLabelText(/^resource$/i)).toHaveValue('policy_version');
    expect(within(auditSection).getByLabelText(/^resource id$/i)).toHaveValue(longResourceId);
    expect(within(auditSection).queryByTestId('audit-event-detail-drawer')).not.toBeInTheDocument();

    const approveRowForActor = await within(auditSection).findByRole('button', {
      name: /policy\.version\.approve/i,
    });
    await user.click(approveRowForActor);
    const reopenedForActor = await within(auditSection).findByTestId('audit-event-detail-drawer');
    await user.click(within(reopenedForActor).getByRole('button', { name: /filter by actor/i }));
    expect(within(auditSection).getByLabelText(/^actor$/i)).toHaveValue(actorUuid);
    expect(within(auditSection).queryByTestId('audit-event-detail-drawer')).not.toBeInTheDocument();

    // Select system entry to verify null actor_id and empty {} metadata fallbacks.
    const systemRow = within(auditSection).getByRole('button', {
      name: /system\.pqc\.bootstrap/i,
    });
    await user.click(systemRow);
    const systemDrawer = await within(auditSection).findByTestId('audit-event-detail-drawer');
    expect(within(systemDrawer).getByText(/system \(no actor uuid\)/i)).toBeInTheDocument();
    expect(within(systemDrawer).getByText(/no event metadata recorded/i)).toBeInTheDocument();

    // Pressing Escape dismisses the drawer.
    await user.keyboard('{Escape}');
    expect(within(auditSection).queryByTestId('audit-event-detail-drawer')).not.toBeInTheDocument();

    // Re-open and close via the close button.
    const approveRowAfterFilter = await within(auditSection).findByRole('button', {
      name: /policy\.version\.approve/i,
    });
    await user.click(approveRowAfterFilter);
    const reopened = await within(auditSection).findByTestId('audit-event-detail-drawer');
    await user.click(within(reopened).getByRole('button', { name: /close audit event details/i }));
    expect(within(auditSection).queryByTestId('audit-event-detail-drawer')).not.toBeInTheDocument();
  });

  it('exposes LoadingStatus with role="status" while audit log loads', async () => {
    server.use(
      http.get(`${API_BASE}/audit`, async () => {
        await new Promise((resolve) => setTimeout(resolve, 60));
        return HttpResponse.json({
          entries: [],
          total: 0,
          limit: 50,
          offset: 0,
          chain_valid: true,
          pqc_verified: true,
        });
      }),
    );

    renderAppAs('casey.admin', 'security');
    const auditLoading = await screen.findByText(/loading audit log…/i);
    expect(auditLoading).toHaveAttribute('role', 'status');
    expect(auditLoading).toHaveAttribute('aria-live', 'polite');
    expect(auditLoading).toHaveAttribute('aria-atomic', 'true');
  });

  it('renders EmptyState with working Reset filters when audit filters match zero entries and dismisses PQC rotation banner', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'security');

    const auditSection = await screen.findByRole('region', {
      name: /post-quantum signed audit log/i,
    });
    await within(auditSection).findByText('system.pqc.bootstrap');

    // Filter to zero matching audit entries -> structured EmptyState with working Reset filters CTA.
    await user.type(within(auditSection).getByLabelText(/^action$/i), 'key.rotate');
    expect(
      await within(auditSection).findByRole('heading', {
        name: /no audit entries match the current filters/i,
      }),
    ).toBeInTheDocument();

    const resetButtons = within(auditSection).getAllByRole('button', { name: /reset filters/i });
    expect(resetButtons.length).toBeGreaterThanOrEqual(2);
    await user.click(resetButtons.at(-1)!);

    expect(within(auditSection).getByLabelText(/^action$/i)).toHaveValue('');
    expect(await within(auditSection).findByText('system.pqc.bootstrap')).toBeInTheDocument();

    // Navigate to Keys & Secrets -> Post-Quantum Keys tab -> rotate PQC keys and dismiss LiveStatusRegion banner.
    const nav = screen.getByRole('navigation', { name: 'Primary navigation' });
    await user.click(within(nav).getByRole('link', { name: /keys & secrets/i }));
    await user.click(await screen.findByRole('tab', { name: /post-quantum keys/i }));
    const rotateStatus = await screen.findByTestId('pqc-rotate-status');
    expect(rotateStatus).toHaveAttribute('role', 'status');
    expect(rotateStatus).toBeEmptyDOMElement();

    const rotateForm = screen.getByRole('form', { name: /rotate post-quantum keys/i });
    await user.type(
      within(rotateForm).getByLabelText(/rotation justification/i),
      'Scheduled PQC rotation',
    );
    await user.click(within(rotateForm).getByRole('button', { name: /rotate pqc keys/i }));
    const confirmDialog = await screen.findByRole('dialog', {
      name: /confirm global post-quantum key rotation/i,
    });
    await user.click(within(confirmDialog).getByRole('button', { name: /confirm pqc rotation/i }));
    await waitFor(() => {
      expect(rotateStatus).toHaveTextContent(/rotated pqc keys cleanly/i);
    });
    await user.click(within(rotateForm).getByRole('button', { name: /^dismiss$/i }));
    expect(rotateStatus).toBeEmptyDOMElement();
  });

  it('defaults to Post-Quantum Keys tab on Keys & Secrets when user has only keys:manage and preserves keyboard tab navigation', async () => {
    const user = userEvent.setup();
    const baseSession = issueMockSession('casey.admin');
    const keysOnlySession = {
      ...baseSession,
      user: {
        ...baseSession.user,
        username: 'kyle.keymgr',
        display_name: 'Kyle Key Manager',
        roles: ['key_manager'],
        permissions: ['keys:manage' as const],
      },
    };

    const rendered = render(<App initialScreen="keys" initialSession={keysOnlySession} />);
    const pqcTab = await screen.findByRole('tab', { name: /^post-quantum keys$/i });
    expect(pqcTab).toHaveAttribute('aria-selected', 'true');
    expect(
      await screen.findByRole('region', { name: /active post-quantum keys/i }),
    ).toBeInTheDocument();
    expect(screen.getByRole('form', { name: /rotate post-quantum keys/i })).toBeInTheDocument();
    rendered.unmount();

    // Verify keyboard navigation (ArrowRight / Home) for Approver with keys:read on Keys & Secrets.
    renderAppAs('morgan.approver', 'keys');
    const secretsTab = await screen.findByRole('tab', { name: /^secrets & tokenization$/i });
    const pqcReadOnlyTab = screen.getByRole('tab', { name: /^post-quantum keys$/i });
    expect(secretsTab).toHaveAttribute('aria-selected', 'true');

    secretsTab.focus();
    await user.keyboard('{ArrowRight}');
    expect(pqcReadOnlyTab).toHaveAttribute('aria-selected', 'true');
    expect(pqcReadOnlyTab).toHaveFocus();
    expect(
      await screen.findByRole('region', { name: /active post-quantum keys/i }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('form', { name: /rotate post-quantum keys/i }),
    ).not.toBeInTheDocument();

    await user.keyboard('{Home}');
    expect(secretsTab).toHaveAttribute('aria-selected', 'true');
    expect(secretsTab).toHaveFocus();
  });

  it('filters and exports audit records by actor_id and resets actor_id with Reset filters', async () => {
    const user = userEvent.setup();
    const seenAuditActorIds: Array<string | null> = [];
    const seenExportRequests: Array<{ format: string | null; actor_id: string | null }> = [];
    const createObjectUrlSpy = vi
      .spyOn(URL, 'createObjectURL')
      .mockReturnValue('blob:mock-actor-export');
    const revokeObjectUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const anchorClickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => {});

    try {
      server.use(
        http.get(`${API_BASE}/audit`, ({ request }) => {
          const url = new URL(request.url);
          const actorId = url.searchParams.get('actor_id');
          seenAuditActorIds.push(actorId);
          const actorAlphaUuid = '00000000-0000-4000-8000-000000000111';
          const actorBetaUuid = '00000000-0000-4000-8000-000000000222';
          const allEntries = [
            {
              id: 'audit-actor-1',
              seq: 1,
              actor_id: actorAlphaUuid,
              actor_role: 'approver',
              action: 'sample.unmask',
              resource_kind: 'sample',
              resource_id: '550e8400-e29b-41d4-a716-446655440000',
              metadata: { reason: 'Verify SSN masking for Q4 audit', table: 'patients' },
              prev_hash: '0'.repeat(64),
              entry_hash: '1'.repeat(64),
              pqc_key_id: 'pqc-audit-v1',
              pqc_algorithm: 'ML-DSA-65',
              pqc_signature_b64: null,
              occurred_at: '2026-12-07T09:00:00Z',
            },
            {
              id: 'audit-actor-2',
              seq: 2,
              actor_id: actorBetaUuid,
              actor_role: 'admin',
              action: 'pqc.keys.rotate',
              resource_kind: 'pqc_key',
              resource_id: 'pqc-audit-v2',
              metadata: { justification: 'Quarterly key rotation' },
              prev_hash: '1'.repeat(64),
              entry_hash: '2'.repeat(64),
              pqc_key_id: 'pqc-audit-v1',
              pqc_algorithm: 'ML-DSA-65',
              pqc_signature_b64: null,
              occurred_at: '2026-12-07T10:00:00Z',
            },
          ];
          const filtered = actorId ? allEntries.filter((e) => e.actor_id === actorId) : allEntries;
          return HttpResponse.json({
            chain_valid: true,
            pqc_verified: true,
            entries: filtered,
            total: filtered.length,
            limit: 100,
            offset: 0,
            has_more: false,
          });
        }),
        http.get(`${API_BASE}/audit/export`, ({ request }) => {
          const url = new URL(request.url);
          const format = url.searchParams.get('format');
          seenExportRequests.push({
            format,
            actor_id: url.searchParams.get('actor_id'),
          });
          return new HttpResponse(format === 'json' ? '[]' : 'seq,actor_id\r\n', {
            status: 200,
            headers: {
              'Content-Type': format === 'json' ? 'application/json' : 'text/csv; charset=utf-8',
              'Content-Disposition': `attachment; filename="audit.${format ?? 'csv'}"`,
            },
          });
        }),
      );

      const actorAlphaUuid = '00000000-0000-4000-8000-000000000111';
      renderAppAs('morgan.approver', 'security');
      expect(await screen.findByText('sample.unmask', { selector: 'span' })).toBeInTheDocument();
      expect(screen.getByText('pqc.keys.rotate', { selector: 'span' })).toBeInTheDocument();

      const actorInput = screen.getByLabelText(/^actor$/i);
      await user.type(actorInput, actorAlphaUuid);

      await waitFor(() => {
        expect(seenAuditActorIds).toContain(actorAlphaUuid);
      });
      await waitFor(() => {
        expect(screen.queryByText('pqc.keys.rotate', { selector: 'span' })).not.toBeInTheDocument();
      });
      expect(screen.getByText('sample.unmask', { selector: 'span' })).toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: /export csv/i }));
      await user.click(screen.getByRole('button', { name: /export json/i }));

      await waitFor(() => {
        expect(seenExportRequests).toContainEqual({ format: 'csv', actor_id: actorAlphaUuid });
        expect(seenExportRequests).toContainEqual({ format: 'json', actor_id: actorAlphaUuid });
      });

      await user.click(screen.getByRole('button', { name: /reset filters/i }));
      expect(actorInput).toHaveValue('');
      expect(await screen.findByText('pqc.keys.rotate', { selector: 'span' })).toBeInTheDocument();
    } finally {
      createObjectUrlSpy.mockRestore();
      revokeObjectUrlSpy.mockRestore();
      anchorClickSpy.mockRestore();
    }
  });

  it('displays actor_id and justification preview in single-disclosure rows and opens full metadata and hash details in the side drawer', async () => {
    const user = userEvent.setup();
    const xssPayload = '<img src=x onerror="alert(1)">';
    const fullHash = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
    const fullResourceId = '550e8400-e29b-41d4-a716-446655440000';

    server.use(
      http.get(`${API_BASE}/audit`, () =>
        HttpResponse.json({
          chain_valid: true,
          pqc_verified: true,
          entries: [
            {
              id: 'audit-expand-2',
              seq: 2,
              actor_id: 'morgan.approver-uuid-1234',
              actor_role: 'approver',
              action: 'sample.unmask',
              resource_kind: 'sample',
              resource_id: fullResourceId,
              metadata: {
                comment: 'Verify SSN masking accuracy for Q4 compliance',
                nested: { column: 'ssn', count: 5 },
                untrusted: xssPayload,
              },
              prev_hash: 'c'.repeat(64),
              entry_hash: fullHash,
              pqc_key_id: 'pqc-audit-v1',
              pqc_algorithm: 'ML-DSA-65',
              pqc_signature_b64: null,
              occurred_at: '2026-12-07T09:00:00Z',
            },
            {
              id: 'audit-expand-1',
              seq: 1,
              actor_id: null,
              actor_role: 'system',
              action: 'system.noop',
              resource_kind: 'system',
              resource_id: 'sys-01',
              metadata: null,
              prev_hash: '0'.repeat(64),
              entry_hash: 'c'.repeat(64),
              pqc_key_id: null,
              pqc_algorithm: null,
              pqc_signature_b64: null,
              occurred_at: '2026-12-07T08:00:00Z',
            },
          ],
          total: 2,
          limit: 100,
          offset: 0,
          has_more: false,
        }),
      ),
    );

    renderAppAs('morgan.approver', 'security');
    expect(await screen.findByText('sample.unmask', { selector: 'span' })).toBeInTheDocument();

    // Row shows actor_id and one-line justification preview, with no duplicate inline Details button.
    expect(screen.getByText('morgan.approver-uuid-1234')).toBeInTheDocument();
    expect(screen.getByText('Verify SSN masking accuracy for Q4 compliance')).toBeInTheDocument();
    expect(screen.queryByText(fullHash)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^details$/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^hide details$/i })).not.toBeInTheDocument();

    // Clicking the row opens the authoritative AuditEventDetailDrawer with full fields and safe XSS escaping.
    const unmaskRowButton = screen.getByRole('button', { name: /sample\.unmask/i });
    expect(unmaskRowButton).toHaveAttribute('aria-pressed', 'false');
    await user.click(unmaskRowButton);
    expect(unmaskRowButton).toHaveAttribute('aria-pressed', 'true');

    const drawer = await screen.findByTestId('audit-event-detail-drawer');
    expect(within(drawer).getByText(fullResourceId)).toBeInTheDocument();
    expect(within(drawer).getByText(fullHash)).toBeInTheDocument();
    const metadataJson = within(drawer).getByTestId('audit-event-metadata-json');
    expect(metadataJson).toHaveTextContent('"column": "ssn"');
    expect(metadataJson).toHaveTextContent(JSON.stringify(xssPayload));
    expect(drawer.querySelector('img')).toBeNull();

    // Pressing Escape closes the drawer and restores keyboard focus to the triggering row button.
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('audit-event-detail-drawer')).not.toBeInTheDocument();
    expect(unmaskRowButton).toHaveFocus();

    // Selecting a null-metadata entry renders safely and Close restores focus to that row button.
    const systemRowButton = screen.getByRole('button', { name: /system\.noop/i });
    await user.click(systemRowButton);
    const systemDrawer = await screen.findByTestId('audit-event-detail-drawer');
    expect(within(systemDrawer).getByText('sys-01')).toBeInTheDocument();
    expect(within(systemDrawer).getByText(/no event metadata recorded/i)).toBeInTheDocument();

    await user.click(
      within(systemDrawer).getByRole('button', { name: /close audit event details/i }),
    );
    expect(screen.queryByTestId('audit-event-detail-drawer')).not.toBeInTheDocument();
    expect(systemRowButton).toHaveFocus();
  });

  it('dismisses client and server verification banners without clearing active filters or pagination', async () => {
    const user = userEvent.setup();
    const approverActorId = issueMockSession('morgan.approver').user.id;
    renderAppAs('morgan.approver', 'security');
    expect(await screen.findByText('system.pqc.bootstrap')).toBeInTheDocument();

    // Apply an active filter before verifying.
    const actorInput = screen.getByLabelText(/^actor$/i);
    const actionSelect = screen.getByLabelText(/^action$/i);
    await user.type(actionSelect, 'policy.version.approve');
    await user.type(actorInput, approverActorId);
    expect(await screen.findByText(/1 matching entry/i)).toBeInTheDocument();

    // Trigger both client and server verification.
    await user.click(
      screen.getByRole('button', { name: /verify ml-dsa-65 signatures \(client-side\)/i }),
    );
    await waitFor(() => {
      expect(screen.getByTestId('client-verify-status')).toHaveTextContent(
        /visible filtered audit signatures verified locally in browser/i,
      );
    });

    await user.click(screen.getByRole('button', { name: /server verify/i }));
    await waitFor(() => {
      expect(screen.getByTestId('server-verify-status')).toHaveTextContent(
        /server cryptographic audit verification/i,
      );
    });

    // Dismiss both banners and confirm filters remain intact.
    const dismissButtons = screen.getAllByRole('button', { name: /^dismiss$/i });
    expect(dismissButtons).toHaveLength(2);

    await user.click(dismissButtons[0]!);
    expect(screen.getByTestId('client-verify-status')).toBeEmptyDOMElement();
    expect(screen.getByTestId('server-verify-status')).toHaveTextContent(
      /server cryptographic audit verification/i,
    );

    await user.click(screen.getByRole('button', { name: /^dismiss$/i }));
    expect(screen.getByTestId('server-verify-status')).toBeEmptyDOMElement();

    expect(actionSelect).toHaveValue('policy.version.approve');
    expect(actorInput).toHaveValue(approverActorId);
  });

  it('opens confirmation modal with selected PQC keypairs and justification before rotating, focuses Cancel, and cancels on Escape', async () => {
    const user = userEvent.setup();
    let rotateCalls = 0;
    const onRequest = ({ request }: { request: Request }) => {
      if (request.method === 'POST' && new URL(request.url).pathname.includes('/rotate')) {
        rotateCalls += 1;
      }
    };

    server.events.on('request:start', onRequest);
    try {
      window.history.replaceState(null, '', '/keys?tab=pqc');
      renderAppAs('casey.admin');
      expect(await screen.findByText('pqc-kem-v1')).toBeInTheDocument();

      const rotateForm = screen.getByRole('form', { name: /rotate post-quantum keys/i });
      await user.type(
        within(rotateForm).getByLabelText(/rotation justification/i),
        'Annual compliance key rotation',
      );
      await user.click(within(rotateForm).getByRole('button', { name: /rotate pqc keys/i }));

      expect(rotateCalls).toBe(0);
      const dialog = screen.getByRole('dialog', {
        name: /confirm global post-quantum key rotation/i,
      });
      expect(within(dialog).getByText('ML-KEM-768')).toBeInTheDocument();
      expect(within(dialog).getByText('ML-DSA-65')).toBeInTheDocument();
      expect(
        within(dialog).getByText(/retired ml-dsa-65 verifying keys remain archived/i),
      ).toBeInTheDocument();
      expect(within(dialog).getByText('Annual compliance key rotation')).toBeInTheDocument();
      expect(within(dialog).getByRole('button', { name: /^cancel$/i })).toHaveFocus();

      // Escape closes modal without rotating and restores focus to trigger.
      await user.keyboard('{Escape}');
      expect(
        screen.queryByRole('dialog', { name: /confirm global post-quantum key rotation/i }),
      ).not.toBeInTheDocument();
      expect(rotateCalls).toBe(0);
      expect(within(rotateForm).getByRole('button', { name: /rotate pqc keys/i })).toHaveFocus();

      // Uncheck ML-KEM-768 -> modal only lists ML-DSA-65.
      await user.click(within(rotateForm).getByLabelText(/rotate ml-kem-768/i));
      await user.click(within(rotateForm).getByRole('button', { name: /rotate pqc keys/i }));
      const signingOnlyDialog = screen.getByRole('dialog', {
        name: /confirm global post-quantum key rotation/i,
      });
      expect(within(signingOnlyDialog).queryByText('ML-KEM-768')).not.toBeInTheDocument();
      expect(within(signingOnlyDialog).getByText('ML-DSA-65')).toBeInTheDocument();

      await user.click(
        within(signingOnlyDialog).getByRole('button', { name: /confirm pqc rotation/i }),
      );
      expect(await screen.findByText(/rotated pqc keys cleanly/i)).toBeInTheDocument();
      expect(rotateCalls).toBe(1);
    } finally {
      server.events.removeListener('request:start', onRequest);
    }
  });

  it('renders audit event metadata JSON inside a keyboard-focusable ScrollableRegion without raw overflow-x-auto on pre', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'security');

    const auditSection = await screen.findByRole('region', {
      name: /post-quantum signed audit log/i,
    });
    const bootstrapRow = await within(auditSection).findByRole('button', {
      name: /system\.pqc\.bootstrap/i,
    });
    await user.click(bootstrapRow);

    const drawer = await within(auditSection).findByTestId('audit-event-detail-drawer');
    const metadataRegion = within(drawer).getByRole('region', {
      name: 'Audit event metadata JSON',
    });
    expect(metadataRegion).toHaveAttribute('role', 'region');
    expect(metadataRegion).toHaveAttribute('tabindex', '0');
    expect(metadataRegion).toHaveClass('overflow-x-auto', 'focus-visible:outline-offset-[-2px]');

    const metadataPre = within(metadataRegion).getByTestId('audit-event-metadata-json');
    expect(metadataPre.tagName).toBe('PRE');
    expect(metadataPre).not.toHaveClass('overflow-x-auto');
    expect(metadataPre).toHaveTextContent('"audit_signing"');
  });

  it('renders resolved actor usernames with full UUID tooltips and falls back to shortened UUIDs when unknown', async () => {
    const adminUser = issueMockSession('casey.admin').user;
    const unknownActorUuid = '00000000-0000-4000-8000-000000009999';

    server.use(
      http.get(`${API_BASE}/audit`, () =>
        HttpResponse.json({
          chain_valid: true,
          pqc_verified: true,
          entries: [
            {
              id: 'audit-actor-known',
              seq: 2,
              actor_id: adminUser.id,
              actor_role: 'admin',
              action: 'auth.login',
              resource_kind: 'session',
              resource_id: 'sess-1',
              metadata: {},
              prev_hash: '1'.repeat(64),
              entry_hash: '2'.repeat(64),
              pqc_key_id: 'pqc-audit-v1',
              pqc_algorithm: 'ML-DSA-65',
              pqc_signature_b64: null,
              occurred_at: '2026-12-07T10:00:00Z',
            },
            {
              id: 'audit-actor-unknown',
              seq: 1,
              actor_id: unknownActorUuid,
              actor_role: 'approver',
              action: 'policy.version.approve',
              resource_kind: 'policy',
              resource_id: 'pol-1',
              metadata: {},
              prev_hash: '0'.repeat(64),
              entry_hash: '1'.repeat(64),
              pqc_key_id: 'pqc-audit-v1',
              pqc_algorithm: 'ML-DSA-65',
              pqc_signature_b64: null,
              occurred_at: '2026-12-07T09:00:00Z',
            },
          ],
          total: 2,
          limit: 100,
          offset: 0,
          has_more: false,
        }),
      ),
    );

    renderAppAs('casey.admin', 'security');
    const auditSection = await screen.findByRole('region', {
      name: /post-quantum signed audit log/i,
    });

    const knownActorId = await within(auditSection).findByText(`(Actor ID: ${adminUser.id})`);
    expect(knownActorId).toHaveClass('sr-only');
    expect(knownActorId.parentElement).toHaveTextContent('casey.admin');
    expect(knownActorId.parentElement?.querySelector('[title]')).toBeNull();

    const unknownActorId = within(auditSection).getByText(`(Actor ID: ${unknownActorUuid})`);
    expect(unknownActorId).toHaveClass('sr-only');
    expect(unknownActorId.parentElement).toHaveTextContent('00000000…9999');
    expect(unknownActorId.parentElement?.querySelector('[title]')).toBeNull();
  });

  it('closes the detail drawer on filter changes, sort order changes, reset, and pagination, and surfaces clipboard errors', async () => {
    const user = userEvent.setup();
    const writeTextMock = vi.fn().mockRejectedValue(new DOMException('Denied', 'NotAllowedError'));
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: writeTextMock },
      configurable: true,
    });

    server.use(
      http.get(`${API_BASE}/audit`, ({ request }) => {
        const url = new URL(request.url);
        const offset = Number.parseInt(url.searchParams.get('offset') ?? '0', 10);
        return HttpResponse.json({
          chain_valid: true,
          pqc_verified: true,
          entries: [
            {
              id: offset === 0 ? 'audit-drawer-p1' : 'audit-drawer-p2',
              seq: offset === 0 ? 150 : 50,
              actor_id: '00000000-0000-4000-8000-000000000111',
              actor_role: 'admin',
              action: offset === 0 ? 'policy.version.approve' : 'auth.login',
              resource_kind: 'policy',
              resource_id: 'pol-150',
              metadata: { reason: 'Compliance sign-off' },
              prev_hash: '0'.repeat(64),
              entry_hash: 'a'.repeat(64),
              pqc_key_id: 'pqc-audit-v1',
              pqc_algorithm: 'ML-DSA-65',
              pqc_signature_b64: null,
              occurred_at: '2026-12-07T10:00:00Z',
            },
          ],
          total: 150,
          limit: 100,
          offset,
          has_more: offset === 0,
        });
      }),
    );

    renderAppAs('casey.admin', 'security');
    const auditSection = await screen.findByRole('region', {
      name: /post-quantum signed audit log/i,
    });

    // Open drawer and trigger a clipboard write failure.
    await user.click(
      await within(auditSection).findByRole('button', { name: /policy\.version\.approve/i }),
    );
    const drawer = await within(auditSection).findByTestId('audit-event-detail-drawer');
    await user.click(within(drawer).getByRole('button', { name: /copy actor id/i }));

    const alert = await within(drawer).findByRole('alert');
    expect(alert).toHaveTextContent(/clipboard unavailable/i);
    expect(alert).toHaveTextContent(/select and copy/i);
    expect(screen.getByTestId('live-announcer')).toHaveTextContent(/clipboard unavailable/i);

    // Changing a filter closes the stale drawer.
    await user.type(within(auditSection).getByLabelText(/^action$/i), 'policy.');
    expect(within(auditSection).queryByTestId('audit-event-detail-drawer')).not.toBeInTheDocument();

    // Re-open drawer, then Reset filters closes it.
    await user.click(
      await within(auditSection).findByRole('button', { name: /policy\.version\.approve/i }),
    );
    expect(
      await within(auditSection).findByTestId('audit-event-detail-drawer'),
    ).toBeInTheDocument();
    await user.click(within(auditSection).getByRole('button', { name: /reset filters/i }));
    expect(within(auditSection).queryByTestId('audit-event-detail-drawer')).not.toBeInTheDocument();

    // Re-open drawer, then switching pages closes it.
    await user.click(
      await within(auditSection).findByRole('button', { name: /policy\.version\.approve/i }),
    );
    expect(
      await within(auditSection).findByTestId('audit-event-detail-drawer'),
    ).toBeInTheDocument();
    const paginationNav = within(auditSection).getByRole('navigation', {
      name: /audit log pagination/i,
    });
    await user.click(within(paginationNav).getByRole('button', { name: /^older$/i }));
    expect(within(auditSection).queryByTestId('audit-event-detail-drawer')).not.toBeInTheDocument();
    expect(await within(auditSection).findByText('auth.login')).toBeInTheDocument();
  });

  it('debounces rapid Action and Resource ID typing, flushes immediately on reset, and exports live filter values', async () => {
    const user = userEvent.setup({ delay: null });
    const auditRequests: Array<{ action: string | null; resourceId: string | null }> = [];
    const exportRequests: Array<{ action: string | null; resourceId: string | null }> = [];

    const createObjectUrlSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-audit');
    const revokeObjectUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const anchorClickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => {});

    try {
      server.use(
        http.get(`${API_BASE}/audit`, ({ request }) => {
          const url = new URL(request.url);
          const action = url.searchParams.get('action');
          const resourceId = url.searchParams.get('resource_id');
          auditRequests.push({ action, resourceId });
          return HttpResponse.json({
            chain_valid: true,
            pqc_verified: true,
            entries: [
              {
                id: 'audit-debounce-1',
                seq: 1,
                actor_id: null,
                actor_role: 'admin',
                action: action ?? 'policy.version.approve',
                resource_kind: 'policy',
                resource_id: resourceId ?? 'res-default',
                metadata: {},
                prev_hash: '0'.repeat(64),
                entry_hash: 'b'.repeat(64),
                pqc_key_id: null,
                pqc_algorithm: null,
                pqc_signature_b64: null,
                occurred_at: '2026-12-07T10:00:00Z',
              },
            ],
            total: 1,
            limit: 100,
            offset: 0,
            has_more: false,
          });
        }),
        http.get(`${API_BASE}/audit/export`, ({ request }) => {
          const url = new URL(request.url);
          exportRequests.push({
            action: url.searchParams.get('action'),
            resourceId: url.searchParams.get('resource_id'),
          });
          return new HttpResponse('id,action\naudit-1,policy.approve\n', {
            status: 200,
            headers: { 'Content-Type': 'text/csv; charset=utf-8' },
          });
        }),
      );

      renderAppAs('casey.admin', 'security');
      const auditSection = await screen.findByRole('region', {
        name: /post-quantum signed audit log/i,
      });
      await within(auditSection).findByText('policy.version.approve');
      auditRequests.length = 0;

      // Rapidly type a 10-character action filter: must fire only 1 filtered request after 250 ms.
      const actionInput = within(auditSection).getByLabelText(/^action$/i);
      await user.type(actionInput, 'policy.app');

      // Immediately after typing, no filtered request should have been dispatched yet.
      expect(auditRequests).toHaveLength(0);

      await waitFor(() => {
        expect(auditRequests).toHaveLength(1);
      });
      expect(auditRequests[0]).toEqual({ action: 'policy.app', resourceId: null });

      // Rapidly type a 10-character resource ID and click Export CSV BEFORE the debounce settles:
      // export must send the live trimmed input value.
      auditRequests.length = 0;
      const resourceIdInput = within(auditSection).getByLabelText(/^resource id$/i);
      await user.type(resourceIdInput, 'resource-9');
      expect(auditRequests).toHaveLength(0);

      await user.click(within(auditSection).getByRole('button', { name: /export csv/i }));
      await waitFor(() => {
        expect(exportRequests).toHaveLength(1);
      });
      expect(exportRequests[0]).toEqual({ action: 'policy.app', resourceId: 'resource-9' });

      // After the debounce settles, exactly 1 filtered audit request is sent for resource-9
      // (exportAudit.onSuccess may separately refetch the active query before the timer fires).
      await waitFor(() => {
        expect(auditRequests.filter((r) => r.resourceId !== null)).toEqual([
          { action: 'policy.app', resourceId: 'resource-9' },
        ]);
      });

      // Clicking Reset filters flushes immediately without waiting for the 250 ms timer.
      auditRequests.length = 0;
      await user.click(within(auditSection).getByRole('button', { name: /reset filters/i }));
      await waitFor(
        () => {
          expect(auditRequests.some((r) => r.action === null && r.resourceId === null)).toBe(true);
        },
        { timeout: 150 },
      );
    } finally {
      createObjectUrlSpy.mockRestore();
      revokeObjectUrlSpy.mockRestore();
      anchorClickSpy.mockRestore();
    }
  });

  it('pins AuditEventDetailDrawer below --app-header-offset with constrained viewport height and scrollable body', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'security');

    const auditSection = await screen.findByRole('region', {
      name: /post-quantum signed audit log/i,
    });
    const bootstrapRow = await within(auditSection).findByRole('button', {
      name: /system\.pqc\.bootstrap/i,
    });
    await user.click(bootstrapRow);

    const stickyWrapper = await within(auditSection).findByTestId(
      'audit-detail-drawer-sticky-wrapper',
    );
    expect(stickyWrapper).toHaveClass(
      'lg:col-span-5',
      'lg:sticky',
      'lg:top-[calc(var(--app-header-offset,5rem)+1rem)]',
    );
    expect(stickyWrapper).not.toHaveClass('lg:top-4');

    const drawer = within(stickyWrapper).getByTestId('audit-event-detail-drawer');
    expect(drawer).toHaveClass(
      'flex',
      'flex-col',
      'lg:max-h-[calc(100dvh-var(--app-header-offset,5rem)-2rem)]',
    );

    const drawerBody = within(drawer).getByRole('region', { name: 'Audit event details body' });
    expect(drawerBody).toHaveAttribute('tabindex', '0');
    expect(drawerBody).toHaveClass('overflow-y-auto', 'flex-1', 'min-h-0');
  });

  it('dynamically updates VirtualizedAuditEntriesList scrollMargin on ResizeObserver, banner changes, and window resize fallback', async () => {
    const user = userEvent.setup();
    const manyEntries = Array.from({ length: 45 }, (_, index) => ({
      id: `audit-virt-${index + 1}`,
      seq: 45 - index,
      actor_id: '00000000-0000-4000-8000-000000000001',
      actor_role: 'admin',
      action: `policy.event.${index + 1}`,
      resource_kind: 'policy',
      resource_id: `pol-${index + 1}`,
      metadata: { reason: `Virtual row ${index + 1}` },
      prev_hash: '0'.repeat(64),
      entry_hash: String(index + 1)
        .padStart(64, 'a')
        .slice(0, 64),
      pqc_key_id: 'pqc-audit-v1',
      pqc_algorithm: 'ML-DSA-65',
      pqc_signature_b64: null,
      occurred_at: '2026-12-07T09:00:00Z',
    }));

    server.use(
      http.get(`${API_BASE}/audit`, () =>
        HttpResponse.json({
          chain_valid: true,
          pqc_verified: true,
          entries: manyEntries,
          total: manyEntries.length,
          limit: 100,
          offset: 0,
          has_more: false,
        }),
      ),
    );

    const originalResizeObserver = globalThis.ResizeObserver;
    let resizeCallbacks: Array<() => void> = [];
    const observedElements: Element[] = [];

    class MockResizeObserver {
      private readonly cb: () => void;
      constructor(cb: ResizeObserverCallback) {
        this.cb = () => cb([], this);
        resizeCallbacks.push(this.cb);
      }
      observe(target: Element) {
        observedElements.push(target);
      }
      unobserve() {}
      disconnect() {}
    }

    let currentOffsetTop = 240;
    const offsetTopSpy = vi
      .spyOn(HTMLElement.prototype, 'offsetTop', 'get')
      .mockImplementation(function (this: HTMLElement) {
        return this.getAttribute('data-testid') === 'virtualized-audit-entries-list'
          ? currentOffsetTop
          : 0;
      });

    try {
      globalThis.ResizeObserver = MockResizeObserver;

      const rendered = renderAppAs('casey.admin', 'security');
      const virtualList = await screen.findByTestId('virtualized-audit-entries-list');
      expect(virtualList).toHaveAttribute('data-scroll-margin', '240');
      expect(observedElements).toContain(virtualList);

      // Simulate banner height growth observed by ResizeObserver.
      currentOffsetTop = 336;
      act(() => {
        for (const cb of resizeCallbacks) {
          cb();
        }
      });
      await waitFor(() => {
        expect(virtualList).toHaveAttribute('data-scroll-margin', '336');
      });

      // Toggling row selection switches grid to lg:grid-cols-12 and re-syncs offsetTop.
      currentOffsetTop = 360;
      const firstRowButton = await screen.findByRole('button', { name: /#45.*policy\.event\.1/i });
      await user.click(firstRowButton);
      expect(await screen.findByTestId('audit-event-detail-drawer')).toBeInTheDocument();
      await waitFor(() => {
        expect(virtualList).toHaveAttribute('data-scroll-margin', '360');
      });

      // Closing the drawer returns to single-column layout and restores focus.
      currentOffsetTop = 336;
      await user.keyboard('{Escape}');
      expect(screen.queryByTestId('audit-event-detail-drawer')).not.toBeInTheDocument();
      await waitFor(() => {
        expect(virtualList).toHaveAttribute('data-scroll-margin', '336');
      });
      rendered.unmount();

      // Verify graceful fallback when ResizeObserver is unavailable in the environment.
      resizeCallbacks = [];
      (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = undefined;
      currentOffsetTop = 200;

      renderAppAs('casey.admin', 'security');
      const fallbackList = await screen.findByTestId('virtualized-audit-entries-list');
      expect(fallbackList).toHaveAttribute('data-scroll-margin', '200');

      currentOffsetTop = 290;
      act(() => {
        window.dispatchEvent(new Event('resize'));
      });
      await waitFor(() => {
        expect(fallbackList).toHaveAttribute('data-scroll-margin', '290');
      });

      // Mounting a server verification banner updates scrollMargin via effect dependencies.
      currentOffsetTop = 348;
      await user.click(screen.getByRole('button', { name: /server verify/i }));
      await waitFor(() => {
        expect(fallbackList).toHaveAttribute('data-scroll-margin', '348');
      });
    } finally {
      offsetTopSpy.mockRestore();
      globalThis.ResizeObserver = originalResizeObserver;
    }
  });

  it('hides the PQC posture banner while loading and on key load error, then displays it on Retry recovery', async () => {
    const user = userEvent.setup();
    let releasePqcKeys: (() => void) | null = null;
    const pqcKeysPending = new Promise<void>((resolve) => {
      releasePqcKeys = resolve;
    });

    server.use(
      http.get(`${API_BASE}/crypto/pqc-keys`, async () => {
        await pqcKeysPending;
        return HttpResponse.json(
          { error: { code: 'unavailable', message: 'PQC key store offline' } },
          { status: 503 },
        );
      }),
    );

    renderAppAs('casey.admin', 'security');

    expect(await screen.findByText(/loading post-quantum keys…/i)).toBeInTheDocument();
    expect(
      screen.queryByRole('region', { name: /post-quantum security posture/i }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText(/end-to-end nist post-quantum cryptography active/i),
    ).not.toBeInTheDocument();

    releasePqcKeys!();
    const errorBanner = await screen.findByTestId('pqc-keys-error-banner');
    expect(errorBanner).toHaveTextContent('Unable to load post-quantum keys.');
    expect(
      screen.queryByRole('region', { name: /post-quantum security posture/i }),
    ).not.toBeInTheDocument();

    server.resetHandlers();
    await user.click(within(errorBanner).getByRole('button', { name: /retry/i }));

    const posture = await screen.findByRole('region', { name: /post-quantum security posture/i });
    expect(posture).toHaveTextContent(/end-to-end nist post-quantum cryptography active/i);
    expect(within(posture).getByText(/KEM:/)).toBeInTheDocument();
    expect(within(posture).getByText(/DSA:/)).toBeInTheDocument();
  });

  it('shows explicit Server chain status for loading, query errors, integrity failure, and invalid filters', async () => {
    const user = userEvent.setup();
    let releaseAudit: (() => void) | null = null;
    const auditPending = new Promise<void>((resolve) => {
      releaseAudit = resolve;
    });

    server.use(
      http.get(`${API_BASE}/audit`, async () => {
        await auditPending;
        return HttpResponse.json(
          { error: { code: 'unavailable', message: 'Audit service unavailable' } },
          { status: 503 },
        );
      }),
    );

    const adminRender = renderAppAs('casey.admin', 'security');
    const auditSection = await screen.findByRole('region', {
      name: /post-quantum signed audit log/i,
    });

    expect(within(auditSection).getByText('Checking…')).toBeInTheDocument();

    releaseAudit!();
    expect(
      await within(auditSection).findByText('Unavailable (failed to load)'),
    ).toBeInTheDocument();
    expect(within(auditSection).queryByText('Checking…')).not.toBeInTheDocument();

    // Valid response with failed chain integrity still displays "Integrity check failed".
    server.use(
      http.get(`${API_BASE}/audit`, () =>
        HttpResponse.json({
          chain_valid: false,
          pqc_verified: true,
          entries: [],
          total: 0,
          limit: 100,
          offset: 0,
          has_more: false,
        }),
      ),
    );
    await user.click(within(auditSection).getByRole('button', { name: /^retry$/i }));
    expect(await within(auditSection).findByText('Integrity check failed')).toBeInTheDocument();

    // Invalid date range pauses audit queries and shows "Paused (invalid filters)".
    await user.type(within(auditSection).getByLabelText(/start date/i), '2026-12-20');
    await user.type(within(auditSection).getByLabelText(/end date/i), '2026-12-01');
    expect(within(auditSection).getByText('Paused (invalid filters)')).toBeInTheDocument();
    expect(within(auditSection).queryByText('Checking…')).not.toBeInTheDocument();
    adminRender.unmount();

    // Invalid actor UUID for a user without users:manage also shows "Paused (invalid filters)".
    server.resetHandlers();
    renderAppAs('morgan.approver', 'security');
    const approverAuditSection = await screen.findByRole('region', {
      name: /post-quantum signed audit log/i,
    });
    await within(approverAuditSection).findByText('Intact & PQC-signed');

    await user.type(within(approverAuditSection).getByLabelText(/^actor$/i), 'not-a-uuid');
    expect(within(approverAuditSection).getByText('Paused (invalid filters)')).toBeInTheDocument();
    expect(within(approverAuditSection).queryByText('Checking…')).not.toBeInTheDocument();
  });

  it('surfaces inline user directory error with Retry while preserving fallback options and unknown selected actor', async () => {
    const user = userEvent.setup();
    const unknownActorUuid = '00000000-0000-4000-8000-000000009999';

    server.use(
      http.get(`${API_BASE}/users`, () =>
        HttpResponse.json(
          { error: { code: 'unavailable', message: 'User directory unavailable' } },
          { status: 503 },
        ),
      ),
      http.get(`${API_BASE}/audit`, () =>
        HttpResponse.json({
          chain_valid: true,
          pqc_verified: true,
          entries: [
            {
              id: 'evt-unknown-actor',
              seq: 1,
              actor_id: unknownActorUuid,
              actor_role: 'approver',
              action: 'policy.version.approve',
              resource_kind: 'policy',
              resource_id: 'pol-1',
              metadata: {},
              prev_hash: '0'.repeat(64),
              entry_hash: '1'.repeat(64),
              pqc_key_id: 'pqc-audit-v1',
              pqc_algorithm: 'ML-DSA-65',
              pqc_signature_b64: null,
              occurred_at: '2026-12-07T09:00:00Z',
            },
          ],
          total: 1,
          limit: 100,
          offset: 0,
          has_more: false,
        }),
      ),
    );

    renderAppAs('casey.admin', 'security');
    const auditSection = await screen.findByRole('region', {
      name: /post-quantum signed audit log/i,
    });
    const filterBar = within(auditSection).getByRole('search', { name: /filter audit log/i });

    const dirAlert = await within(filterBar).findByTestId('audit-directory-filter-error');
    expect(dirAlert).toHaveAttribute('role', 'alert');
    expect(dirAlert).toHaveTextContent('Unable to load user directory for actor filters.');

    // Actor filter switches to a manual UUID TextInput with UUID validation while usersQuery fails.
    const actorInput = within(filterBar).getByLabelText(/^actor$/i);
    expect(actorInput.tagName).toBe('INPUT');
    expect(actorInput).toHaveAttribute('placeholder', 'Actor UUID');

    await user.type(actorInput, 'not-a-uuid');
    expect(
      within(filterBar).getByText('Enter a valid actor UUID (8-4-4-4-12 hex format).'),
    ).toBeInTheDocument();
    await user.clear(actorInput);

    // Filtering by an actor UUID from the detail drawer populates and preserves the UUID input while usersQuery is failed.
    await user.click(
      await within(auditSection).findByRole('button', { name: /policy\.version\.approve/i }),
    );
    const drawer = await within(auditSection).findByTestId('audit-event-detail-drawer');
    await user.click(within(drawer).getByRole('button', { name: /filter by actor/i }));
    expect(actorInput).toHaveValue(unknownActorUuid);

    // Retry recovers user directory options, clears the inline alert, and reverts Actor to a Select preserving the UUID.
    server.resetHandlers();
    await user.click(within(dirAlert).getByRole('button', { name: /^retry$/i }));
    await waitFor(() => {
      expect(
        within(filterBar).queryByTestId('audit-directory-filter-error'),
      ).not.toBeInTheDocument();
    });
    const actorSelect = within(filterBar).getByLabelText(/^actor$/i);
    expect(actorSelect.tagName).toBe('SELECT');
    expect(actorSelect).toHaveValue(unknownActorUuid);
    expect(
      await within(actorSelect).findByRole('option', { name: /morgan\.approver/i }),
    ).toBeInTheDocument();
  });

  it('surfaces inline roles and combined directory filter errors with Retry while preserving default role options', async () => {
    const user = userEvent.setup();

    server.use(
      http.get(`${API_BASE}/roles`, () =>
        HttpResponse.json(
          { error: { code: 'unavailable', message: 'Roles catalog unavailable' } },
          { status: 503 },
        ),
      ),
    );

    const rolesOnlyRender = renderAppAs('casey.admin', 'security');
    const filterBar = await screen.findByRole('search', { name: /filter audit log/i });

    const rolesAlert = await within(filterBar).findByTestId('audit-directory-filter-error');
    expect(rolesAlert).toHaveAttribute('role', 'alert');
    expect(rolesAlert).toHaveTextContent('Unable to load custom roles for actor role filters.');

    // Fallback default roles remain selectable.
    const actorRoleSelect = within(filterBar).getByLabelText(/^actor role$/i);
    expect(within(actorRoleSelect).getByRole('option', { name: 'All roles' })).toBeInTheDocument();
    expect(within(actorRoleSelect).getByRole('option', { name: 'Admin' })).toBeInTheDocument();

    server.use(
      http.get(`${API_BASE}/roles`, () =>
        HttpResponse.json([
          {
            id: '00000000-0000-4000-8002-000000000099',
            name: 'compliance_auditor',
            display_name: 'Compliance Auditor',
            description: 'Custom read-only compliance auditor role',
            is_builtin: false,
            permissions: ['audit:read'],
            user_count: 1,
            created_at: '2026-12-06T00:00:00Z',
            updated_at: '2026-12-06T00:00:00Z',
          },
        ]),
      ),
    );
    await user.click(within(rolesAlert).getByRole('button', { name: /^retry$/i }));
    await waitFor(() => {
      expect(
        within(filterBar).queryByTestId('audit-directory-filter-error'),
      ).not.toBeInTheDocument();
    });
    expect(
      await within(actorRoleSelect).findByRole('option', { name: /compliance auditor/i }),
    ).toBeInTheDocument();
    rolesOnlyRender.unmount();

    // When both users and roles queries fail, a single combined alert retries both.
    server.use(
      http.get(`${API_BASE}/users`, () =>
        HttpResponse.json(
          { error: { code: 'unavailable', message: 'Users down' } },
          { status: 503 },
        ),
      ),
      http.get(`${API_BASE}/roles`, () =>
        HttpResponse.json(
          { error: { code: 'unavailable', message: 'Roles down' } },
          { status: 503 },
        ),
      ),
    );

    renderAppAs('casey.admin', 'security');
    const combinedFilterBar = await screen.findByRole('search', { name: /filter audit log/i });
    const combinedAlert = await within(combinedFilterBar).findByTestId(
      'audit-directory-filter-error',
    );
    await waitFor(() => {
      expect(combinedAlert).toHaveTextContent(
        'Unable to load user directory and custom roles for actor filters.',
      );
    });

    server.resetHandlers();
    await user.click(within(combinedAlert).getByRole('button', { name: /^retry$/i }));
    await waitFor(() => {
      expect(
        within(combinedFilterBar).queryByTestId('audit-directory-filter-error'),
      ).not.toBeInTheDocument();
    });
    expect(
      await within(within(combinedFilterBar).getByLabelText(/^actor$/i)).findByRole('option', {
        name: /morgan\.approver/i,
      }),
    ).toBeInTheDocument();
  });

  it('restores focus to filter controls on quick-filter actions and to the audit heading when closing a drawer whose row trigger detached', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'security');

    const auditSection = await screen.findByRole('region', {
      name: /post-quantum signed audit log/i,
    });
    const firstRow = await within(auditSection).findByRole('button', {
      name: /policy\.version\.approve/i,
    });

    // 1. Filter by actor closes drawer and focuses the Actor filter control.
    await user.click(firstRow);
    const drawer1 = await within(auditSection).findByTestId('audit-event-detail-drawer');
    const filterByActorBtn = within(drawer1).getByRole('button', { name: /filter by actor/i });
    filterByActorBtn.focus();
    await user.keyboard('{Enter}');
    expect(within(auditSection).queryByTestId('audit-event-detail-drawer')).not.toBeInTheDocument();
    expect(within(auditSection).getByLabelText(/^actor$/i)).toHaveFocus();

    // Reset filters and open the drawer again.
    await user.click(within(auditSection).getByRole('button', { name: /reset filters/i }));
    const rowAfterReset = await within(auditSection).findByRole('button', {
      name: /policy\.version\.approve/i,
    });

    // 2. Filter by resource closes drawer and focuses the Resource filter control.
    await user.click(rowAfterReset);
    const drawer2 = await within(auditSection).findByTestId('audit-event-detail-drawer');
    const filterByResourceBtn = within(drawer2).getByRole('button', {
      name: /filter by resource/i,
    });
    filterByResourceBtn.focus();
    await user.keyboard('{Enter}');
    expect(within(auditSection).queryByTestId('audit-event-detail-drawer')).not.toBeInTheDocument();
    expect(within(auditSection).getByLabelText(/^resource$/i)).toHaveFocus();

    // 3. Closing the detail drawer after its virtualized row trigger detaches restores focus to the audit heading.
    await user.click(within(auditSection).getByRole('button', { name: /reset filters/i }));
    const rowToDetach = await within(auditSection).findByRole('button', {
      name: /policy\.version\.approve/i,
    });
    await user.click(rowToDetach);
    const drawer3 = await within(auditSection).findByTestId('audit-event-detail-drawer');

    // Simulate the virtualizer unmounting the original trigger row during scroll.
    const origIsConnected = Object.getOwnPropertyDescriptor(Node.prototype, 'isConnected');
    Object.defineProperty(rowToDetach, 'isConnected', { configurable: true, value: false });
    try {
      const closeBtn = within(drawer3).getByRole('button', { name: /close audit event details/i });
      closeBtn.focus();
      await user.keyboard('{Enter}');
      expect(
        within(auditSection).queryByTestId('audit-event-detail-drawer'),
      ).not.toBeInTheDocument();
      const auditHeading = within(auditSection).getByRole('heading', {
        name: /tamper-evident audit log/i,
      });
      expect(auditHeading).toHaveFocus();
      expect(document.activeElement).not.toBe(document.body);
    } finally {
      if (origIsConnected) {
        Object.defineProperty(rowToDetach, 'isConnected', origIsConnected);
      } else {
        delete (rowToDetach as unknown as Record<string, unknown>).isConnected;
      }
    }
  });

  it('restores focus to the Action filter on toolbar reset, empty-state reset, and empty-state page return', async () => {
    const user = userEvent.setup();
    server.use(
      http.get(`${API_BASE}/audit`, ({ request }) => {
        const url = new URL(request.url);
        const offset = Number.parseInt(url.searchParams.get('offset') ?? '0', 10);
        const resourceKind = url.searchParams.get('resource_kind');
        const entries =
          resourceKind === 'glossary' || offset > 0
            ? []
            : [
                {
                  id: 'audit-focus-page-1-entry',
                  seq: 150,
                  actor_id: null,
                  actor_role: 'admin',
                  action: 'audit.focus.event',
                  resource_kind: 'doc',
                  resource_id: 'dbo.focus_doc',
                  metadata: {},
                  prev_hash: '0'.repeat(64),
                  entry_hash: 'a'.repeat(64),
                  pqc_key_id: null,
                  pqc_algorithm: null,
                  pqc_signature_b64: null,
                  occurred_at: '2026-12-07T09:00:00Z',
                },
              ];

        return HttpResponse.json({
          chain_valid: true,
          pqc_verified: true,
          entries,
          total: resourceKind === 'glossary' ? 0 : 150,
          limit: 100,
          offset,
          has_more: resourceKind !== 'glossary' && offset === 0,
        });
      }),
    );

    renderAppAs('casey.admin', 'security');
    const auditSection = await screen.findByRole('region', {
      name: /post-quantum signed audit log/i,
    });
    const filterBar = within(auditSection).getByRole('search', { name: /filter audit log/i });
    const actionInput = within(filterBar).getByLabelText(/^action$/i);
    const resourceInput = within(filterBar).getByLabelText(/^resource$/i);

    expect(await within(auditSection).findByText('audit.focus.event')).toBeInTheDocument();

    // 1. Toolbar Reset filters moves focus to #audit-filter-action instead of dropping to document.body.
    await user.type(resourceInput, 'doc');
    const toolbarResetBtn = within(filterBar).getByRole('button', { name: /^reset filters$/i });
    expect(toolbarResetBtn).toBeEnabled();
    toolbarResetBtn.focus();
    await user.keyboard('{Enter}');
    expect(toolbarResetBtn).toBeDisabled();
    expect(actionInput).toHaveFocus();
    expect(document.activeElement).not.toBe(document.body);

    // 2. Empty-state Reset filters moves focus to #audit-filter-action before unmounting.
    await user.type(resourceInput, 'glossary');
    expect(
      await within(auditSection).findByText(/no audit entries match the current filters/i),
    ).toBeInTheDocument();
    const resetButtons = within(auditSection).getAllByRole('button', { name: /^reset filters$/i });
    const emptyStateResetBtn = resetButtons.find((btn) => !filterBar.contains(btn));
    expect(emptyStateResetBtn).toBeDefined();
    emptyStateResetBtn!.focus();
    await user.keyboard('{Enter}');
    await waitFor(() => {
      expect(
        within(auditSection).queryByText(/no audit entries match the current filters/i),
      ).not.toBeInTheDocument();
    });
    expect(actionInput).toHaveFocus();
    expect(document.activeElement).not.toBe(document.body);

    // 3. Empty-state Return to first page moves focus to #audit-filter-action before unmounting.
    const paginationNav = await within(auditSection).findByRole('navigation', {
      name: /audit log pagination/i,
    });
    await user.click(within(paginationNav).getByRole('button', { name: /^older$/i }));
    const returnFirstPageBtn = await within(auditSection).findByRole('button', {
      name: /return to first page/i,
    });
    returnFirstPageBtn.focus();
    await user.keyboard('{Enter}');
    await waitFor(() => {
      expect(
        within(auditSection).queryByRole('button', { name: /return to first page/i }),
      ).not.toBeInTheDocument();
    });
    expect(actionInput).toHaveFocus();
    expect(document.activeElement).not.toBe(document.body);
  });

  it('keeps focus on directory Retry while pending, ignores duplicate keyboard activation, and restores focus to Actor on recovery', async () => {
    const user = userEvent.setup();
    let allowRetry = false;
    let retryRequestCount = 0;
    let resolveRetry: (() => void) | null = null;

    server.use(
      http.get(`${API_BASE}/users`, async () => {
        if (!allowRetry) {
          return HttpResponse.json(
            { error: { code: 'unavailable', message: 'Directory unavailable' } },
            { status: 503 },
          );
        }
        retryRequestCount += 1;
        await new Promise<void>((resolve) => {
          resolveRetry = resolve;
        });
        return HttpResponse.json([
          {
            id: '00000000-0000-4000-8001-000000000001',
            username: 'morgan.approver',
            display_name: 'Morgan Approver',
            roles: ['approver'],
            active: true,
            created_at: '2026-12-06T00:00:00Z',
            updated_at: '2026-12-06T00:00:00Z',
          },
        ]);
      }),
    );

    renderAppAs('casey.admin', 'security');
    const filterBar = await screen.findByRole('search', { name: /filter audit log/i });
    const dirAlert = await within(filterBar).findByTestId('audit-directory-filter-error');
    const retryBtn = within(dirAlert).getByRole('button', { name: /^retry$/i });

    allowRetry = true;
    retryBtn.focus();
    expect(retryBtn).toHaveFocus();
    await user.keyboard('{Enter}');

    await waitFor(() => {
      expect(retryRequestCount).toBe(1);
    });
    await waitFor(() => {
      expect(retryBtn).toHaveAttribute('aria-disabled', 'true');
    });
    expect(retryBtn).toHaveAttribute('aria-busy', 'true');
    expect(retryBtn).not.toBeDisabled();
    expect(retryBtn).toHaveTextContent('Retrying…');
    expect(retryBtn).toHaveFocus();
    expect(retryRequestCount).toBe(1);

    // Repeated Enter and Space activations while aria-disabled must not trigger duplicate refetches.
    await user.keyboard('{Enter}');
    await user.keyboard(' ');
    expect(retryRequestCount).toBe(1);
    expect(retryBtn).toHaveFocus();

    // Resolving recovery unmounts the alert and restores focus to the Actor filter control.
    act(() => {
      resolveRetry?.();
    });
    await waitFor(() => {
      expect(
        within(filterBar).queryByTestId('audit-directory-filter-error'),
      ).not.toBeInTheDocument();
    });
    const actorSelect = within(filterBar).getByLabelText(/^actor$/i);
    expect(actorSelect.tagName).toBe('SELECT');
    expect(actorSelect).toHaveFocus();
    expect(document.activeElement).not.toBe(document.body);
  });

  it('keeps focus inside the PQC rotation modal while pending and after rotation fails', async () => {
    const user = userEvent.setup();
    let rotateRequestCount = 0;
    let resolveRotate: (() => void) | null = null;

    server.use(
      http.post(`${API_BASE}/crypto/pqc-keys/rotate`, async () => {
        rotateRequestCount += 1;
        await new Promise<void>((resolve) => {
          resolveRotate = resolve;
        });
        return HttpResponse.json(
          { error: { code: 'internal', message: 'HSM signing unit temporarily unavailable' } },
          { status: 500 },
        );
      }),
    );

    window.history.replaceState(null, '', '/keys?tab=pqc');
    renderAppAs('casey.admin');

    const rotateForm = await screen.findByRole('form', { name: /rotate post-quantum keys/i });
    await user.type(
      within(rotateForm).getByLabelText(/rotation justification/i),
      'Emergency HSM rotation test',
    );
    await user.click(within(rotateForm).getByRole('button', { name: /rotate pqc keys/i }));

    const confirmDialog = await screen.findByRole('dialog', {
      name: /confirm global post-quantum key rotation/i,
    });
    const cancelBtn = within(confirmDialog).getByRole('button', { name: /^cancel$/i });
    const confirmBtn = within(confirmDialog).getByRole('button', {
      name: /confirm pqc rotation/i,
    });

    confirmBtn.focus();
    await user.keyboard('{Enter}');

    await waitFor(() => {
      expect(confirmBtn).toHaveAttribute('aria-disabled', 'true');
    });
    expect(confirmBtn).toHaveAttribute('aria-busy', 'true');
    expect(confirmBtn).not.toBeDisabled();
    expect(confirmBtn).toHaveTextContent('Rotating…');
    expect(confirmBtn).toHaveFocus();
    expect(cancelBtn).toHaveAttribute('aria-disabled', 'true');
    expect(cancelBtn).not.toBeDisabled();
    expect(rotateRequestCount).toBe(1);

    // Repeated Enter and Space activations while pending do not submit duplicate rotations.
    await user.keyboard('{Enter}');
    await user.keyboard(' ');
    expect(rotateRequestCount).toBe(1);
    expect(confirmBtn).toHaveFocus();

    // Failing rotation keeps the dialog open and leaves focus on Confirm PQC Rotation inside the modal.
    act(() => {
      resolveRotate?.();
    });
    const modalAlert = await within(confirmDialog).findByRole('alert');
    expect(modalAlert).toHaveTextContent(/hsm signing unit temporarily unavailable/i);
    expect(confirmBtn).not.toHaveAttribute('aria-disabled');
    expect(confirmBtn).not.toHaveAttribute('aria-busy');
    expect(confirmBtn).toHaveFocus();
    expect(confirmDialog.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(document.body);
  });

  it.each([
    {
      tab: 'pqc',
      expectedPath: '/keys',
      waitForPanel: () => screen.findByRole('region', { name: /active post-quantum keys/i }),
    },
    {
      tab: 'notifications',
      expectedPath: '/alerts',
      waitForPanel: () => screen.findByRole('heading', { level: 2, name: /new alert channel/i }),
    },
    {
      tab: 'system',
      expectedPath: '/system',
      waitForPanel: () => screen.findByTestId('system-status-panel'),
    },
  ] as const)(
    'redirects legacy /security?tab=$tab to $expectedPath, skips /audit, /users, and /roles requests, and fetches on demand when navigating to Audit Log',
    async ({ tab, expectedPath, waitForPanel }) => {
      const user = userEvent.setup();
      let auditRequests = 0;
      let usersRequests = 0;
      let rolesRequests = 0;

      const onRequest = ({ request }: { request: Request }) => {
        const { pathname } = new URL(request.url);
        if (pathname === `${API_BASE}/audit`) auditRequests += 1;
        if (pathname === `${API_BASE}/users`) usersRequests += 1;
        if (pathname === `${API_BASE}/roles`) rolesRequests += 1;
      };
      server.events.on('request:start', onRequest);

      try {
        window.history.replaceState(null, '', `/security?tab=${tab}`);
        renderAppAs('casey.admin');

        expect(await waitForPanel()).toBeInTheDocument();
        expect(window.location.pathname).toBe(expectedPath);

        expect(auditRequests).toBe(0);
        expect(usersRequests).toBe(0);
        expect(rolesRequests).toBe(0);

        const nav = screen.getByRole('navigation', { name: 'Primary navigation' });
        await user.click(within(nav).getByRole('link', { name: /audit log/i }));

        expect(await screen.findByText('system.pqc.bootstrap')).toBeInTheDocument();
        await waitFor(() => {
          expect(auditRequests).toBeGreaterThanOrEqual(1);
          expect(usersRequests).toBeGreaterThanOrEqual(1);
          expect(rolesRequests).toBeGreaterThanOrEqual(1);
        });
        expect(screen.getByLabelText(/^actor$/i).tagName).toBe('SELECT');
      } finally {
        server.events.removeListener('request:start', onRequest);
        window.history.replaceState(null, '', '/');
      }
    },
  );

  it('does not refetch /audit immediately when rotating PQC keys on /keys?tab=pqc, and fetches fresh entries when returning to Audit Log', async () => {
    const user = userEvent.setup();
    let auditRequests = 0;

    const onRequest = ({ request }: { request: Request }) => {
      const { pathname } = new URL(request.url);
      if (pathname === `${API_BASE}/audit`) auditRequests += 1;
    };
    server.events.on('request:start', onRequest);

    try {
      // Load Audit Log first so the ['audit'] query is cached before navigating to Keys -> Post-Quantum Keys.
      renderAppAs('casey.admin', 'security');
      expect(await screen.findByText('system.pqc.bootstrap')).toBeInTheDocument();
      const auditRequestsBeforePqc = auditRequests;
      expect(auditRequestsBeforePqc).toBeGreaterThanOrEqual(1);

      const nav = screen.getByRole('navigation', { name: 'Primary navigation' });
      await user.click(within(nav).getByRole('link', { name: /keys & secrets/i }));
      await user.click(await screen.findByRole('tab', { name: /^post-quantum keys$/i }));
      const rotateForm = await screen.findByRole('form', { name: /rotate post-quantum keys/i });

      const reasonInput = within(rotateForm).getByLabelText(/rotation justification/i);
      await user.click(reasonInput);
      await user.paste('Deferred audit refetch check');
      await user.click(within(rotateForm).getByRole('button', { name: /rotate pqc keys/i }));

      const confirmDialog = await screen.findByRole('dialog', {
        name: /confirm global post-quantum key rotation/i,
      });
      await user.click(
        within(confirmDialog).getByRole('button', { name: /confirm pqc rotation/i }),
      );

      expect(await screen.findByText(/rotated pqc keys cleanly/i)).toBeInTheDocument();
      // Rotating keys invalidates ['audit'], but must not trigger an immediate refetch while Keys is active.
      expect(auditRequests).toBe(auditRequestsBeforePqc);

      await user.click(within(nav).getByRole('link', { name: /audit log/i }));
      await waitFor(() => {
        expect(auditRequests).toBeGreaterThan(auditRequestsBeforePqc);
      });
      expect(await screen.findByText('pqc.keys.rotate')).toBeInTheDocument();
    } finally {
      server.events.removeListener('request:start', onRequest);
      window.history.replaceState(null, '', '/');
    }
  });

  it('supports filtering all synced backend resource kinds via searchable datalist and exposes completed action suggestions', async () => {
    const user = userEvent.setup();
    const queriedResources: Array<string | null> = [];

    server.use(
      http.get(`${API_BASE}/audit`, ({ request }) => {
        const url = new URL(request.url);
        queriedResources.push(url.searchParams.get('resource_kind'));
        return HttpResponse.json({
          chain_valid: true,
          pqc_verified: true,
          entries: [],
          total: 0,
          limit: 100,
          offset: 0,
          has_more: false,
        });
      }),
    );

    renderAppAs('casey.admin', 'security');
    const auditSection = await screen.findByRole('region', {
      name: /post-quantum signed audit log/i,
    });

    const resourceInput = within(auditSection).getByLabelText(/^resource$/i);
    expect(resourceInput.tagName).toBe('INPUT');
    expect(resourceInput).toHaveAttribute('type', 'search');
    expect(resourceInput).toHaveAttribute('list', 'audit-resource-options');

    const syncedResources = [
      'group',
      'notification_delivery',
      'oauth_application',
      'pipeline_table_watermark',
      'pipeline_tag',
      'probe_job',
      'run_partition',
      'runtime_setting',
      'sample_dataset',
      'scim_group',
      'scim_token',
      'session',
      'signup_settings',
      'transform_preset',
      'usage_report',
      'user_invitation',
      'worker',
    ];

    const resourceDatalist = document.getElementById('audit-resource-options');
    expect(resourceDatalist).not.toBeNull();
    const resourceValues = Array.from(resourceDatalist!.querySelectorAll('option')).map(
      (opt) => opt.getAttribute('value') ?? '',
    );
    expect(resourceValues.every((value) => value.trim().length > 0)).toBe(true);
    expect(resourceValues).toEqual(expect.arrayContaining(syncedResources));
    expect(resourceValues).toEqual([...resourceValues].sort((a, b) => a.localeCompare(b)));

    for (const resourceKind of ['usage_report', 'oauth_application', 'worker']) {
      await user.clear(resourceInput);
      await user.type(resourceInput, resourceKind);
      expect(resourceInput).toHaveValue(resourceKind);
      await waitFor(() => {
        expect(queriedResources).toContain(resourceKind);
      });
    }

    const actionDatalist = document.getElementById('audit-action-options');
    expect(actionDatalist).not.toBeNull();
    const actionValues = Array.from(actionDatalist!.querySelectorAll('option')).map(
      (opt) => opt.getAttribute('value') ?? '',
    );
    expect(actionValues).toEqual([...actionValues].sort((a, b) => a.localeCompare(b)));
    expect(actionValues).toEqual(
      expect.arrayContaining([
        'auth.application.create',
        'auth.application.revoke',
        'auth.application.rotate_secret',
        'auth.application.update',
        'auth.oauth.token_failed',
        'auth.oauth.token_issued',
        'auth.oidc.login',
        'auth.password_reset.confirm',
        'auth.password_reset.request',
        'discovery.cancel',
        'group.create',
        'group.delete',
        'group.member.add',
        'group.member.remove',
        'group.roles.update',
        'group.update',
        'key.delete',
        'key.update',
        'onboarding.sample_dataset.delete',
        'onboarding.sample_dataset.seed',
        'partition.timeout',
        'pipeline.clone',
        'pipeline.watermark_reset',
        'pipeline.watermark_updated',
        'pipeline_tag.create',
        'policy.archive',
        'policy.detach',
        'policy.sync_parent',
        'probe.complete',
        'run.diagnostic_logs.download',
        'run.diagnostic_logs.view',
        'run.failed',
        'run.reset_partition_checkpoint',
        'run.retry_failed',
        'run.timeout',
        'schema_change.acknowledge',
        'schema_change.detected',
        'schema_change.resolve',
        'scim.group.created',
        'scim.group.deleted',
        'scim.group.mapping_updated',
        'scim.group.member_added',
        'scim.group.member_removed',
        'scim.group.updated',
        'scim.token.created',
        'scim.token.revoked',
        'scim.user.created',
        'scim.user.deactivated',
        'scim.user.deleted',
        'scim.user.updated',
        'settings.signup.update',
        'system.settings.override',
        'system.settings.reset',
        'transform_preset.create',
        'transform_preset.propagate',
        'usage.export',
        'user.invitation.create',
        'user.invitation.redeem',
        'user.signup',
      ]),
    );
  });

  it('allows typing unlisted resource kinds, ignores whitespace-only resource input, and flushes immediately when cleared', async () => {
    const user = userEvent.setup();
    const queriedResources: Array<string | null> = [];

    server.use(
      http.get(`${API_BASE}/audit`, ({ request }) => {
        const url = new URL(request.url);
        queriedResources.push(url.searchParams.get('resource_kind'));
        return HttpResponse.json({
          chain_valid: true,
          pqc_verified: true,
          entries: [],
          total: 0,
          limit: 100,
          offset: 0,
          has_more: false,
        });
      }),
    );

    renderAppAs('casey.admin', 'security');
    const auditSection = await screen.findByRole('region', {
      name: /post-quantum signed audit log/i,
    });
    const filterBar = within(auditSection).getByRole('search', { name: /filter audit log/i });
    const resourceInput = within(filterBar).getByLabelText(/^resource$/i);
    const resetBtn = within(filterBar).getByRole('button', { name: /^reset filters$/i });

    await waitFor(() => {
      expect(queriedResources.length).toBeGreaterThanOrEqual(1);
    });
    const initialCount = queriedResources.length;

    // Whitespace-only input must not activate filters or trigger a resource_kind query.
    await user.type(resourceInput, '   ');
    expect(resetBtn).toBeDisabled();
    expect(queriedResources).toHaveLength(initialCount);

    // Typing an unlisted future resource kind trims and queries GET /api/audit with resource_kind.
    await user.clear(resourceInput);
    await user.type(resourceInput, '  future_compliance_artifact  ');
    expect(resetBtn).toBeEnabled();
    await waitFor(() => {
      expect(queriedResources).toContain('future_compliance_artifact');
    });

    // Clearing flushes immediately and queries without resource_kind.
    const countBeforeClear = queriedResources.length;
    await user.clear(resourceInput);
    expect(resetBtn).toBeDisabled();
    await waitFor(() => {
      expect(queriedResources.length).toBeGreaterThan(countBeforeClear);
      expect(queriedResources.at(-1)).toBeNull();
    });
  });

  it('merges observed resource kinds and actions dynamically, retains unlisted resourceFilter on Filter by resource, and clears it on Reset filters', async () => {
    const user = userEvent.setup();
    const queriedResources: Array<string | null> = [];
    let includeUnlistedEntry = true;

    server.use(
      http.get(`${API_BASE}/audit`, ({ request }) => {
        const url = new URL(request.url);
        const resourceKind = url.searchParams.get('resource_kind');
        queriedResources.push(resourceKind);

        if (resourceKind === 'retention_policy') {
          return HttpResponse.json({
            chain_valid: true,
            pqc_verified: true,
            entries: [],
            total: 0,
            limit: 100,
            offset: 0,
            has_more: false,
          });
        }

        const entries = [
          ...(includeUnlistedEntry
            ? [
                {
                  id: 'evt-future-resource',
                  seq: 2,
                  actor_id: '00000000-0000-4000-8000-000000000001',
                  actor_role: 'admin',
                  action: '  retention_policy.enforce  ',
                  resource_kind: '  retention_policy  ',
                  resource_id: 'ret_pol_01',
                  metadata: { reason: 'Quarterly retention sweep' },
                  prev_hash: '1'.repeat(64),
                  entry_hash: '2'.repeat(64),
                  pqc_key_id: 'pqc-audit-v1',
                  pqc_algorithm: 'ML-DSA-65',
                  pqc_signature_b64: 'sig-future',
                  occurred_at: '2026-12-08T10:00:00Z',
                },
                {
                  id: 'evt-blank-fields',
                  seq: 1,
                  actor_id: null,
                  actor_role: 'system',
                  action: '   ',
                  resource_kind: '   ',
                  resource_id: 'blank_01',
                  metadata: {},
                  prev_hash: '0'.repeat(64),
                  entry_hash: '1'.repeat(64),
                  pqc_key_id: 'pqc-audit-v1',
                  pqc_algorithm: 'ML-DSA-65',
                  pqc_signature_b64: 'sig-blank',
                  occurred_at: '2026-12-08T09:00:00Z',
                },
              ]
            : [
                {
                  id: 'evt-standard-policy',
                  seq: 3,
                  actor_id: '00000000-0000-4000-8000-000000000001',
                  actor_role: 'admin',
                  action: 'policy.update',
                  resource_kind: 'policy',
                  resource_id: 'pol_01',
                  metadata: {},
                  prev_hash: '2'.repeat(64),
                  entry_hash: '3'.repeat(64),
                  pqc_key_id: 'pqc-audit-v1',
                  pqc_algorithm: 'ML-DSA-65',
                  pqc_signature_b64: 'sig-policy',
                  occurred_at: '2026-12-08T11:00:00Z',
                },
              ]),
        ];

        return HttpResponse.json({
          chain_valid: true,
          pqc_verified: true,
          entries,
          total: entries.length,
          limit: 100,
          offset: 0,
          has_more: false,
        });
      }),
    );

    renderAppAs('casey.admin', 'security');
    const auditSection = await screen.findByRole('region', {
      name: /post-quantum signed audit log/i,
    });

    const futureRow = await within(auditSection).findByRole('button', {
      name: /retention_policy\.enforce/i,
    });

    const resourceInput = within(auditSection).getByLabelText(/^resource$/i);
    const getResourceDatalistValues = () => {
      const resourceDatalist = document.getElementById('audit-resource-options');
      expect(resourceDatalist).not.toBeNull();
      return Array.from(resourceDatalist!.querySelectorAll('option')).map(
        (opt) => opt.getAttribute('value') ?? '',
      );
    };
    const initialResourceValues = getResourceDatalistValues();
    expect(initialResourceValues).toContain('retention_policy');

    // Whitespace-only resource_kind must not create a blank datalist option.
    expect(initialResourceValues.every((value) => value.trim().length > 0)).toBe(true);

    // Observed action is trimmed and merged into the datalist without adding blank entries.
    const datalist = document.getElementById('audit-action-options');
    expect(datalist).not.toBeNull();
    const actionValues = Array.from(datalist!.querySelectorAll('option')).map(
      (opt) => opt.getAttribute('value') ?? '',
    );
    expect(actionValues).toContain('retention_policy.enforce');
    expect(actionValues.every((value) => value.trim().length > 0)).toBe(true);

    // Filter by resource on the unlisted kind: even with 0 returned entries, input and datalist keep the active value.
    await user.click(futureRow);
    const drawer = await within(auditSection).findByTestId('audit-event-detail-drawer');
    includeUnlistedEntry = false;
    await user.click(within(drawer).getByRole('button', { name: /filter by resource/i }));

    await waitFor(() => {
      expect(queriedResources).toContain('retention_policy');
    });
    expect(resourceInput).toHaveValue('retention_policy');
    expect(getResourceDatalistValues()).toContain('retention_policy');
    expect(within(auditSection).getByLabelText(/^resource id$/i)).toHaveValue('ret_pol_01');
    expect(resourceInput).toHaveFocus();

    // Reset filters removes the transient unlisted option when it is no longer in loaded entries.
    const filterToolbar = within(auditSection).getByRole('search', { name: /filter audit log/i });
    await user.click(within(filterToolbar).getByRole('button', { name: /reset filters/i }));
    await within(auditSection).findByRole('button', { name: /policy\.update/i });

    expect(resourceInput).toHaveValue('');
    expect(getResourceDatalistValues()).not.toContain('retention_policy');
  });

  it('keeps keyboard focus on Server verify, Export CSV, and Export JSON while pending and suppresses duplicate activations', async () => {
    const user = userEvent.setup();
    const createObjectUrlSpy = vi
      .spyOn(URL, 'createObjectURL')
      .mockReturnValue('blob:mock-audit-export');
    const revokeObjectUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const anchorClickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => {});

    let verifyCalls = 0;
    const verifyGate: { finish: (() => void) | null } = { finish: null };
    let exportCalls = 0;
    const exportGate: { finish: (() => void) | null } = { finish: null };

    server.use(
      http.get(`${API_BASE}/audit/verify`, () => {
        verifyCalls += 1;
        return new Promise<Response>((resolve) => {
          verifyGate.finish = () => {
            resolve(
              HttpResponse.json({
                chain_valid: true,
                pqc_signatures_valid: true,
                entries_checked: 4,
                signed_entries: 4,
                algorithm: 'ML-DSA-65',
                error: null,
              }),
            );
          };
        });
      }),
      http.get(`${API_BASE}/audit/export`, ({ request }) => {
        exportCalls += 1;
        const format = new URL(request.url).searchParams.get('format') ?? 'csv';
        return new Promise<Response>((resolve) => {
          exportGate.finish = () => {
            if (format === 'json') {
              resolve(
                new HttpResponse('[]', {
                  status: 200,
                  headers: {
                    'Content-Type': 'application/json',
                    'Content-Disposition': 'attachment; filename="unbak-audit-log.json"',
                  },
                }),
              );
              return;
            }
            resolve(
              new HttpResponse('seq,action\r\n1,policy.update\r\n', {
                status: 200,
                headers: {
                  'Content-Type': 'text/csv; charset=utf-8',
                  'Content-Disposition': 'attachment; filename="unbak-audit-log.csv"',
                },
              }),
            );
          };
        });
      }),
    );

    try {
      renderAppAs('casey.admin', 'security');
      const auditSection = await screen.findByRole('region', {
        name: /post-quantum signed audit log/i,
      });
      await within(auditSection).findByText(/intact & pqc-signed/i);

      // 1. Server verify keeps focus with aria-disabled + aria-busy and ignores duplicate activations.
      const serverVerifyBtn = within(auditSection).getByRole('button', { name: /server verify/i });
      serverVerifyBtn.focus();
      await user.keyboard('{Enter}');

      await waitFor(() => {
        expect(serverVerifyBtn).toHaveAttribute('aria-busy', 'true');
      });
      expect(serverVerifyBtn).toHaveTextContent('Verifying…');
      expect(serverVerifyBtn).not.toBeDisabled();
      expect(serverVerifyBtn).toHaveAttribute('aria-disabled', 'true');
      expect(serverVerifyBtn).toHaveFocus();

      await user.click(serverVerifyBtn);
      await user.keyboard('{Enter}');
      expect(verifyCalls).toBe(1);
      expect(serverVerifyBtn).toHaveFocus();

      verifyGate.finish?.();
      await waitFor(() => {
        expect(serverVerifyBtn).toHaveTextContent('Server verify');
      });
      expect(serverVerifyBtn).not.toHaveAttribute('aria-disabled');
      expect(serverVerifyBtn).not.toHaveAttribute('aria-busy');
      expect(serverVerifyBtn).toHaveFocus();

      // 2. Export CSV keeps focus while pending, natively disables sibling Export JSON, and blocks duplicates.
      const exportCsvBtn = within(auditSection).getByRole('button', { name: /export csv/i });
      const exportJsonBtn = within(auditSection).getByRole('button', { name: /export json/i });
      exportCsvBtn.focus();
      await user.keyboard('{Enter}');

      await waitFor(() => {
        expect(exportCsvBtn).toHaveAttribute('aria-busy', 'true');
      });
      expect(exportCsvBtn).toHaveTextContent('Exporting…');
      expect(exportCsvBtn).not.toBeDisabled();
      expect(exportCsvBtn).toHaveAttribute('aria-disabled', 'true');
      expect(exportCsvBtn).toHaveFocus();
      expect(exportJsonBtn).toBeDisabled();

      await user.click(exportCsvBtn);
      await user.keyboard('{Enter}');
      expect(exportCalls).toBe(1);
      expect(exportCsvBtn).toHaveFocus();

      exportGate.finish?.();
      await waitFor(() => {
        expect(exportCsvBtn).toHaveTextContent('Export CSV');
      });
      expect(exportCsvBtn).not.toHaveAttribute('aria-disabled');
      expect(exportCsvBtn).not.toHaveAttribute('aria-busy');
      expect(exportJsonBtn).toBeEnabled();
      expect(exportCsvBtn).toHaveFocus();

      // 3. Export JSON keeps focus while pending, natively disables sibling Export CSV, and blocks duplicates.
      exportJsonBtn.focus();
      await user.keyboard('{Enter}');

      await waitFor(() => {
        expect(exportJsonBtn).toHaveAttribute('aria-busy', 'true');
      });
      expect(exportJsonBtn).toHaveTextContent('Exporting…');
      expect(exportJsonBtn).not.toBeDisabled();
      expect(exportJsonBtn).toHaveAttribute('aria-disabled', 'true');
      expect(exportJsonBtn).toHaveFocus();
      expect(exportCsvBtn).toBeDisabled();

      await user.click(exportJsonBtn);
      await user.keyboard('{Enter}');
      expect(exportCalls).toBe(2);
      expect(exportJsonBtn).toHaveFocus();

      exportGate.finish?.();
      await waitFor(() => {
        expect(exportJsonBtn).toHaveTextContent('Export JSON');
      });
      expect(exportJsonBtn).not.toHaveAttribute('aria-disabled');
      expect(exportJsonBtn).not.toHaveAttribute('aria-busy');
      expect(exportCsvBtn).toBeEnabled();
      expect(exportJsonBtn).toHaveFocus();
    } finally {
      createObjectUrlSpy.mockRestore();
      revokeObjectUrlSpy.mockRestore();
      anchorClickSpy.mockRestore();
    }
  });

  it('filters audit records by status, renders status badges and error callout in drawer, forwards status to exports, and resets cleanly', async () => {
    const user = userEvent.setup();
    const seenAuditStatuses: Array<string | null> = [];
    const seenExportRequests: Array<{ format: string | null; status: string | null }> = [];
    const createObjectUrlSpy = vi
      .spyOn(URL, 'createObjectURL')
      .mockReturnValue('blob:mock-status-export');
    const revokeObjectUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const anchorClickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => {});

    const allEntries = [
      {
        id: 'audit-status-2',
        seq: 2,
        actor_id: '00000000-0000-4000-8000-000000000111',
        actor_role: 'operator',
        action: 'run.commit_rejected',
        resource_kind: 'run',
        resource_id: 'run_4812_failed',
        status: 'failed' as const,
        error_message: 'Canary scanner detected unmasked value in column ssn',
        metadata: { gate: 'canary', table: 'dbo.patients' },
        prev_hash: '1'.repeat(64),
        entry_hash: '2'.repeat(64),
        pqc_key_id: 'pqc-audit-v1',
        pqc_algorithm: 'ML-DSA-65',
        pqc_signature_b64: null,
        occurred_at: '2026-12-07T10:05:00Z',
      },
      {
        id: 'audit-status-1',
        seq: 1,
        actor_id: '00000000-0000-4000-8000-000000000222',
        actor_role: 'admin',
        action: 'policy.version.approve',
        resource_kind: 'policy_version',
        resource_id: 'pol_v2_approved',
        status: 'succeeded' as const,
        error_message: null,
        metadata: { comment: 'Approved for staging' },
        prev_hash: '0'.repeat(64),
        entry_hash: '1'.repeat(64),
        pqc_key_id: 'pqc-audit-v1',
        pqc_algorithm: 'ML-DSA-65',
        pqc_signature_b64: null,
        occurred_at: '2026-12-07T09:00:00Z',
      },
    ];

    try {
      server.use(
        http.get(`${API_BASE}/audit`, ({ request }) => {
          const url = new URL(request.url);
          const status = url.searchParams.get('status');
          seenAuditStatuses.push(status);
          const filtered = status ? allEntries.filter((e) => e.status === status) : allEntries;
          return HttpResponse.json({
            chain_valid: true,
            pqc_verified: true,
            entries: filtered,
            total: filtered.length,
            limit: 100,
            offset: 0,
            has_more: false,
          });
        }),
        http.get(`${API_BASE}/audit/export`, ({ request }) => {
          const url = new URL(request.url);
          const format = url.searchParams.get('format');
          seenExportRequests.push({
            format,
            status: url.searchParams.get('status'),
          });
          return new HttpResponse(
            format === 'json' ? '[]' : 'seq,action,status,error_message\r\n',
            {
              status: 200,
              headers: {
                'Content-Type': format === 'json' ? 'application/json' : 'text/csv; charset=utf-8',
                'Content-Disposition': `attachment; filename="audit.${format ?? 'csv'}"`,
              },
            },
          );
        }),
      );

      renderAppAs('casey.admin', 'security');
      const auditSection = await screen.findByRole('region', {
        name: /post-quantum signed audit log/i,
      });

      const failedRow = await within(auditSection).findByRole('button', {
        name: /run\.commit_rejected/i,
      });
      const succeededRow = within(auditSection).getByRole('button', {
        name: /policy\.version\.approve/i,
      });

      // Row badges reflect entry status.
      expect(within(failedRow).getByText('Failed')).toBeInTheDocument();
      expect(within(succeededRow).getByText('Succeeded')).toBeInTheDocument();

      // Opening the failed row shows Status and rose Error message callout in the drawer.
      await user.click(failedRow);
      const failedDrawer = await within(auditSection).findByTestId('audit-event-detail-drawer');
      expect(within(failedDrawer).getByText('Failed')).toBeInTheDocument();
      expect(within(failedDrawer).getByTestId('audit-detail-error-message')).toHaveTextContent(
        'Canary scanner detected unmasked value in column ssn',
      );

      // Opening the succeeded row shows Succeeded status and omits the error callout.
      await user.click(succeededRow);
      const succeededDrawer = await within(auditSection).findByTestId('audit-event-detail-drawer');
      expect(within(succeededDrawer).getByText('Succeeded')).toBeInTheDocument();
      expect(
        within(succeededDrawer).queryByTestId('audit-detail-error-message'),
      ).not.toBeInTheDocument();

      // Filtering by Status = Failed queries ?status=failed, closes drawer, and forwards to exports.
      const statusSelect = within(auditSection).getByLabelText(/^status$/i);
      await user.selectOptions(statusSelect, 'failed');

      await waitFor(() => {
        expect(seenAuditStatuses).toContain('failed');
      });
      expect(
        within(auditSection).queryByTestId('audit-event-detail-drawer'),
      ).not.toBeInTheDocument();
      await waitFor(() => {
        expect(
          within(auditSection).queryByRole('button', { name: /policy\.version\.approve/i }),
        ).not.toBeInTheDocument();
      });
      expect(
        within(auditSection).getByRole('button', { name: /run\.commit_rejected/i }),
      ).toBeInTheDocument();

      await user.click(within(auditSection).getByRole('button', { name: /export csv/i }));
      await user.click(within(auditSection).getByRole('button', { name: /export json/i }));

      await waitFor(() => {
        expect(seenExportRequests).toContainEqual({ format: 'csv', status: 'failed' });
        expect(seenExportRequests).toContainEqual({ format: 'json', status: 'failed' });
      });

      // Reset filters clears Status back to All statuses and restores both entries.
      await user.click(within(auditSection).getByRole('button', { name: /reset filters/i }));
      expect(statusSelect).toHaveValue('');
      expect(
        await within(auditSection).findByRole('button', { name: /policy\.version\.approve/i }),
      ).toBeInTheDocument();
      expect(
        within(auditSection).getByRole('button', { name: /run\.commit_rejected/i }),
      ).toBeInTheDocument();
    } finally {
      createObjectUrlSpy.mockRestore();
      revokeObjectUrlSpy.mockRestore();
      anchorClickSpy.mockRestore();
    }
  });

  it('restores keyboard focus inside audit log pagination across uncached page loads, page boundaries, and error unmounts', async () => {
    const user = userEvent.setup();
    let resolvePage2: (() => void) | null = null;
    let shouldDeferPage2 = true;
    let failPage2 = false;

    const makePageEntry = (offset: number, order: string) => ({
      id: `audit-${order}-offset-${offset}`,
      seq: 300 - offset,
      actor_id: null,
      actor_role: 'admin',
      action: `audit.${order}.offset_${offset}`,
      resource_kind: 'doc',
      resource_id: `dbo.doc_${offset}`,
      metadata: {},
      prev_hash: '0'.repeat(64),
      entry_hash: 'a'.repeat(64),
      pqc_key_id: null,
      pqc_algorithm: null,
      pqc_signature_b64: null,
      occurred_at: '2026-12-07T09:00:00Z',
    });

    server.use(
      http.get(`${API_BASE}/audit`, async ({ request }) => {
        const url = new URL(request.url);
        const limit = Number.parseInt(url.searchParams.get('limit') ?? '100', 10);
        const offset = Number.parseInt(url.searchParams.get('offset') ?? '0', 10);
        const order = url.searchParams.get('order') ?? 'desc';
        const total = 250;

        if (offset === 100 && failPage2) {
          return HttpResponse.json(
            {
              error: {
                code: 'too_many_requests',
                message: 'Audit verification busy; please retry shortly.',
              },
            },
            { status: 429 },
          );
        }

        if (offset === 100 && shouldDeferPage2) {
          shouldDeferPage2 = false;
          await new Promise<void>((resolve) => {
            resolvePage2 = resolve;
          });
        }

        return HttpResponse.json({
          chain_valid: true,
          pqc_verified: true,
          entries: [makePageEntry(offset, order)],
          total,
          limit,
          offset,
          has_more: offset + limit < total,
        });
      }),
    );

    renderAppAs('morgan.approver', 'security');
    expect(await screen.findByText('audit.desc.offset_0')).toBeInTheDocument();

    // 1. Uncached Page 1 -> Page 2 via Older: pagination bar unmounts during loading, then focus returns to Older.
    const page1Nav = screen.getByRole('navigation', { name: /audit log pagination/i });
    const page1OlderBtn = within(page1Nav).getByRole('button', { name: /^older$/i });
    page1OlderBtn.focus();
    expect(page1OlderBtn).toHaveFocus();
    await user.keyboard('{Enter}');

    expect(await screen.findByText(/loading audit log/i)).toBeInTheDocument();
    expect(
      screen.queryByRole('navigation', { name: /audit log pagination/i }),
    ).not.toBeInTheDocument();

    resolvePage2!();
    expect(await screen.findByText('audit.desc.offset_100')).toBeInTheDocument();
    const page2Nav = screen.getByRole('navigation', { name: /audit log pagination/i });
    const page2OlderBtn = within(page2Nav).getByRole('button', { name: /^older$/i });
    await waitFor(() => {
      expect(page2OlderBtn).toHaveFocus();
    });

    // 2. Page 2 -> Page 3 (last-page boundary) via Older: Older disables, focus moves to Newer.
    await user.keyboard('{Enter}');
    expect(await screen.findByText('audit.desc.offset_200')).toBeInTheDocument();
    const page3Nav = screen.getByRole('navigation', { name: /audit log pagination/i });
    expect(within(page3Nav).getByRole('button', { name: /^older$/i })).toBeDisabled();
    const page3NewerBtn = within(page3Nav).getByRole('button', { name: /^newer$/i });
    await waitFor(() => {
      expect(page3NewerBtn).toHaveFocus();
    });

    // 3. Page 3 -> Page 1 (first-page boundary) via Newest: Newest & Newer disable, focus moves to Older.
    const page3NewestBtn = within(page3Nav).getByRole('button', { name: /^newest$/i });
    page3NewestBtn.focus();
    await user.keyboard('{Enter}');
    expect(await screen.findByText('audit.desc.offset_0')).toBeInTheDocument();
    const backToPage1Nav = screen.getByRole('navigation', { name: /audit log pagination/i });
    expect(within(backToPage1Nav).getByRole('button', { name: /^newest$/i })).toBeDisabled();
    await waitFor(() => {
      expect(within(backToPage1Nav).getByRole('button', { name: /^older$/i })).toHaveFocus();
    });

    // 4. Page 1 -> Page 3 (last-page boundary) via Oldest: Oldest & Older disable, focus moves to Newer.
    const page1OldestBtn = within(backToPage1Nav).getByRole('button', { name: /^oldest$/i });
    page1OldestBtn.focus();
    await user.keyboard('{Enter}');
    expect(await screen.findByText('audit.desc.offset_200')).toBeInTheDocument();
    const backToPage3Nav = screen.getByRole('navigation', { name: /audit log pagination/i });
    expect(within(backToPage3Nav).getByRole('button', { name: /^oldest$/i })).toBeDisabled();
    await waitFor(() => {
      expect(within(backToPage3Nav).getByRole('button', { name: /^newer$/i })).toHaveFocus();
    });

    // 5. Page 3 -> Page 2 -> Page 1 via Newer: stays on Newer on Page 2, then moves to Older on Page 1.
    await user.keyboard('{Enter}');
    expect(await screen.findByText('audit.desc.offset_100')).toBeInTheDocument();
    const midPage2Nav = screen.getByRole('navigation', { name: /audit log pagination/i });
    await waitFor(() => {
      expect(within(midPage2Nav).getByRole('button', { name: /^newer$/i })).toHaveFocus();
    });
    await user.keyboard('{Enter}');
    expect(await screen.findByText('audit.desc.offset_0')).toBeInTheDocument();
    const finalPage1Nav = screen.getByRole('navigation', { name: /audit log pagination/i });
    await waitFor(() => {
      expect(within(finalPage1Nav).getByRole('button', { name: /^older$/i })).toHaveFocus();
    });

    // 6. Error unmount fallback: switch to asc (uncached) and fail page 2 so pagination unmounts.
    failPage2 = true;
    await user.selectOptions(screen.getByLabelText(/^sort order$/i), 'asc');
    expect(await screen.findByText('audit.asc.offset_0')).toBeInTheDocument();
    const ascPage1Nav = screen.getByRole('navigation', { name: /audit log pagination/i });
    const ascNextBtn = within(ascPage1Nav).getByRole('button', { name: /^next$/i });
    ascNextBtn.focus();
    await user.keyboard('{Enter}');
    expect(await screen.findByRole('alert')).toHaveTextContent(/audit verification busy/i);
    await waitFor(() => {
      expect(
        screen.getByRole('heading', { level: 2, name: /tamper-evident audit log/i }),
      ).toHaveFocus();
    });
  });

  it('politely announces settled filter, sort, and pagination updates via live-announcer without announcing on initial render', async () => {
    const user = userEvent.setup();
    const actorUuid = '11111111-1111-4111-8111-111111111111';

    server.use(
      http.get(`${API_BASE}/audit`, ({ request }) => {
        const url = new URL(request.url);
        const limit = Number.parseInt(url.searchParams.get('limit') ?? '100', 10);
        const offset = Number.parseInt(url.searchParams.get('offset') ?? '0', 10);
        const order = url.searchParams.get('order') ?? 'desc';
        const action = url.searchParams.get('action');
        const status = url.searchParams.get('status');
        const actorId = url.searchParams.get('actor_id');
        const resourceKind = url.searchParams.get('resource_kind');

        if (action === 'nonexistent.action') {
          return HttpResponse.json({
            chain_valid: true,
            pqc_verified: true,
            entries: [],
            total: 0,
            limit,
            offset: 0,
            has_more: false,
          });
        }

        if (status === 'failed') {
          return HttpResponse.json({
            chain_valid: true,
            pqc_verified: true,
            entries: [
              {
                id: 'audit-failed-1',
                seq: 149,
                actor_id: actorUuid,
                actor_role: 'operator',
                action: 'run.commit_rejected',
                status: 'failed',
                error_message: 'Canary leak detected',
                resource_kind: 'run',
                resource_id: 'run-42',
                metadata: {},
                prev_hash: '0'.repeat(64),
                entry_hash: 'e'.repeat(64),
                pqc_key_id: null,
                pqc_algorithm: null,
                pqc_signature_b64: null,
                occurred_at: '2026-12-07T09:05:00Z',
              },
            ],
            total: 1,
            limit,
            offset: 0,
            has_more: false,
          });
        }

        if (actorId === actorUuid || resourceKind === 'run') {
          return HttpResponse.json({
            chain_valid: true,
            pqc_verified: true,
            entries: [
              {
                id: 'audit-quick-filter-1',
                seq: 148,
                actor_id: actorUuid,
                actor_role: 'operator',
                action: 'run.start',
                resource_kind: 'run',
                resource_id: 'run-42',
                metadata: {},
                prev_hash: '0'.repeat(64),
                entry_hash: 'f'.repeat(64),
                pqc_key_id: null,
                pqc_algorithm: null,
                pqc_signature_b64: null,
                occurred_at: '2026-12-07T09:04:00Z',
              },
            ],
            total: 1,
            limit,
            offset: 0,
            has_more: false,
          });
        }

        return HttpResponse.json({
          chain_valid: true,
          pqc_verified: true,
          entries: [
            {
              id: `audit-${order}-${offset}`,
              seq: order === 'asc' ? offset + 1 : 150 - offset,
              actor_id: actorUuid,
              actor_role: 'admin',
              action: `audit.${order}.page_${offset}`,
              resource_kind: 'run',
              resource_id: 'run-42',
              metadata: {},
              prev_hash: '0'.repeat(64),
              entry_hash: 'a'.repeat(64),
              pqc_key_id: null,
              pqc_algorithm: null,
              pqc_signature_b64: null,
              occurred_at: '2026-12-07T09:00:00Z',
            },
          ],
          total: 150,
          limit,
          offset,
          has_more: offset + limit < 150,
        });
      }),
    );

    renderAppAs('morgan.approver', 'security');
    expect(await screen.findByText('audit.desc.page_0')).toBeInTheDocument();

    // No announcement on initial render.
    const liveAnnouncer = screen.getByTestId('live-announcer');
    expect(liveAnnouncer).toHaveTextContent('');

    // Page change announces updated range, total, page, and sort order.
    const paginationNav = screen.getByRole('navigation', { name: /audit log pagination/i });
    await user.click(within(paginationNav).getByRole('button', { name: /^older$/i }));
    expect(await screen.findByText('audit.desc.page_100')).toBeInTheDocument();
    await waitFor(() => {
      expect(liveAnnouncer).toHaveTextContent(
        'Showing 101–101 of 150 audit entries, page 2 of 2, sorted newest first.',
      );
    });

    // Sort order change announces updated sort order and page 1 range.
    await user.selectOptions(screen.getByLabelText(/^sort order$/i), 'asc');
    expect(await screen.findByText('audit.asc.page_0')).toBeInTheDocument();
    await waitFor(() => {
      expect(liveAnnouncer).toHaveTextContent(
        'Showing 1–1 of 150 audit entries, page 1 of 2, sorted oldest first.',
      );
    });

    // Filter change announces matching count.
    await user.selectOptions(screen.getByLabelText(/^status$/i), 'failed');
    expect(await screen.findByText('run.commit_rejected')).toBeInTheDocument();
    await waitFor(() => {
      expect(liveAnnouncer).toHaveTextContent(
        'Showing 1 matching audit entry, sorted oldest first.',
      );
    });

    // Debounced text filter with zero matches announces zero matching entries once settled.
    await user.type(screen.getByLabelText(/^action$/i), 'nonexistent.action');
    expect(
      await screen.findByText(/no audit entries match the current filters/i),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(liveAnnouncer).toHaveTextContent('No matching audit entries, sorted oldest first.');
    });

    // Reset filters announces restored entries and default newest-first sort order.
    await user.click(screen.getAllByRole('button', { name: /reset filters/i })[0]!);
    expect(await screen.findByText('audit.desc.page_0')).toBeInTheDocument();
    await waitFor(() => {
      expect(liveAnnouncer).toHaveTextContent(
        'Showing 1–1 of 150 audit entries, page 1 of 2, sorted newest first.',
      );
    });

    // Quick filter from detail drawer announces settled matching count.
    await user.click(screen.getByRole('button', { name: /audit\.desc\.page_0/i }));
    const drawer = await screen.findByTestId('audit-event-detail-drawer');
    await user.click(within(drawer).getByRole('button', { name: /filter by actor/i }));
    expect(await screen.findByText('run.start')).toBeInTheDocument();
    await waitFor(() => {
      expect(liveAnnouncer).toHaveTextContent(
        'Showing 1 matching audit entry, sorted newest first.',
      );
    });
  });

  it('exposes aliased actor UUID via sr-only text without hover-only title attributes or nested buttons', async () => {
    renderAppAs('casey.admin', 'security');

    expect(await screen.findByText('system.pqc.bootstrap')).toBeInTheDocument();

    const auditList = screen.getByRole('region', { name: /post-quantum signed audit log/i });
    const rowButtons = within(auditList)
      .getAllByRole('button')
      .filter((btn) => btn.hasAttribute('aria-pressed'));
    expect(rowButtons.length).toBeGreaterThan(0);

    for (const rowBtn of rowButtons) {
      expect(rowBtn.querySelectorAll('button')).toHaveLength(0);
      expect(rowBtn.querySelectorAll('span[title]')).toHaveLength(0);
    }

    const aliasedActorNotes = within(auditList).getAllByText(/\(Actor ID: [^)]+\)/);
    expect(aliasedActorNotes.length).toBeGreaterThan(0);
    for (const note of aliasedActorNotes) {
      expect(note).toHaveClass('sr-only');
    }
  });

  it('skips GET /api/users and GET /api/roles and renders no directory filter error banner for non-platform-admins', async () => {
    const usersSpy = vi.fn();
    const rolesSpy = vi.fn();
    server.use(
      http.get(`${API_BASE}/users`, () => {
        usersSpy();
        return HttpResponse.json(
          {
            error: { code: 'forbidden', message: 'endpoint requires platform administrator role' },
          },
          { status: 403 },
        );
      }),
      http.get(`${API_BASE}/roles`, () => {
        rolesSpy();
        return HttpResponse.json(
          {
            error: { code: 'forbidden', message: 'endpoint requires platform administrator role' },
          },
          { status: 403 },
        );
      }),
    );

    const patSession = issueMockSession('pat.viewer');
    const workspaceAdminSession = {
      ...patSession,
      user: {
        ...patSession.user,
        roles: ['admin'],
        permissions: ['audit:read', 'users:manage', 'roles:manage'] as Permission[],
        is_platform_admin: false,
        active_workspace_id: '00000000-0000-0000-0000-000000000002',
      },
    };

    render(<App initialSession={workspaceAdminSession} initialScreen="security" />);

    expect(await screen.findByText('system.pqc.bootstrap')).toBeInTheDocument();
    expect(
      screen.queryByText(/unable to load user directory|unable to load custom roles/i),
    ).not.toBeInTheDocument();
    expect(usersSpy).not.toHaveBeenCalled();
    expect(rolesSpy).not.toHaveBeenCalled();
  });
});
