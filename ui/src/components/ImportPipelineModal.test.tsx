import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../api/client';
import * as exportLib from '../lib/export';
import {
  CONN_CLAIMS,
  CONN_CLINICAL,
  POLICY_CLINICAL,
  SINK_CLICKHOUSE,
  SINK_ICEBERG,
} from '../mocks/data';
import { server } from '../mocks/server';
import { renderAppAs } from '../test/renderApp';
import { parsePipelineExportJson } from './ImportPipelineModal';

describe('parsePipelineExportJson', () => {
  const validBundle = {
    export_version: '1',
    pipeline: {
      name: 'prod-orders-to-staging',
      connection_id: '00000000-0000-4000-8000-000000000001',
      sink_id: '00000000-0000-4000-8000-000000000002',
      policy_id: '00000000-0000-4000-8000-000000000003',
      policy_version: 1,
      target_mode: 'raw',
      drift_policy: 'block_breaking',
    },
    references: {
      connection_name: 'postgres-prod',
      sink_name: 'clickhouse-staging',
      policy_name: 'customer-pii',
      tags: [],
    },
  };

  it('accepts a valid v1 pipeline export JSON string', () => {
    const result = parsePipelineExportJson(JSON.stringify(validBundle));
    expect(result.error).toBeNull();
    expect(result.exportBundle?.export_version).toBe('1');
    expect(result.fieldCount).toBe(7);
  });

  it('rejects malformed JSON', () => {
    const result = parsePipelineExportJson('{invalid');
    expect(result.exportBundle).toBeNull();
    expect(result.error).toMatch(/invalid json/i);
  });

  it('rejects unsupported export_version values', () => {
    const result = parsePipelineExportJson(JSON.stringify({ ...validBundle, export_version: '2' }));
    expect(result.exportBundle).toBeNull();
    expect(result.error).toMatch(/unsupported export_version "2"/i);
  });

  it('rejects prototype pollution keys', () => {
    const malicious = `{"export_version":"1","pipeline":{"name":"x","__proto__":{"polluted":true}}}`;
    const result = parsePipelineExportJson(malicious);
    expect(result.exportBundle).toBeNull();
    expect(result.error).toMatch(/disallowed property names/i);
  });

  it('rejects deeply nested payloads beyond the max depth cap', () => {
    let nested: Record<string, unknown> = { leaf: true };
    for (let i = 0; i < 40; i += 1) {
      nested = { child: nested };
    }
    const result = parsePipelineExportJson(
      JSON.stringify({
        ...validBundle,
        pipeline: { ...validBundle.pipeline, extra: nested },
      }),
    );
    expect(result.exportBundle).toBeNull();
    expect(result.error).toMatch(/maximum supported nesting depth/i);
  });

  it('rejects payloads larger than 1 MiB', () => {
    const huge = JSON.stringify({
      ...validBundle,
      pipeline: { ...validBundle.pipeline, name: 'a'.repeat(1024 * 1024 + 16) },
    });
    const result = parsePipelineExportJson(huge);
    expect(result.exportBundle).toBeNull();
    expect(result.error).toMatch(/1 MiB/i);
  });
});

