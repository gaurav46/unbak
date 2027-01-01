import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { API_BASE, setBearerToken } from '../api/client';
import { issueMockSession } from '../mocks/handlers';
import { server } from '../mocks/server';
import { validateRowPredicateWithServer } from '../lib/useRowPredicateValidation';
import { RowPredicateField } from './RowPredicateField';

function FieldHarness({
  initialValue = '',
  layout = 'compact',
  editable = true,
  showValidateButton = true,
  catalogColumnNames = ['patient_id', 'mrn', 'zip_code', 'status'],
}: {
  initialValue?: string;
  layout?: 'full' | 'compact';
  editable?: boolean;
  showValidateButton?: boolean;
  catalogColumnNames?: readonly string[];
}) {
  const [value, setValue] = useState(initialValue);
  return (
    <RowPredicateField
      layout={layout}
      tableName="dbo.Patients"
      value={value}
      catalogColumnNames={catalogColumnNames}
      editable={editable}
      showValidateButton={showValidateButton}
      ariaLabel="SQL WHERE predicate for dbo.Patients"
      placeholder="e.g. status = 'active'"
      statusBannerTestIds={{
        valid: 'rpf-valid',
        invalid: 'rpf-invalid',
        checking: 'rpf-checking',
        warning: 'rpf-warning',
      }}
      onChange={setValue}
    />
  );
}

