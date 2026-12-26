import { fireEvent, screen, waitFor, within } from '@testing-library/react';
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
    expect(errorAlert).toHaveTextContent(/could not load source connections/i);

    const connectionSelect = within(modal).getByLabelText<HTMLSelectElement>(/source connection/i);
    expect(connectionSelect).toBeDisabled();

    failConnections = false;
    const retryButton = within(errorAlert).getByRole('button', { name: /retry/i });
    await user.click(retryButton);

    await waitFor(() => {
      expect(connectionSelect).not.toBeDisabled();
      expect(within(modal).queryByText(/could not load source connections/i)).toBeNull();
    });
    expect(
      within(connectionSelect).getByRole('option', { name: 'recovered-postgres' }),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(document.activeElement).toBe(connectionSelect);
    });
  });
});
