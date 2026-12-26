import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../api/client';
import * as exportLib from '../lib/export';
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
      expect(importBtn).toBeDisabled();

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