describe('RowPredicateField', () => {
  beforeEach(() => {
    setBearerToken(issueMockSession('alex.steward').accessToken);
  });

  afterEach(() => {
    setBearerToken(null);
  });

  it('validates syntax and catalog columns synchronously in both compact and full layouts', () => {
    const { rerender } = render(<FieldHarness layout="compact" />);

    const input = screen.getByRole('textbox', { name: /SQL WHERE predicate for dbo\.Patients/i });
    expect(input).not.toHaveAttribute('aria-invalid');

    // Unknown column -> immediate error + aria-invalid + aria-describedby pointing to error banner
    fireEvent.change(input, { target: { value: "ghost_col = 'x'" } });
    const errorBanner = screen.getByTestId('rpf-invalid');
    expect(errorBanner).toHaveTextContent(/Unknown column "ghost_col" in dbo\.Patients\./i);
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(input.getAttribute('aria-describedby')).toContain(errorBanner.id);

    // Invalid SQL syntax -> immediate error
    fireEvent.change(input, { target: { value: "status LIKE 'A%'" } });
    expect(screen.getByTestId('rpf-invalid')).toBeInTheDocument();
    expect(input).toHaveAttribute('aria-invalid', 'true');

    // Valid expression -> emerald valid banner and aria-invalid cleared
    fireEvent.change(input, { target: { value: "status = 'active' AND zip_code IS NOT NULL" } });
    expect(screen.getByTestId('rpf-valid')).toHaveTextContent(
      /Valid predicate · Syntax and columns verified/i,
    );
    expect(input).not.toHaveAttribute('aria-invalid');

    // Switching to full layout keeps validation state and renders Validate button
    rerender(<FieldHarness layout="full" />);
    expect(screen.getByRole('button', { name: 'Validate' })).toBeInTheDocument();
  });

  it('debounces RLIKE server validation and aborts stale in-flight requests on rapid edits', async () => {
    const observedPredicates: string[] = [];
    const abortedPredicates: string[] = [];

    server.use(
      http.post(`${API_BASE}/policies/validate-predicate`, async ({ request }) => {
        const body = (await request.json()) as { predicate: string };
        observedPredicates.push(body.predicate);
        request.signal.addEventListener('abort', () => {
          abortedPredicates.push(body.predicate);
        });

        // Hold the first request slightly longer so a follow-up edit aborts it.
        if (body.predicate.includes('FIRST')) {
          await new Promise((resolve) => setTimeout(resolve, 400));
        }

        if (body.predicate.includes('(?=')) {
          return HttpResponse.json({
            valid: false,
            error: 'invalid RLIKE regex: look-around is not supported',
          });
        }
        return HttpResponse.json({ valid: true, error: null });
      }),
    );

    render(<FieldHarness layout="compact" />);
    const input = screen.getByRole('textbox', { name: /SQL WHERE predicate for dbo\.Patients/i });

    // Rapid edits within the 250ms debounce window should only fire the settled value.
    fireEvent.change(input, { target: { value: "mrn RLIKE '^A'" } });
    fireEvent.change(input, { target: { value: "mrn RLIKE '^FIRST'" } });

    await waitFor(() => {
      expect(observedPredicates).toContain("mrn RLIKE '^FIRST'");
    });
    expect(observedPredicates).not.toContain("mrn RLIKE '^A'");

    // Typing a new RLIKE expression while the first is in flight aborts the first request.
    fireEvent.change(input, { target: { value: "mrn RLIKE '(?=foo)bar'" } });

    await waitFor(() => {
      expect(screen.getByTestId('rpf-invalid')).toHaveTextContent(/look-around is not supported/i);
    });
    expect(abortedPredicates).toContain("mrn RLIKE '^FIRST'");
    expect(input).toHaveAttribute('aria-invalid', 'true');

    // Fixing to a valid Rust regex resolves to valid.
    fireEvent.change(input, { target: { value: "mrn RLIKE '(?i)^MRN-[0-9]+$'" } });
    await waitFor(() => {
      expect(screen.getByTestId('rpf-valid')).toHaveTextContent(
        /Syntax, columns, and RLIKE pattern verified/i,
      );
    });
    expect(input).not.toHaveAttribute('aria-invalid');
  });

  it('shows an explicit warning when the predicate validation endpoint is unreachable and supports explicit Validate retry', async () => {
    let failRequest = true;
    const postSpy = vi.fn();

    server.use(
      http.post(`${API_BASE}/policies/validate-predicate`, () => {
        postSpy();
        if (failRequest) {
          return HttpResponse.json({ error: 'service unavailable' }, { status: 503 });
        }
        return HttpResponse.json({ valid: true, error: null });
      }),
    );

    render(<FieldHarness layout="compact" showValidateButton={true} />);
    const input = screen.getByRole('textbox', { name: /SQL WHERE predicate for dbo\.Patients/i });

    fireEvent.change(input, { target: { value: "mrn RLIKE '^MRN-'" } });

    await waitFor(() => {
      expect(screen.getByTestId('rpf-warning')).toHaveTextContent(
        /Could not verify RLIKE pattern with the server/i,
      );
    });

    // Once the server recovers, clicking Validate immediately re-verifies without waiting.
    failRequest = false;
    fireEvent.click(screen.getByRole('button', { name: 'Validate' }));

    await waitFor(() => {
      expect(screen.getByTestId('rpf-valid')).toBeInTheDocument();
    });
    expect(postSpy).toHaveBeenCalledTimes(2);
    expect(input).not.toHaveAttribute('aria-invalid');
  });

  it('suppresses server validation requests and disables Validate when editable is false', async () => {
    const postSpy = vi.fn();
    server.use(
      http.post(`${API_BASE}/policies/validate-predicate`, () => {
        postSpy();
        return HttpResponse.json({ valid: true, error: null });
      }),
    );

    render(
      <FieldHarness
        layout="full"
        initialValue="mrn RLIKE '(?i)^MRN-[0-9]+$'"
        editable={false}
        showValidateButton={true}
      />,
    );

    const input = screen.getByRole('textbox', { name: /SQL WHERE predicate for dbo\.Patients/i });
    const validateButton = screen.getByRole('button', { name: 'Validate' });

    expect(input).toBeDisabled();
    expect(validateButton).toBeDisabled();
    expect(screen.getByTestId('rpf-valid')).toHaveTextContent(
      /Valid predicate · Syntax and columns verified/i,
    );
    expect(screen.queryByTestId('rpf-checking')).not.toBeInTheDocument();

    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.click(validateButton);
    await new Promise((resolve) => setTimeout(resolve, 320));

    expect(postSpy).not.toHaveBeenCalled();
  });

  it('classifies HTTP 429 and 4xx validation responses as warnings rather than SQL syntax errors', async () => {
    server.use(
      http.post(`${API_BASE}/policies/validate-predicate`, () =>
        HttpResponse.json(
          {
            error: {
              code: 'too_many_requests',
              message: 'predicate validation concurrency limit reached; retry shortly',
            },
          },
          { status: 429 },
        ),
      ),
    );

    const { unmount } = render(<FieldHarness layout="full" showValidateButton={true} />);
    const input = screen.getByRole('textbox', { name: /SQL WHERE predicate for dbo\.Patients/i });
    fireEvent.change(input, { target: { value: "mrn RLIKE '^MRN-'" } });
    fireEvent.click(screen.getByRole('button', { name: 'Validate' }));

    await waitFor(() => {
      const banner = screen.getByTestId('rpf-warning');
      expect(banner).toHaveTextContent(/temporarily busy/i);
    });
    expect(screen.queryByTestId('rpf-invalid')).not.toBeInTheDocument();
    expect(input).not.toHaveAttribute('aria-invalid');

    const rateLimitedPreflight = await validateRowPredicateWithServer({
      predicate: "mrn RLIKE '^MRN-'",
      columns: ['mrn'],
      tableName: 'dbo.Patients',
    });
    expect(rateLimitedPreflight).toEqual({
      ok: false,
      kind: 'rate_limited',
      message:
        'Predicate validation for dbo.Patients is temporarily busy. Retry shortly before saving.',
    });
    unmount();

    server.use(
      http.post(`${API_BASE}/policies/validate-predicate`, () =>
        HttpResponse.json(
          {
            error: {
              code: 'forbidden',
              message: 'Permission catalog:read is required.',
            },
          },
          { status: 403 },
        ),
      ),
    );

    render(<FieldHarness layout="full" showValidateButton={true} />);
    const input403 = screen.getByRole('textbox', {
      name: /SQL WHERE predicate for dbo\.Patients/i,
    });
    fireEvent.change(input403, { target: { value: "mrn RLIKE '^MRN-'" } });
    fireEvent.click(screen.getByRole('button', { name: 'Validate' }));

    await waitFor(() => {
      const banner = screen.getByTestId('rpf-warning');
      expect(banner).toHaveTextContent(/dbo\.Patients/i);
      expect(banner).toHaveTextContent(/Permission catalog:read is required\./i);
    });
    expect(screen.queryByTestId('rpf-invalid')).not.toBeInTheDocument();
    expect(input403).not.toHaveAttribute('aria-invalid');

    const clientErrorPreflight = await validateRowPredicateWithServer({
      predicate: "mrn RLIKE '^MRN-'",
      columns: ['mrn'],
      tableName: 'dbo.Patients',
      surfaceLabel: 'row rule #1 (when)',
    });
    expect(clientErrorPreflight).toEqual({
      ok: false,
      kind: 'client_error',
      message:
        'Could not validate RLIKE row rule #1 (when) for dbo.Patients: Permission catalog:read is required.',
    });
  });
});