describe('Pipelines JSON export and import UI', () => {
  it('allows viewers to export JSON while disabling Import JSON with a clear notice', async () => {
    const user = userEvent.setup();
    const downloadSpy = vi.spyOn(exportLib, 'triggerBlobDownload').mockImplementation(() => {});
    try {
      renderAppAs('pat.viewer', 'pipelines');

      const importBtn = await screen.findByRole('button', { name: /import json/i });
      expect(importBtn).toHaveAttribute('aria-disabled', 'true');

      const [exportBtn] = await screen.findAllByRole('button', {
        name: /^export json for /i,
      });
      expect(exportBtn).toBeDefined();
      expect(exportBtn).not.toBeDisabled();

      await user.click(exportBtn!);

      await waitFor(() => {
        expect(downloadSpy).toHaveBeenCalledTimes(1);
      });
      const [rawContent, filename, mimeType] = downloadSpy.mock.calls[0] ?? [];
      expect(typeof rawContent).toBe('string');
      expect(filename).toMatch(/\.json$/);
      expect(mimeType).toContain('application/json');
      const parsed = JSON.parse(rawContent as string) as {
        export_version: string;
        pipeline: { name: string };
      };
      expect(parsed.export_version).toBe('1');
      expect(parsed.pipeline.name.length).toBeGreaterThan(0);
    } finally {
      downloadSpy.mockRestore();
    }
  });

  it('lets an operator round-trip export and import JSON in create mode with schedule paused by default', async () => {
    const user = userEvent.setup();
    let exportedJson = '';
    const downloadSpy = vi.spyOn(exportLib, 'triggerBlobDownload').mockImplementation((content) => {
      exportedJson = typeof content === 'string' ? content : '';
    });

    try {
      renderAppAs('riley.operator', 'pipelines');

      const [exportBtn] = await screen.findAllByRole('button', {
        name: /^export json for /i,
      });
      await user.click(exportBtn!);
      await waitFor(() => expect(exportedJson).not.toBe(''));

      await user.click(screen.getByRole('button', { name: /import json/i }));
      const modal = await screen.findByTestId('import-pipeline-modal');

      await user.click(within(modal).getByRole('button', { name: /paste json/i }));
      const textarea = within(modal).getByLabelText(/pipeline export json/i);
      await user.click(textarea);
      await user.paste(exportedJson);

      await user.click(within(modal).getByRole('button', { name: /done editing/i }));
      expect(within(modal).getByText(/valid v1 config/i)).toBeInTheDocument();
      expect(within(modal).getByText(/all references resolved/i)).toBeInTheDocument();

      const pauseCheckbox = within(modal).getByRole('checkbox', {
        name: /keep schedule paused on import/i,
      });
      expect(pauseCheckbox).toBeChecked();

      const nameInput = within(modal).getByLabelText(/pipeline name/i);
      await user.clear(nameInput);
      await user.paste('clinical-restored-from-json');

      await user.click(within(modal).getByRole('button', { name: /import & create pipeline/i }));

      await waitFor(() => {
        expect(screen.queryByTestId('import-pipeline-modal')).not.toBeInTheDocument();
      });
      expect((await screen.findAllByText('clinical-restored-from-json')).length).toBeGreaterThan(0);
    } finally {
      downloadSpy.mockRestore();
    }
  });

  it('supports update mode in the import modal when targeting an existing pipeline', async () => {
    const user = userEvent.setup();
    let exportedJson = '';
    const downloadSpy = vi.spyOn(exportLib, 'triggerBlobDownload').mockImplementation((content) => {
      exportedJson = typeof content === 'string' ? content : '';
    });

    try {
      renderAppAs('riley.operator', 'pipelines');

      const [exportBtn] = await screen.findAllByRole('button', {
        name: /^export json for /i,
      });
      await user.click(exportBtn!);
      await waitFor(() => expect(exportedJson).not.toBe(''));

      await user.click(screen.getByRole('button', { name: /import json/i }));
      const modal = await screen.findByTestId('import-pipeline-modal');

      await user.click(within(modal).getByRole('button', { name: /update existing/i }));
      await user.click(within(modal).getByRole('button', { name: /paste json/i }));
      const textarea = within(modal).getByLabelText(/pipeline export json/i);
      await user.click(textarea);
      await user.paste(exportedJson);
      await user.click(within(modal).getByRole('button', { name: /done editing/i }));

      const nameInput = within(modal).getByLabelText(/pipeline name/i);
      await user.clear(nameInput);
      await user.paste('updated-from-json-export');

      await user.click(within(modal).getByRole('button', { name: /import & update pipeline/i }));

      await waitFor(() => {
        expect(screen.queryByTestId('import-pipeline-modal')).not.toBeInTheDocument();
      });
      expect((await screen.findAllByText('updated-from-json-export')).length).toBeGreaterThan(0);
    } finally {
      downloadSpy.mockRestore();
    }
  });

  it.each([
    {
      name: 'connections',
      path: `${API_BASE}/connections`,
      bannerTestId: 'import-connections-error-banner',
      expectedTitle: /unable to load source connections/i,
    },
    {
      name: 'sinks',
      path: `${API_BASE}/sinks`,
      bannerTestId: 'import-sinks-error-banner',
      expectedTitle: /unable to load target sinks/i,
    },
    {
      name: 'policies',
      path: `${API_BASE}/policies`,
      bannerTestId: 'import-policies-error-banner',
      expectedTitle: /unable to load policies/i,
    },
    {
      name: 'approved policy versions',
      path: `${API_BASE}/policies/:id/versions`,
      bannerTestId: 'import-policy-versions-error-banner',
      expectedTitle: /unable to load approved policy versions/i,
    },
  ])(
    'shows QueryErrorBanner with working Retry and disables submit when $name lookup returns 500',
    async ({ path, bannerTestId, expectedTitle }) => {
      const user = userEvent.setup();
      let exportedJson = '';
      const downloadSpy = vi
        .spyOn(exportLib, 'triggerBlobDownload')
        .mockImplementation((content) => {
          exportedJson = typeof content === 'string' ? content : '';
        });

      let failOnce = true;
      server.use(
        http.get(path, () => {
          if (failOnce) {
            return HttpResponse.json(
              { error: { code: 'internal', message: 'Temporary upstream failure' } },
              { status: 500 },
            );
          }
          return undefined;
        }),
      );

      try {
        renderAppAs('riley.operator', 'pipelines');

        const [exportBtn] = await screen.findAllByRole('button', {
          name: /^export json for /i,
        });
        await user.click(exportBtn!);
        await waitFor(() => expect(exportedJson).not.toBe(''));

        await user.click(screen.getByRole('button', { name: /import json/i }));
        const modal = await screen.findByTestId('import-pipeline-modal');

        await user.click(within(modal).getByRole('button', { name: /paste json/i }));
        const textarea = within(modal).getByLabelText(/pipeline export json/i);
        await user.click(textarea);
        await user.paste(exportedJson);
        await user.click(within(modal).getByRole('button', { name: /done editing/i }));

        // Set a custom pipeline name override to verify Retry preserves user overrides.
        const nameInput = within(modal).getByLabelText(/pipeline name/i);
        await user.clear(nameInput);
        await user.paste('preserved-after-retry');

        const banner = await within(modal).findByTestId(bannerTestId);
        expect(banner).toHaveAttribute('role', 'alert');
        expect(within(banner).getByText(expectedTitle)).toBeInTheDocument();
        expect(within(modal).getByText(/lookup error/i)).toBeInTheDocument();

        const submitBtn = within(modal).getByRole('button', { name: /import & create pipeline/i });
        expect(submitBtn).toBeDisabled();

        // Allow retry to succeed and click Retry.
        failOnce = false;
        await user.click(within(banner).getByRole('button', { name: /retry/i }));

        await waitFor(() => {
          expect(within(modal).queryByTestId(bannerTestId)).not.toBeInTheDocument();
        });
        expect(within(modal).getByText(/all references resolved/i)).toBeInTheDocument();
        expect(within(modal).getByLabelText(/pipeline name/i)).toHaveValue('preserved-after-retry');
        expect(submitBtn).not.toBeDisabled();
      } finally {
        downloadSpy.mockRestore();
      }
    },
  );

  it('displays all exported schedules, skipped tags notice, and invalidates pipeline-health-summary on import', async () => {
    const user = userEvent.setup();
    let exportedJson = '';
    const downloadSpy = vi.spyOn(exportLib, 'triggerBlobDownload').mockImplementation((content) => {
      exportedJson = typeof content === 'string' ? content : '';
    });

    let healthSummaryCalls = 0;
    server.use(
      http.get(`${API_BASE}/pipelines/health-summary`, () => {
        healthSummaryCalls += 1;
        return undefined;
      }),
    );

    try {
      renderAppAs('riley.operator', 'pipelines');

      const [exportBtn] = await screen.findAllByRole('button', {
        name: /^export json for /i,
      });
      await user.click(exportBtn!);
      await waitFor(() => expect(exportedJson).not.toBe(''));

      const parsed = JSON.parse(exportedJson) as {
        export_version: string;
        pipeline: Record<string, unknown>;
        references: { tags?: Array<{ id: string; name: string; color: string }> };
      };
      const existingTagIds = Array.isArray(parsed.pipeline.tag_ids)
        ? (parsed.pipeline.tag_ids as string[])
        : [];
      const existingTagRefs = parsed.references.tags ?? [];
      const missingTagId1 = '00000000-0000-4000-8000-000000000901';
      const missingTagId2 = '00000000-0000-4000-8000-000000000902';

      parsed.pipeline.schedules = [
        {
          label: 'Weekday hourly',
          cron: '0 * * * 1-5',
          timezone: 'America/New_York',
          enabled: true,
        },
        {
          label: 'Weekend full refresh',
          cron: '0 3 * * 6,0',
          timezone: 'UTC',
          enabled: true,
        },
      ];
      parsed.pipeline.tag_ids = [...existingTagIds, missingTagId1, missingTagId2];
      parsed.references.tags = [
        ...existingTagRefs,
        { id: missingTagId1, name: 'prod-tier-1', color: 'indigo' },
        { id: missingTagId2, name: 'finance-core', color: 'amber' },
      ];

      await user.click(screen.getByRole('button', { name: /import json/i }));
      const modal = await screen.findByTestId('import-pipeline-modal');

      await user.click(within(modal).getByRole('button', { name: /paste json/i }));
      const textarea = within(modal).getByLabelText(/pipeline export json/i);
      await user.click(textarea);
      await user.paste(JSON.stringify(parsed));
      await user.click(within(modal).getByRole('button', { name: /done editing/i }));

      // Multi-schedule preview under the pause checkbox.
      const pauseCheckbox = within(modal).getByRole('checkbox', {
        name: /keep all 2 schedules paused on import/i,
      });
      expect(pauseCheckbox).toBeChecked();
      const schedulesPreview = within(modal).getByTestId('import-schedules-preview');
      expect(
        within(schedulesPreview).getByText(/weekday hourly · 0 \* \* \* 1-5 · America\/New_York/i),
      ).toBeInTheDocument();
      expect(
        within(schedulesPreview).getByText(/weekend full refresh · 0 3 \* \* 6,0 · UTC/i),
      ).toBeInTheDocument();

      // Skipped tags warning notice (non-alert static notice).
      const skippedNotice = within(modal).getByTestId('import-skipped-tags-notice');
      expect(skippedNotice).not.toHaveAttribute('role', 'alert');
      expect(skippedNotice).toHaveTextContent(
        /2 exported tags not found in this workspace will be skipped/i,
      );
      expect(skippedNotice).toHaveTextContent(/prod-tier-1, finance-core/i);

      const callsBeforeSubmit = healthSummaryCalls;
      const nameInput = within(modal).getByLabelText(/pipeline name/i);
      await user.clear(nameInput);
      await user.paste('multi-schedule-imported-with-skipped-tags');

      await user.click(within(modal).getByRole('button', { name: /import & create pipeline/i }));

      await waitFor(() => {
        expect(screen.queryByTestId('import-pipeline-modal')).not.toBeInTheDocument();
      });
      await waitFor(() => {
        expect(healthSummaryCalls).toBeGreaterThan(callsBeforeSubmit);
      });
    } finally {
      downloadSpy.mockRestore();
    }
  });
});

