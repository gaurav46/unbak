import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import * as exportLib from '../lib/export';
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
});
