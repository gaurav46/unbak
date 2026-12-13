import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../api/client';
import { CONN_CLAIMS, SNAP_CLINICAL_FULL } from '../mocks/data';
import { server } from '../mocks/server';
import { renderAppAs } from '../test/renderApp';
import { FILTER_ANNOUNCE_DEBOUNCE_MS } from './CatalogExplorerScreen';

describe('CatalogExplorerScreen and SnapshotPicker', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('filters columns by text, shows foreign keys, switches snapshot/connection, and observes resize', async () => {
    const disconnect = vi.fn();
    const observe = vi.fn();
    class MockResizeObserver {
      private cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb;
      }
      observe(target: Element) {
        observe(target);
        this.cb([], this);
      }
      unobserve() {}
      disconnect() {
        disconnect();
      }
    }
    vi.stubGlobal('ResizeObserver', MockResizeObserver);

    const user = userEvent.setup();
    const { unmount } = renderAppAs('alex.steward', 'catalog');

    expect(await screen.findByRole('heading', { name: 'dbo.Patients' })).toBeInTheDocument();
    expect(observe).toHaveBeenCalled();

    // Select dbo.Encounters to render foreign keys.
    await user.click(screen.getByRole('button', { name: /Encounters/ }));
    expect(await screen.findByRole('heading', { name: 'dbo.Encounters' })).toBeInTheDocument();
    expect(screen.getByText(/patient_id → dbo\.Patients/i)).toBeInTheDocument();

    // Text filter matching a column and then matching nothing.
    const filterInput = screen.getByLabelText(/filter columns by name, type, or label/i);
    await user.type(filterInput, 'diagnosis');
    expect(screen.getByText(/showing 1 of 5 columns/i)).toBeInTheDocument();
    await user.clear(filterInput);
    await user.type(filterInput, 'no-such-column-xyz');
    expect(screen.getByText(/no columns match the current filter/i)).toBeInTheDocument();
    await user.clear(filterInput);

    // Switch snapshot within the same connection via SnapshotPicker.
    const snapSelect = screen.getByLabelText(/^snapshot$/i);
    await user.selectOptions(snapSelect, SNAP_CLINICAL_FULL);
    expect(snapSelect).toHaveValue(SNAP_CLINICAL_FULL);

    // Switch connection via SnapshotPicker to claims-postgres.
    const connSelect = screen.getByLabelText(/^connection$/i);
    await user.selectOptions(connSelect, CONN_CLAIMS);
    expect(await screen.findByRole('heading', { name: 'public.claims' })).toBeInTheDocument();

    unmount();
    expect(disconnect).toHaveBeenCalled();
  });

  it('renders catalog error alert and handles connection with no snapshots', async () => {
    server.use(
      http.get(`${API_BASE}/snapshots/:id/catalog`, () =>
        HttpResponse.json(
          { error: { code: 'internal', message: 'catalog index unreachable' } },
          { status: 500 },
        ),
      ),
    );
    const { unmount } = renderAppAs('alex.steward', 'catalog');
    expect(await screen.findByRole('alert')).toHaveTextContent(/catalog index unreachable/i);
    unmount();

    server.use(http.get(`${API_BASE}/connections/:id/snapshots`, () => HttpResponse.json([])));
    renderAppAs('alex.steward', 'catalog');
    expect(await screen.findByText(/select a snapshot\./i)).toBeInTheDocument();
    const snapSelect = screen.getByLabelText(/^snapshot$/i);
    expect(snapSelect).toBeDisabled();
    expect(within(snapSelect).getByText(/no snapshots discovered/i)).toBeInTheDocument();
  });

  it('announces debounced filtered column counts without moving focus or announcing grid scroll', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'catalog');

    expect(await screen.findByRole('heading', { name: 'dbo.Patients' })).toBeInTheDocument();

    // Landmark check: one primary navigation, one labeled complementary aside.
    const navs = screen.getAllByRole('navigation');
    expect(navs).toHaveLength(1);
    expect(navs[0]).toHaveAccessibleName('Primary navigation');
    const asides = screen.getAllByRole('complementary');
    expect(asides).toHaveLength(1);
    expect(asides[0]).toHaveAccessibleName('Schema and table tree');

    const announcer = screen.getByTestId('live-announcer');
    expect(announcer).toHaveTextContent('');

    // Select dbo.Encounters (5 columns) and filter by text.
    await user.click(screen.getByRole('button', { name: /Encounters/ }));
    expect(await screen.findByRole('heading', { name: 'dbo.Encounters' })).toBeInTheDocument();

    const filterInput = screen.getByLabelText(/filter columns by name, type, or label/i);
    await user.type(filterInput, 'diagnosis');
    expect(document.activeElement).toBe(filterInput);

    await waitFor(
      () => {
        expect(announcer).toHaveTextContent('Showing 1 of 5 columns');
      },
      { timeout: FILTER_ANNOUNCE_DEBOUNCE_MS + 1000 },
    );
    expect(announcer.textContent).not.toMatch(/DOM rendered/i);
    expect(document.activeElement).toBe(filterInput);

    // Scrolling the virtualized grid must not trigger a new announcement.
    const countAfterFilter = announcer.textContent;
    const grid = screen.getByTestId('virtualized-column-grid');
    fireEvent.scroll(grid, { target: { scrollTop: 200 } });
    await new Promise((resolve) => setTimeout(resolve, FILTER_ANNOUNCE_DEBOUNCE_MS + 50));
    expect(announcer.textContent).toBe(countAfterFilter);

    // Filtering via checkbox also announces the updated column count.
    await user.clear(filterInput);
    await user.click(screen.getByLabelText(/unsupported types only/i));
    await waitFor(
      () => {
        expect(announcer).toHaveTextContent('Showing 0 of 5 columns');
      },
      { timeout: FILTER_ANNOUNCE_DEBOUNCE_MS + 1000 },
    );
  });
});