describe('ImportPipelineModal accessibility', () => {
  const unresolvedBundle = {
    export_version: '1',
    pipeline: {
      name: 'cross-env-orders',
      connection_id: '00000000-0000-4000-8000-000000000091',
      sink_id: '00000000-0000-4000-8000-000000000092',
      policy_id: '00000000-0000-4000-8000-000000000093',
      policy_version: 1,
      target_mode: 'raw',
      drift_policy: 'block_breaking',
    },
  };

  async function openImportModal(user: ReturnType<typeof userEvent.setup>) {
    renderAppAs('riley.operator', 'pipelines');
    const importBtn = await screen.findByRole('button', { name: /import json/i });
    await user.click(importBtn);
    return screen.findByTestId('import-pipeline-modal');
  }

  it('excludes the hidden file input from keyboard tab order', async () => {
    const user = userEvent.setup();
    const modal = await openImportModal(user);

    const fileInput = within(modal).getByTestId<HTMLInputElement>('import-pipeline-file-input');
    expect(fileInput).toHaveAttribute('tabindex', '-1');
    expect(fileInput).toHaveAttribute('aria-hidden', 'true');
    expect(fileInput).toHaveClass('hidden');

    for (let i = 0; i < 12; i += 1) {
      await user.tab();
      expect(document.activeElement).not.toBe(fileInput);
      expect(modal.contains(document.activeElement)).toBe(true);
    }
  });

  it('restores keyboard focus across Paste JSON, Done editing, Edit JSON, and FileReader upload transitions', async () => {
    const user = userEvent.setup();
    const modal = await openImportModal(user);

    // 1. Paste JSON -> focuses #import-pipeline-json-textarea
    await user.click(within(modal).getByRole('button', { name: /paste json/i }));
    const textarea = within(modal).getByLabelText(/pipeline export json/i);
    await waitFor(() => {
      expect(document.activeElement).toBe(textarea);
    });

    await user.paste(JSON.stringify(unresolvedBundle));

    // 2. Done editing -> focuses loaded summary action (Replace file)
    await user.click(within(modal).getByRole('button', { name: /done editing/i }));
    const replaceButton = within(modal).getByRole('button', { name: /replace file/i });
    await waitFor(() => {
      expect(document.activeElement).toBe(replaceButton);
    });

    // 3. Edit JSON -> focuses #import-pipeline-json-textarea
    await user.click(within(modal).getByRole('button', { name: /edit json/i }));
    const reopenedTextarea = within(modal).getByLabelText(/pipeline export json/i);
    await waitFor(() => {
      expect(document.activeElement).toBe(reopenedTextarea);
    });

    // 4. Invalid file upload preserves pasted text, announces alert, and keeps focus on upload trigger
    const fileInput = within(modal).getByTestId<HTMLInputElement>('import-pipeline-file-input');
    const invalidFile = new File(['{not valid json'], 'broken.json', { type: 'application/json' });
    fireEvent.change(fileInput, { target: { files: [invalidFile] } });

    const alert = await within(modal).findByRole('alert');
    expect(alert).toHaveTextContent(/invalid json syntax/i);
    expect(reopenedTextarea).toHaveValue(JSON.stringify(unresolvedBundle));
    expect(document.activeElement).toBe(
      within(modal).getByRole('button', { name: /upload json file/i }),
    );

    // Oversized file upload also keeps focus on upload trigger and preserves pasted text
    const oversizedFile = new File(['x'], 'huge.json', { type: 'application/json' });
    Object.defineProperty(oversizedFile, 'size', { value: 1024 * 1024 + 1 });
    fireEvent.change(fileInput, { target: { files: [oversizedFile] } });

    expect(await within(modal).findByRole('alert')).toHaveTextContent(/1 MiB/i);
    expect(reopenedTextarea).toHaveValue(JSON.stringify(unresolvedBundle));
    expect(document.activeElement).toBe(
      within(modal).getByRole('button', { name: /upload json file/i }),
    );

    // 5. Valid file upload via reader.onload -> focuses Replace file and announces loaded file
    const validFile = new File([JSON.stringify(unresolvedBundle)], 'orders-export.json', {
      type: 'application/json',
    });
    fireEvent.change(fileInput, { target: { files: [validFile] } });

    const loadedReplaceButton = await within(modal).findByRole('button', { name: /replace file/i });
    await waitFor(() => {
      expect(document.activeElement).toBe(loadedReplaceButton);
    });
    expect(screen.getByTestId('live-announcer')).toHaveTextContent(/loaded orders-export\.json/i);
  });

  it('binds aria-invalid, aria-describedby, and required semantics and focuses the first invalid control on submit', async () => {
    const user = userEvent.setup();
    const modal = await openImportModal(user);

    // Check required semantics on #import-target-pipeline in update mode
    await user.click(within(modal).getByRole('button', { name: /update existing/i }));
    const targetPipelineSelect = within(modal).getByLabelText(/target pipeline to update/i);
    expect(targetPipelineSelect).toBeRequired();
    expect(targetPipelineSelect).toHaveAttribute('aria-required', 'true');
    await user.click(within(modal).getByRole('button', { name: /create new pipeline/i }));

    // Open paste editor and enter invalid JSON
    await user.click(within(modal).getByRole('button', { name: /paste json/i }));
    const textarea = within(modal).getByLabelText(/pipeline export json/i);
    expect(textarea).toBeRequired();
    expect(textarea).toHaveAttribute('aria-required', 'true');

    await user.paste('{bad-json');
    expect(textarea).toHaveAttribute('aria-invalid', 'true');
    const jsonErrorId = textarea.getAttribute('aria-describedby');
    expect(jsonErrorId).toBeTruthy();
    const jsonErrorEl = document.getElementById(jsonErrorId!);
    expect(jsonErrorEl).toHaveTextContent(/invalid json syntax/i);

    await user.click(within(modal).getByRole('button', { name: /import & create pipeline/i }));
    expect(document.activeElement).toBe(textarea);

    // Paste valid bundle with unresolved target bindings
    await user.clear(textarea);
    await user.paste(JSON.stringify(unresolvedBundle));
    await user.click(within(modal).getByRole('button', { name: /done editing/i }));

    const connectionSelect = within(modal).getByLabelText<HTMLSelectElement>(/source connection/i);
    const sinkSelect = within(modal).getByLabelText<HTMLSelectElement>(/target sink/i);
    const policySelect = within(modal).getByLabelText<HTMLSelectElement>(/approved policy$/i);
    const nameInput = within(modal).getByLabelText<HTMLInputElement>(/pipeline name/i);
    const versionSelect =
      within(modal).getByLabelText<HTMLSelectElement>(/approved policy version/i);

    for (const control of [connectionSelect, sinkSelect, policySelect, nameInput, versionSelect]) {
      expect(control).toBeRequired();
      expect(control).toHaveAttribute('aria-required', 'true');
    }

    // Policy version stays disabled with no spurious query error when no policy is selected
    expect(versionSelect).toBeDisabled();
    expect(within(modal).queryByText(/could not load approved policy versions/i)).toBeNull();

    // Submit with missing bindings -> marks invalid, links aria-describedby, focuses source connection
    await user.click(within(modal).getByRole('button', { name: /import & create pipeline/i }));
    expect(document.activeElement).toBe(connectionSelect);
    expect(connectionSelect).toHaveAttribute('aria-invalid', 'true');
    expect(sinkSelect).toHaveAttribute('aria-invalid', 'true');
    expect(policySelect).toHaveAttribute('aria-invalid', 'true');
    expect(versionSelect).toHaveAttribute('aria-invalid', 'true');

    const connErrId = connectionSelect.getAttribute('aria-describedby');
    expect(connErrId).toBeTruthy();
    expect(document.getElementById(connErrId!)).toHaveTextContent(/select a source connection/i);

    // Resolve connection -> submit focuses target sink
    await waitFor(() => expect(connectionSelect.options.length).toBeGreaterThan(1));
    await user.selectOptions(connectionSelect, connectionSelect.options[1]!.value);
    expect(connectionSelect).not.toHaveAttribute('aria-invalid', 'true');
    await user.click(within(modal).getByRole('button', { name: /import & create pipeline/i }));
    expect(document.activeElement).toBe(sinkSelect);

    // Resolve sink & policy, then clear pipeline name -> submit focuses pipeline name
    await waitFor(() => expect(sinkSelect.options.length).toBeGreaterThan(1));
    await user.selectOptions(sinkSelect, sinkSelect.options[1]!.value);
    await waitFor(() => expect(policySelect.options.length).toBeGreaterThan(1));
    await user.selectOptions(policySelect, policySelect.options[1]!.value);
    await waitFor(() => expect(versionSelect).not.toBeDisabled());

    await user.clear(nameInput);
    await user.click(within(modal).getByRole('button', { name: /import & create pipeline/i }));
    expect(document.activeElement).toBe(nameInput);
    expect(nameInput).toHaveAttribute('aria-invalid', 'true');
    const nameErrId = nameInput.getAttribute('aria-describedby');
    expect(nameErrId).toBeTruthy();
    expect(document.getElementById(nameErrId!)).toHaveTextContent(/pipeline name is required/i);
  });

  it('wires aria-controls on View JSON and exposes live status roles and announcements', async () => {
    const user = userEvent.setup();
    const modal = await openImportModal(user);

    await user.click(within(modal).getByRole('button', { name: /paste json/i }));
    const textarea = within(modal).getByLabelText(/pipeline export json/i);
    await waitFor(() => expect(document.activeElement).toBe(textarea));
    await user.paste(JSON.stringify(unresolvedBundle));
    await user.click(within(modal).getByRole('button', { name: /done editing/i }));

    // File summary and binding badge both expose role="status" + aria-live="polite"
    const statuses = within(modal).getAllByRole('status');
    const fileSummaryStatus = statuses.find((el) => /valid v1 config/i.test(el.textContent ?? ''));
    const bindingBadgeStatus = statuses.find((el) =>
      /select missing target bindings/i.test(el.textContent ?? ''),
    );
    expect(fileSummaryStatus).toBeDefined();
    expect(fileSummaryStatus).toHaveAttribute('aria-live', 'polite');
    expect(bindingBadgeStatus).toBeDefined();
    expect(bindingBadgeStatus).toHaveAttribute('aria-live', 'polite');

    // View JSON / Hide JSON disclosure wires conditional aria-controls
    const viewJsonButton = within(modal).getByRole('button', { name: /view json/i });
    expect(viewJsonButton).toHaveAttribute('aria-expanded', 'false');
    expect(viewJsonButton).not.toHaveAttribute('aria-controls');

    await user.click(viewJsonButton);
    const hideJsonButton = within(modal).getByRole('button', { name: /hide json/i });
    expect(hideJsonButton).toHaveAttribute('aria-expanded', 'true');
    const controlsId = hideJsonButton.getAttribute('aria-controls');
    expect(controlsId).toBeTruthy();

    const previewRegion = within(modal).getByRole('region', {
      name: /imported pipeline json preview/i,
    });
    expect(previewRegion).toHaveAttribute('id', controlsId);

    await user.click(hideJsonButton);
    expect(within(modal).getByRole('button', { name: /view json/i })).not.toHaveAttribute(
      'aria-controls',
    );

    // Changing a binding announces status via LiveAnnouncer
    const connectionSelect = within(modal).getByLabelText<HTMLSelectElement>(/source connection/i);
    await waitFor(() => expect(connectionSelect.options.length).toBeGreaterThan(1));
    await user.selectOptions(connectionSelect, connectionSelect.options[1]!.value);
    expect(screen.getByTestId('live-announcer')).toHaveTextContent(/target binding updated/i);
  });

  it('surfaces lookup query errors via QueryBackedSelect and recovers with Retry', async () => {
    const user = userEvent.setup();
    let failConnections = true;
    server.use(
      http.get(`${API_BASE}/connections`, ({ request }) => {
        if (failConnections) {
          return HttpResponse.json(
            { error: 'Connection catalog temporarily unavailable' },
            { status: 400 },
          );
        }
        return HttpResponse.json([
          {
            id: '00000000-0000-4000-8000-000000000091',
            name: 'recovered-postgres',
            source_type: 'postgres',
            status: 'healthy',
            created_at: '2026-01-01T00:00:00Z',
            updated_at: '2026-01-01T00:00:00Z',
            url: request.url,
          },
        ]);
      }),
    );

    const modal = await openImportModal(user);
    await user.click(within(modal).getByRole('button', { name: /paste json/i }));
    const textarea = within(modal).getByLabelText(/pipeline export json/i);
    await waitFor(() => expect(document.activeElement).toBe(textarea));
    await user.paste(JSON.stringify(unresolvedBundle));
    await user.click(within(modal).getByRole('button', { name: /done editing/i }));

    const errorAlert = await within(modal).findByRole('alert');
    expect(errorAlert).toHaveTextContent(/unable to load source connections/i);

    const connectionSelect = within(modal).getByLabelText<HTMLSelectElement>(/source connection/i);
    expect(connectionSelect).toBeDisabled();

    failConnections = false;
    const retryButton = within(errorAlert).getByRole('button', { name: /retry/i });
    await user.click(retryButton);

    await waitFor(() => {
      expect(connectionSelect).not.toBeDisabled();
      expect(within(modal).queryByText(/unable to load source connections/i)).toBeNull();
    });
    expect(
      within(connectionSelect).getByRole('option', { name: 'recovered-postgres' }),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(document.activeElement).toBe(connectionSelect);
    });
  });

  it('pre-mounts a polite status live region for skipped workspace tags before a bundle is loaded', async () => {
    const user = userEvent.setup();
    const modal = await openImportModal(user);

    // Before loading any bundle, the polite live region container is already mounted and empty.
    const emptyStatusRegions = within(modal)
      .getAllByRole('status')
      .filter(
        (el) =>
          el.getAttribute('aria-live') === 'polite' &&
          el.getAttribute('aria-atomic') === 'true' &&
          el.textContent.trim() === '',
      );
    expect(emptyStatusRegions.length).toBeGreaterThanOrEqual(1);
    const skippedTagsLiveRegion = emptyStatusRegions.at(-1)!;

    const bundleWithSkippedTags = {
      ...unresolvedBundle,
      pipeline: {
        ...unresolvedBundle.pipeline,
        tag_ids: ['00000000-0000-4000-8000-000000000777'],
      },
      references: {
        connection_name: 'postgres-prod',
        sink_name: 'clickhouse-staging',
        policy_name: 'customer-pii',
        tags: [
          {
            id: '00000000-0000-4000-8000-000000000777',
            name: 'unmatched-env-tag',
            color: 'amber',
          },
        ],
      },
    };

    await user.click(within(modal).getByRole('button', { name: /paste json/i }));
    const textarea = within(modal).getByLabelText(/pipeline export json/i);
    await user.click(textarea);
    await user.paste(JSON.stringify(bundleWithSkippedTags));

    // Focus stays on the textarea while the pre-mounted live region populates with the notice.
    expect(document.activeElement).toBe(textarea);
    const skippedNotice = within(skippedTagsLiveRegion).getByTestId('import-skipped-tags-notice');
    expect(skippedNotice).toHaveTextContent(/1 exported tag not found in this workspace/i);
    expect(skippedNotice).toHaveTextContent(/unmatched-env-tag/i);
    expect(skippedTagsLiveRegion).toHaveAttribute('role', 'status');
    expect(skippedTagsLiveRegion).toHaveAttribute('aria-live', 'polite');
    expect(skippedTagsLiveRegion).toHaveAttribute('aria-atomic', 'true');
  });

  it('preserves focus on the Import submit button while pending and on submit error without duplicate requests', async () => {
    const user = userEvent.setup();
    let exportedJson = '';
    const downloadSpy = vi.spyOn(exportLib, 'triggerBlobDownload').mockImplementation((content) => {
      exportedJson = typeof content === 'string' ? content : '';
    });

    let importCalls = 0;
    let resolveImport: () => void = () => {};
    server.use(
      http.post(`${API_BASE}/pipelines/import`, async () => {
        importCalls += 1;
        await new Promise<void>((resolve) => {
          resolveImport = resolve;
        });
        return HttpResponse.json(
          { error: { code: 'conflict', message: 'pipeline name already exists' } },
          { status: 409 },
        );
      }),
    );

    try {
      renderAppAs('riley.operator', 'pipelines');

      const [exportBtn] = await screen.findAllByRole('button', {
        name: /^export json for /i,
      });
      await user.click(exportBtn!);
      await waitFor(() => expect(exportedJson).not.toBe(''));

      await user.click(screen.getByRole('button', { name: /import json/i }));
      const modal = await screen.findByTestId('import-pipeline-modal');

      await user.click(within(modal).getByRole('button', { name: /paste json/i }));
      const textarea = within(modal).getByLabelText(/pipeline export json/i);
      await user.click(textarea);
      await user.paste(exportedJson);
      await user.click(within(modal).getByRole('button', { name: /done editing/i }));

      const submitBtn = within(modal).getByRole('button', { name: /import & create pipeline/i });
      await user.click(submitBtn);

      await waitFor(() => {
        expect(submitBtn).toHaveAttribute('aria-disabled', 'true');
        expect(submitBtn).toHaveAttribute('aria-busy', 'true');
        expect(submitBtn).not.toBeDisabled();
        expect(document.activeElement).toBe(submitBtn);
      });

      // Repeated click while pending is ignored.
      await user.click(submitBtn);
      expect(importCalls).toBe(1);

      resolveImport();

      await waitFor(() => {
        expect(within(modal).getByText(/pipeline name already exists/i)).toBeInTheDocument();
        expect(submitBtn).not.toHaveAttribute('aria-busy');
        expect(document.activeElement).toBe(submitBtn);
      });
    } finally {
      downloadSpy.mockRestore();
    }
  });
});

describe('ImportPipelineModal policy binding compatibility', () => {
  async function openAndPasteBundle(
    user: ReturnType<typeof userEvent.setup>,
    bundle: Record<string, unknown>,
  ) {
    renderAppAs('riley.operator', 'pipelines');
    await user.click(await screen.findByRole('button', { name: /import json/i }));
    const modal = await screen.findByTestId('import-pipeline-modal');
    await user.click(within(modal).getByRole('button', { name: /paste json/i }));
    const textarea = within(modal).getByLabelText(/pipeline export json/i);
    await user.click(textarea);
    await user.paste(JSON.stringify(bundle));
    await user.click(within(modal).getByRole('button', { name: /done editing/i }));
    return modal;
  }

  it('filters incompatible policies by target_mode, connection, and sink', async () => {
    const user = userEvent.setup();
    const rawUnresolvedBundle = {
      export_version: '1',
      pipeline: {
        name: 'raw-cross-env',
        connection_id: '00000000-0000-4000-8000-000000000091',
        sink_id: '00000000-0000-4000-8000-000000000092',
        policy_id: '00000000-0000-4000-8000-000000000093',
        policy_version: 1,
        target_mode: 'raw',
        drift_policy: 'block_breaking',
      },
    };

    const modal = await openAndPasteBundle(user, rawUnresolvedBundle);
    const connectionSelect = within(modal).getByLabelText<HTMLSelectElement>(/source connection/i);
    const sinkSelect = within(modal).getByLabelText<HTMLSelectElement>(/target sink/i);
    const policySelect = within(modal).getByLabelText<HTMLSelectElement>(/approved policy$/i);

    // Before selecting endpoints, only active `raw` policies are listed (lake and archived policies excluded).
    await waitFor(() => {
      const labels = Array.from(policySelect.options).map((o) => o.textContent);
      expect(labels).toContain('Lower-Env Clinical De-ID');
      expect(labels).toContain('Analytics Prod Export');
      expect(labels).not.toContain('Claims Sandbox Subset');
      expect(labels).not.toContain('Legacy Billing Masking');
    });

    // Selecting CONN_CLINICAL + SINK_CLICKHOUSE keeps compatible raw policies.
    await user.selectOptions(connectionSelect, CONN_CLINICAL);
    await user.selectOptions(sinkSelect, SINK_CLICKHOUSE);
    const matchedLabels = Array.from(policySelect.options).map((o) => o.textContent);
    expect(matchedLabels).toContain('Lower-Env Clinical De-ID');
    expect(matchedLabels).toContain('Analytics Prod Export');

    // Selecting CONN_CLAIMS leaves no compatible raw policies.
    await user.selectOptions(connectionSelect, CONN_CLAIMS);
    expect(Array.from(policySelect.options).map((o) => o.textContent)).toEqual(['Select policy…']);
  });

  it('rejects ID and reference-name auto-matching when policy bindings do not match', async () => {
    const user = userEvent.setup();

    // Case 1: Exact policy_id exists in workspace (POLICY_CLINICAL is `raw`), but bundle target_mode is `lake`.
    const mismatchedModeByIdBundle = {
      export_version: '1',
      pipeline: {
        name: 'lake-mode-mismatch',
        connection_id: CONN_CLINICAL,
        sink_id: SINK_CLICKHOUSE,
        policy_id: POLICY_CLINICAL,
        policy_version: 2,
        target_mode: 'lake',
        drift_policy: 'block_breaking',
      },
    };

    const modal = await openAndPasteBundle(user, mismatchedModeByIdBundle);
    const policySelect = within(modal).getByLabelText<HTMLSelectElement>(/approved policy$/i);

    await waitFor(() => {
      expect(within(modal).getByText(/select missing target bindings/i)).toBeInTheDocument();
    });
    expect(policySelect.value).toBe('');
    expect(Array.from(policySelect.options).map((o) => o.textContent)).toEqual(['Select policy…']);

    // Case 2: Reference policy_name matches an active `raw` policy, but connection_id mismatches.
    const mismatchedConnectionByNameBundle = {
      export_version: '1',
      pipeline: {
        name: 'conn-mismatch-by-name',
        connection_id: CONN_CLAIMS,
        sink_id: SINK_CLICKHOUSE,
        policy_id: '00000000-0000-4000-8000-000000000099',
        policy_version: 2,
        target_mode: 'raw',
        drift_policy: 'block_breaking',
      },
      references: {
        policy_name: 'Lower-Env Clinical De-ID',
      },
    };

    await user.click(within(modal).getByRole('button', { name: /edit json/i }));
    const textarea = within(modal).getByLabelText(/pipeline export json/i);
    await user.clear(textarea);
    await user.paste(JSON.stringify(mismatchedConnectionByNameBundle));
    await user.click(within(modal).getByRole('button', { name: /done editing/i }));

    const updatedPolicySelect =
      within(modal).getByLabelText<HTMLSelectElement>(/approved policy$/i);
    expect(updatedPolicySelect.value).toBe('');
    expect(within(modal).getByText(/select missing target bindings/i)).toBeInTheDocument();
  });

  it('resets selected policy and version and announces incompatibility when connection or sink changes', async () => {
    const user = userEvent.setup();
    const matchedBundle = {
      export_version: '1',
      pipeline: {
        name: 'clinical-raw-matched',
        connection_id: CONN_CLINICAL,
        sink_id: SINK_CLICKHOUSE,
        policy_id: POLICY_CLINICAL,
        policy_version: 2,
        target_mode: 'raw',
        drift_policy: 'block_breaking',
      },
    };

    const modal = await openAndPasteBundle(user, matchedBundle);
    const connectionSelect = within(modal).getByLabelText<HTMLSelectElement>(/source connection/i);
    const sinkSelect = within(modal).getByLabelText<HTMLSelectElement>(/target sink/i);
    const policySelect = within(modal).getByLabelText<HTMLSelectElement>(/approved policy$/i);
    const versionSelect =
      within(modal).getByLabelText<HTMLSelectElement>(/approved policy version/i);

    // Same-environment bundle auto-resolves all bindings.
    await waitFor(() => {
      expect(policySelect.value).toBe(POLICY_CLINICAL);
      expect(versionSelect.value).toBe('2');
      expect(within(modal).getByText(/all references resolved/i)).toBeInTheDocument();
    });

    // Changing connection to CONN_CLAIMS makes POLICY_CLINICAL incompatible and clears it.
    await user.selectOptions(connectionSelect, CONN_CLAIMS);
    expect(policySelect.value).toBe('');
    expect(versionSelect).toBeDisabled();
    expect(within(modal).getByText(/select missing target bindings/i)).toBeInTheDocument();
    expect(screen.getByTestId('live-announcer')).toHaveTextContent(
      /selected policy cleared because it is incompatible/i,
    );

    // Restoring CONN_CLINICAL on round-trip keeps the policy cleared instead of auto-re-selecting the bundle default.
    await user.selectOptions(connectionSelect, CONN_CLINICAL);
    await waitFor(() => expect(policySelect.options.length).toBeGreaterThan(1));
    expect(policySelect.value).toBe('');
    expect(versionSelect).toBeDisabled();
    expect(screen.getByTestId('live-announcer')).toHaveTextContent(
      /target binding updated\. select missing target bindings\./i,
    );

    // Explicitly re-select POLICY_CLINICAL, then change sink to SINK_ICEBERG.
    await user.selectOptions(policySelect, POLICY_CLINICAL);
    await waitFor(() => expect(versionSelect.value).toBe('2'));

    await user.selectOptions(sinkSelect, SINK_ICEBERG);
    expect(policySelect.value).toBe('');
    expect(versionSelect).toBeDisabled();
    expect(within(modal).getByText(/select missing target bindings/i)).toBeInTheDocument();
    expect(screen.getByTestId('live-announcer')).toHaveTextContent(
      /selected policy cleared because it is incompatible/i,
    );
  });

  it('does not auto-re-select the bundle default policy when an endpoint switch clears an incompatible override', async () => {
    const user = userEvent.setup();
    const policyClaimsRaw = '00000000-0000-4000-8000-000000000555';
    server.use(
      http.get(`${API_BASE}/policies`, () =>
        HttpResponse.json([
          {
            id: POLICY_CLINICAL,
            name: 'Lower-Env Clinical De-ID',
            connection_id: CONN_CLINICAL,
            sink_id: SINK_CLICKHOUSE,
            target_mode: 'raw',
            archived_at: null,
            created_at: '2026-01-01T00:00:00Z',
            updated_at: '2026-01-01T00:00:00Z',
          },
          {
            id: policyClaimsRaw,
            name: 'Claims Raw Policy',
            connection_id: CONN_CLAIMS,
            sink_id: SINK_CLICKHOUSE,
            target_mode: 'raw',
            archived_at: null,
            created_at: '2026-01-01T00:00:00Z',
            updated_at: '2026-01-01T00:00:00Z',
          },
        ]),
      ),
      http.get(`${API_BASE}/policies/${policyClaimsRaw}/versions`, () =>
        HttpResponse.json([
          {
            id: '00000000-0000-4000-8000-000000000556',
            policy_id: policyClaimsRaw,
            version: 1,
            state: 'approved',
            created_at: '2026-01-01T00:00:00Z',
          },
        ]),
      ),
    );

    // Bundle default policy (POLICY_CLINICAL) matches CONN_CLINICAL + SINK_CLICKHOUSE,
    // while the bundle starts on CONN_CLAIMS + SINK_CLICKHOUSE.
    const crossConnBundle = {
      export_version: '1',
      pipeline: {
        name: 'claims-to-clinical-switch',
        connection_id: CONN_CLAIMS,
        sink_id: SINK_CLICKHOUSE,
        policy_id: POLICY_CLINICAL,
        policy_version: 2,
        target_mode: 'raw',
        drift_policy: 'block_breaking',
      },
    };

    const modal = await openAndPasteBundle(user, crossConnBundle);
    const connectionSelect = within(modal).getByLabelText<HTMLSelectElement>(/source connection/i);
    const policySelect = within(modal).getByLabelText<HTMLSelectElement>(/approved policy$/i);
    const versionSelect =
      within(modal).getByLabelText<HTMLSelectElement>(/approved policy version/i);

    await waitFor(() => {
      expect(Array.from(policySelect.options).map((o) => o.value)).toContain(policyClaimsRaw);
    });
    await user.selectOptions(policySelect, policyClaimsRaw);
    await waitFor(() => expect(versionSelect.value).toBe('1'));

    // Switching connection to CONN_CLINICAL invalidates policyClaimsRaw.
    // Even though bundle.pipeline.policy_id (POLICY_CLINICAL) is compatible with CONN_CLINICAL,
    // the policy must remain cleared so the "Selected policy cleared..." announcement stays accurate.
    await user.selectOptions(connectionSelect, CONN_CLINICAL);
    expect(policySelect.value).toBe('');
    expect(versionSelect).toBeDisabled();
    expect(within(modal).getByText(/select missing target bindings/i)).toBeInTheDocument();
    expect(screen.getByTestId('live-announcer')).toHaveTextContent(
      /selected policy cleared because it is incompatible/i,
    );
  });

  it('shows target_mode empty-state hint and blocks submit in create and update modes when no compatible policy exists', async () => {
    const user = userEvent.setup();
    let importCalls = 0;
    server.use(
      http.post(`${API_BASE}/pipelines/import`, () => {
        importCalls += 1;
        return HttpResponse.json({ error: { message: 'should not be called' } }, { status: 400 });
      }),
    );

    const noCompatiblePolicyBundle = {
      export_version: '1',
      pipeline: {
        name: 'claims-to-iceberg-raw',
        connection_id: CONN_CLAIMS,
        sink_id: SINK_ICEBERG,
        policy_id: POLICY_CLINICAL,
        policy_version: 2,
        target_mode: 'raw',
        drift_policy: 'block_breaking',
      },
    };

    const modal = await openAndPasteBundle(user, noCompatiblePolicyBundle);
    const policySelect = within(modal).getByLabelText<HTMLSelectElement>(/approved policy$/i);

    await waitFor(() => {
      expect(
        within(modal).getByText(
          /no approved policies match the selected connection, sink, and target mode \(raw\)/i,
        ),
      ).toBeInTheDocument();
    });

    // Hint is linked to the policy select via aria-describedby.
    const describedByIds = (policySelect.getAttribute('aria-describedby') ?? '').split(/\s+/);
    expect(
      describedByIds.some((id) =>
        /no approved policies match.*target mode \(raw\)/i.test(
          document.getElementById(id)?.textContent ?? '',
        ),
      ),
    ).toBe(true);

    // Submitting in create mode is blocked client-side with a clear policy field error.
    await user.click(within(modal).getByRole('button', { name: /import & create pipeline/i }));
    expect(importCalls).toBe(0);
    expect(policySelect).toHaveAttribute('aria-invalid', 'true');
    expect(document.activeElement).toBe(policySelect);
    expect(
      within(modal).getByText(
        /no compatible approved policy is available for the selected connection, sink, and target mode \(raw\)/i,
      ),
    ).toBeInTheDocument();

    // Switching to update mode also blocks submission without calling the import endpoint.
    await user.click(within(modal).getByRole('button', { name: /update existing/i }));
    await user.click(within(modal).getByRole('button', { name: /import & update pipeline/i }));
    expect(importCalls).toBe(0);
    expect(policySelect).toHaveAttribute('aria-invalid', 'true');
  });
});
