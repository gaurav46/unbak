import { useRef, useState } from 'react';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { TableSubsetEstimate } from '../api/types';
import { LiveAnnouncerProvider } from '../context/LiveAnnouncerContext';
import type { SubsetGraphPreview, SubsetPreviewRole } from '../lib/subsetGraph';
import { layoutSubsetGraph } from '../lib/subsetGraphLayout';
import { setSubsetGraphRenderObserver, SubsetCascadeGraph } from './SubsetCascadeGraph';

const DAG_PREVIEW: SubsetGraphPreview = {
  valid: true,
  error: null,
  cycle: null,
  cycleEdgeCandidates: [],
  orphanedVirtualFks: [],
  waves: [
    {
      index: 0,
      steps: [
        {
          table: 'dbo.Patients',
          mode: 'de_identify',
          role: 'root',
          waveIndex: 0,
          samplePercent: 10,
          incomingEdges: [],
        },
      ],
    },
    {
      index: 1,
      steps: [
        {
          table: 'dbo.Encounters',
          mode: 'de_identify',
          role: 'downstream',
          waveIndex: 1,
          incomingEdges: [
            {
              fromTable: 'dbo.Patients',
              toTable: 'dbo.Encounters',
              constraintName: 'fk_encounters_patient',
              columns: ['patient_id'],
              referencedColumns: ['id'],
              direction: 'parent_to_child',
              origin: 'physical',
            },
          ],
        },
      ],
    },
    {
      index: 2,
      steps: [
        {
          table: 'dbo.Payments',
          mode: 'de_identify',
          role: 'downstream',
          waveIndex: 2,
          incomingEdges: [
            {
              fromTable: 'dbo.Encounters',
              toTable: 'dbo.Payments',
              constraintName: 'vfk_payments_encounter',
              columns: ['encounter_id'],
              referencedColumns: ['id'],
              direction: 'parent_to_child',
              origin: 'virtual',
            },
          ],
        },
      ],
    },
  ],
};

const CYCLE_PREVIEW: SubsetGraphPreview = {
  valid: false,
  error: 'Cycle detected',
  cycle: ['dbo.Accounts', 'dbo.Users', 'dbo.Accounts'],
  cycleEdgeCandidates: [
    {
      fromSchema: 'dbo',
      fromTable: 'Users',
      toTable: 'dbo.Accounts',
      constraintName: 'fk_users_account',
      origin: 'physical',
    },
    {
      fromSchema: 'dbo',
      fromTable: 'Accounts',
      toTable: 'dbo.Users',
      constraintName: 'vfk_accounts_owner',
      origin: 'virtual',
    },
  ],
  orphanedVirtualFks: [],
  waves: [],
};

const EMPTY_PREVIEW: SubsetGraphPreview = {
  valid: true,
  error: null,
  cycle: null,
  cycleEdgeCandidates: [],
  orphanedVirtualFks: [],
  waves: [],
};

const ESTIMATES = new Map<string, TableSubsetEstimate>();

function roleBadgeClass(_role: SubsetPreviewRole): string {
  return 'border-slate-200 bg-slate-100 text-slate-700';
}

function roleLabel(role: SubsetPreviewRole): string {
  return role;
}

function formatFlow(est: TableSubsetEstimate): string {
  return `${est.estimated_output_rows ?? 0}`;
}

interface HarnessProps {
  initialPreview?: SubsetGraphPreview;
  initialSelectedTable?: string | null;
  activeRoleFilter?: SubsetPreviewRole | null;
  roleFilterLabel?: string;
  searchQuery?: string;
  zoom?: number;
  onClearFilters?: () => void;
  editable?: boolean;
  onSelectTableOverride?: (
    table: string | null,
    setSelected: (value: string | null) => void,
    setPreview: (value: SubsetGraphPreview) => void,
  ) => void;
}

function GraphHarness({
  initialPreview = DAG_PREVIEW,
  initialSelectedTable = null,
  activeRoleFilter = null,
  roleFilterLabel,
  searchQuery = '',
  zoom = 1,
  onClearFilters,
  editable = true,
  onSelectTableOverride,
}: HarnessProps) {
  const [preview, setPreview] = useState<SubsetGraphPreview>(initialPreview);
  const [selectedTable, setSelectedTable] = useState<string | null>(initialSelectedTable);
  const viewportRef = useRef<HTMLDivElement | null>(null);

  return (
    <main id="main-content" tabIndex={-1}>
      <SubsetCascadeGraph
        preview={preview}
        estimateByTable={ESTIMATES}
        activeRoleFilter={activeRoleFilter}
        roleFilterLabel={roleFilterLabel}
        searchQuery={searchQuery}
        selectedTable={selectedTable}
        onSelectTable={(table) => {
          if (onSelectTableOverride) {
            onSelectTableOverride(table, setSelectedTable, setPreview);
          } else {
            setSelectedTable(table);
          }
        }}
        onClearFilters={onClearFilters}
        zoom={zoom}
        viewportRef={viewportRef}
        editable={editable}
        onAddCycleBreak={vi.fn()}
        onRemoveVirtualFkByName={vi.fn()}
        roleBadgeClass={roleBadgeClass}
        roleLabel={roleLabel}
        formatTableRowFlow={formatFlow}
        formatTableByteFlow={formatFlow}
      />
    </main>
  );
}

describe('SubsetCascadeGraph keyboard focus and scroll accessibility', () => {
  it('returns focus to the selected table node button when pressing Enter on the inspector close button', async () => {
    const user = userEvent.setup();
    render(<GraphHarness />);

    const encountersNode = screen.getByTestId('subset-graph-node-dbo.Encounters');
    await user.click(encountersNode);
    expect(encountersNode).toHaveAttribute('aria-pressed', 'true');

    const closeBtn = screen.getByRole('button', { name: 'Close table inspector selection' });
    closeBtn.focus();
    expect(closeBtn).toHaveFocus();

    await user.keyboard('{Enter}');

    expect(
      screen.queryByRole('button', { name: 'Close table inspector selection' }),
    ).not.toBeInTheDocument();
    expect(encountersNode).toHaveFocus();
  });

  it('does not trigger close focus restoration when navigating between tables via inspector FK buttons', async () => {
    const user = userEvent.setup();
    render(<GraphHarness initialSelectedTable="dbo.Encounters" />);

    const inspector = screen.getByTestId('subset-table-inspector');
    const incomingBtn = within(inspector).getByRole('button', { name: /dbo\.Patients/i });
    await user.click(incomingBtn);

    expect(screen.getByTestId('subset-graph-node-dbo.Patients')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(screen.getByTestId('subset-graph-node-dbo.Patients')).not.toHaveFocus();
    expect(screen.getByTestId('subset-graph-node-dbo.Encounters')).not.toHaveFocus();

    const outgoingBtn = within(inspector).getByRole('button', { name: /dbo\.Encounters/i });
    await user.click(outgoingBtn);

    expect(screen.getByTestId('subset-graph-node-dbo.Encounters')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(screen.getByTestId('subset-graph-node-dbo.Encounters')).not.toHaveFocus();
  });

  it('renders incoming and outgoing FK empty states, virtual badges, and column subtitles in Table Inspector', async () => {
    const user = userEvent.setup();
    render(<GraphHarness initialSelectedTable="dbo.Patients" />);

    const inspector = screen.getByTestId('subset-table-inspector');
    const getFkSection = (heading: 'Incoming FKs' | 'Outgoing FKs') => {
      const headingEl = within(inspector).getByRole('heading', { name: heading });
      return headingEl.parentElement!.parentElement!;
    };

    // dbo.Patients: empty incoming, physical outgoing.
    const patientsIncoming = getFkSection('Incoming FKs');
    const patientsOutgoing = getFkSection('Outgoing FKs');
    expect(patientsIncoming).toHaveClass('border-b', 'border-slate-200');
    expect(patientsOutgoing).not.toHaveClass('border-b');
    expect(within(patientsIncoming).getByText('0')).toBeInTheDocument();
    expect(
      within(patientsIncoming).getByText('No incoming foreign-key edges.'),
    ).toBeInTheDocument();
    expect(within(patientsOutgoing).getByText('1')).toBeInTheDocument();

    const patientsOutgoingBtn = within(patientsOutgoing).getByRole('button', {
      name: /dbo\.Encounters/i,
    });
    expect(patientsOutgoingBtn).toHaveClass('border-slate-200', 'bg-white');
    expect(patientsOutgoingBtn.querySelector('svg')).toHaveClass('text-sky-700');
    expect(within(patientsOutgoingBtn).queryByText('Virtual')).not.toBeInTheDocument();
    expect(within(patientsOutgoingBtn).getByText('patient_id → id')).toBeInTheDocument();

    // Navigate to dbo.Encounters: physical incoming, virtual outgoing.
    await user.click(patientsOutgoingBtn);
    const encountersIncoming = getFkSection('Incoming FKs');
    const encountersOutgoing = getFkSection('Outgoing FKs');

    const encountersIncomingBtn = within(encountersIncoming).getByRole('button', {
      name: /dbo\.Patients/i,
    });
    expect(encountersIncomingBtn).toHaveClass('border-slate-200', 'bg-white');
    expect(encountersIncomingBtn.querySelector('svg')).toHaveClass('text-indigo-700');
    expect(within(encountersIncomingBtn).queryByText('Virtual')).not.toBeInTheDocument();
    expect(within(encountersIncomingBtn).getByText('patient_id → id')).toBeInTheDocument();

    const encountersOutgoingBtn = within(encountersOutgoing).getByRole('button', {
      name: /dbo\.Payments/i,
    });
    expect(encountersOutgoingBtn).toHaveClass('border-violet-200');
    expect(encountersOutgoingBtn.querySelector('svg')).toHaveClass('text-violet-700');
    expect(within(encountersOutgoingBtn).getByText('Virtual')).toBeInTheDocument();
    expect(within(encountersOutgoingBtn).getByText('encounter_id → id')).toBeInTheDocument();

    // Navigate to dbo.Payments: virtual incoming, empty outgoing.
    await user.click(encountersOutgoingBtn);
    const paymentsIncoming = getFkSection('Incoming FKs');
    const paymentsOutgoing = getFkSection('Outgoing FKs');

    expect(within(paymentsIncoming).getByText('1')).toBeInTheDocument();
    const paymentsIncomingBtn = within(paymentsIncoming).getByRole('button', {
      name: /dbo\.Encounters/i,
    });
    expect(paymentsIncomingBtn).toHaveClass('border-violet-200');
    expect(paymentsIncomingBtn.querySelector('svg')).toHaveClass('text-violet-700');
    expect(within(paymentsIncomingBtn).getByText('Virtual')).toBeInTheDocument();
    expect(within(paymentsIncomingBtn).getByText('encounter_id → id')).toBeInTheDocument();

    expect(within(paymentsOutgoing).getByText('0')).toBeInTheDocument();
    expect(
      within(paymentsOutgoing).getByText('No outgoing foreign-key edges.'),
    ).toBeInTheDocument();
  });

  it('falls back to the canvas ScrollableRegion when the selected node unmounts on close, and to #main-content when the canvas unmounts', async () => {
    const user = userEvent.setup();
    const previewWithoutEncounters: SubsetGraphPreview = {
      ...DAG_PREVIEW,
      waves: [DAG_PREVIEW.waves[0]!],
    };

    const { unmount } = render(
      <GraphHarness
        initialSelectedTable="dbo.Encounters"
        onSelectTableOverride={(table, setSelected, setPreview) => {
          setSelected(table);
          if (table === null) {
            setPreview(previewWithoutEncounters);
          }
        }}
      />,
    );

    const closeBtn = screen.getByRole('button', { name: 'Close table inspector selection' });
    closeBtn.focus();
    await user.keyboard('{Enter}');

    const canvasRegion = screen.getByRole('region', {
      name: 'Foreign-key cascade diagram canvas',
    });
    expect(canvasRegion).toHaveFocus();

    unmount();

    render(
      <GraphHarness
        initialSelectedTable="dbo.Encounters"
        onSelectTableOverride={(table, setSelected, setPreview) => {
          setSelected(table);
          if (table === null) {
            setPreview(EMPTY_PREVIEW);
          }
        }}
      />,
    );

    const closeBtn2 = screen.getByRole('button', { name: 'Close table inspector selection' });
    closeBtn2.focus();
    await user.keyboard('{Enter}');

    expect(document.getElementById('main-content')).toHaveFocus();
  });

  it('returns focus to the selected cycle edge button when pressing Enter on the clear cycle edge button', async () => {
    const user = userEvent.setup();
    render(<GraphHarness initialPreview={CYCLE_PREVIEW} />);

    const edgeBtn = screen.getByRole('button', { name: 'fk_users_account' });
    await user.click(edgeBtn);
    expect(edgeBtn).toHaveAttribute('aria-pressed', 'true');

    const clearBtn = screen.getByRole('button', { name: 'Clear selected cycle edge' });
    clearBtn.focus();
    expect(clearBtn).toHaveFocus();

    await user.keyboard('{Enter}');

    expect(
      screen.queryByRole('button', { name: 'Clear selected cycle edge' }),
    ).not.toBeInTheDocument();
    expect(edgeBtn).toHaveFocus();
  });

  it('exposes focusable ScrollableRegion landmarks for empty table inspector, read-only cycle inspector, and both canvas viewports', () => {
    const { unmount } = render(<GraphHarness initialPreview={DAG_PREVIEW} />);

    const dagCanvas = screen.getByRole('region', {
      name: 'Foreign-key cascade diagram canvas',
    });
    expect(dagCanvas).toHaveAttribute('tabindex', '0');
    expect(dagCanvas).toHaveClass('overflow-auto');

    const tableAside = screen.getByTestId('subset-table-inspector');
    expect(tableAside).not.toHaveClass('overflow-y-auto');
    const tableInspectorRegion = within(tableAside).getByRole('region', {
      name: 'Table inspector details',
    });
    expect(tableInspectorRegion).toHaveAttribute('tabindex', '0');
    expect(tableInspectorRegion).toHaveClass('overflow-y-auto');

    unmount();
    render(<GraphHarness initialPreview={CYCLE_PREVIEW} editable={false} />);

    const cycleCanvas = screen.getByRole('region', {
      name: 'Foreign-key cycle diagram canvas',
    });
    expect(cycleCanvas).toHaveAttribute('tabindex', '0');
    expect(cycleCanvas).toHaveClass('overflow-auto');

    const cycleAside = screen.getByTestId('subset-table-inspector');
    expect(cycleAside).not.toHaveClass('overflow-y-auto');
    const cycleInspectorRegion = within(cycleAside).getByRole('region', {
      name: 'Cycle inspector details',
    });
    expect(cycleInspectorRegion).toHaveAttribute('tabindex', '0');
    expect(cycleInspectorRegion).toHaveClass('overflow-y-auto');
  });

  it('preserves arrow-key node navigation and scrolls newly focused nodes into view', async () => {
    const user = userEvent.setup();
    render(<GraphHarness />);

    const patientsNode = screen.getByTestId('subset-graph-node-dbo.Patients');
    const encountersNode = screen.getByTestId('subset-graph-node-dbo.Encounters');
    const paymentsNode = screen.getByTestId('subset-graph-node-dbo.Payments');

    const scrollEncounters = vi.fn();
    const scrollPayments = vi.fn();
    const scrollPatients = vi.fn();
    encountersNode.scrollIntoView = scrollEncounters;
    paymentsNode.scrollIntoView = scrollPayments;
    patientsNode.scrollIntoView = scrollPatients;

    patientsNode.focus();
    expect(patientsNode).toHaveFocus();

    await user.keyboard('{ArrowDown}');
    expect(encountersNode).toHaveFocus();
    expect(scrollEncounters).toHaveBeenCalledWith({ block: 'nearest', inline: 'nearest' });

    await user.keyboard('{End}');
    expect(paymentsNode).toHaveFocus();
    expect(scrollPayments).toHaveBeenCalledWith({ block: 'nearest', inline: 'nearest' });

    await user.keyboard('{Home}');
    expect(patientsNode).toHaveFocus();
    expect(scrollPatients).toHaveBeenCalledWith({ block: 'nearest', inline: 'nearest' });
  });

  it('applies search highlight border only to nodes matching both searchQuery and activeRoleFilter', () => {
    render(<GraphHarness activeRoleFilter="downstream" searchQuery="dbo." />);

    const patientsNode = screen.getByTestId('subset-graph-node-dbo.Patients');
    const encountersNode = screen.getByTestId('subset-graph-node-dbo.Encounters');
    const paymentsNode = screen.getByTestId('subset-graph-node-dbo.Payments');

    // dbo.Patients matches "dbo." by name but is excluded by activeRoleFilter="downstream".
    expect(patientsNode).toHaveAttribute('data-dimmed', 'true');
    expect(patientsNode).toHaveClass('border-dashed');
    expect(patientsNode).not.toHaveClass('border-indigo-400');

    // Downstream nodes match both search and role filter and receive the search highlight border.
    expect(encountersNode).not.toHaveAttribute('data-dimmed');
    expect(encountersNode).toHaveClass('border-2', 'border-indigo-400');
    expect(paymentsNode).not.toHaveAttribute('data-dimmed');
    expect(paymentsNode).toHaveClass('border-2', 'border-indigo-400');
  });

  it('auto-scrolls to the first filtered match and does not re-scroll when zoom changes', () => {
    const { rerender } = render(
      <GraphHarness activeRoleFilter="downstream" searchQuery="" zoom={1} />,
    );

    const canvas = screen.getByRole('region', { name: 'Foreign-key cascade diagram canvas' });
    const scrollToSpy = vi.fn();
    canvas.scrollTo = scrollToSpy;
    Object.defineProperty(canvas, 'clientWidth', { configurable: true, value: 400 });
    Object.defineProperty(canvas, 'clientHeight', { configurable: true, value: 300 });

    // Activate search while role filter is active -> scrolls to dbo.Encounters (first downstream match), not dbo.Patients.
    rerender(<GraphHarness activeRoleFilter="downstream" searchQuery="dbo." zoom={1} />);

    const layout = layoutSubsetGraph(DAG_PREVIEW);
    const encountersNode = layout.nodesById.get('dbo.Encounters')!;
    expect(scrollToSpy).toHaveBeenCalledTimes(1);
    expect(scrollToSpy).toHaveBeenCalledWith({
      left: Math.max(0, encountersNode.x - 200 + encountersNode.width / 2),
      top: Math.max(0, encountersNode.y - 150 + encountersNode.height / 2),
      behavior: 'smooth',
    });

    // Changing zoom must not trigger search auto-scroll again.
    scrollToSpy.mockClear();
    rerender(<GraphHarness activeRoleFilter="downstream" searchQuery="dbo." zoom={1.3} />);
    rerender(<GraphHarness activeRoleFilter="downstream" searchQuery="dbo." zoom={0.85} />);
    expect(scrollToSpy).not.toHaveBeenCalled();
  });

  it('scrolls the canvas viewport to center the target node when clicking Incoming or Outgoing FK links in Table Inspector', async () => {
    const user = userEvent.setup();
    render(<GraphHarness initialSelectedTable="dbo.Encounters" zoom={1.2} />);

    const canvas = screen.getByRole('region', { name: 'Foreign-key cascade diagram canvas' });
    const scrollToSpy = vi.fn();
    canvas.scrollTo = scrollToSpy;
    Object.defineProperty(canvas, 'clientWidth', { configurable: true, value: 360 });
    Object.defineProperty(canvas, 'clientHeight', { configurable: true, value: 240 });

    const layout = layoutSubsetGraph(DAG_PREVIEW);
    const patientsNode = layout.nodesById.get('dbo.Patients')!;
    const paymentsNode = layout.nodesById.get('dbo.Payments')!;

    const inspector = screen.getByTestId('subset-table-inspector');
    await user.click(within(inspector).getByRole('button', { name: /dbo\.Payments/i }));

    expect(scrollToSpy).toHaveBeenCalledTimes(1);
    expect(scrollToSpy).toHaveBeenLastCalledWith({
      left: Math.max(0, paymentsNode.x * 1.2 - 180 + (paymentsNode.width * 1.2) / 2),
      top: Math.max(0, paymentsNode.y * 1.2 - 120 + (paymentsNode.height * 1.2) / 2),
      behavior: 'smooth',
    });

    await user.click(within(inspector).getByRole('button', { name: /dbo\.Encounters/i }));
    await user.click(within(inspector).getByRole('button', { name: /dbo\.Patients/i }));

    expect(scrollToSpy).toHaveBeenCalledTimes(3);
    expect(scrollToSpy).toHaveBeenLastCalledWith({
      left: Math.max(0, patientsNode.x * 1.2 - 180 + (patientsNode.width * 1.2) / 2),
      top: Math.max(0, patientsNode.y * 1.2 - 120 + (patientsNode.height * 1.2) / 2),
      behavior: 'smooth',
    });
  });

  it('renders a centered zero-match empty overlay and filtered matching count in Table Inspector', async () => {
    const user = userEvent.setup();
    const onClearFilters = vi.fn();

    render(
      <GraphHarness
        activeRoleFilter="downstream"
        roleFilterLabel="Downstream FK"
        searchQuery="invoices_v2"
        onClearFilters={onClearFilters}
      />,
    );

    const overlay = screen.getByTestId('subset-graph-empty-overlay');
    expect(overlay).toHaveTextContent('No tables match the active filter.');
    expect(overlay).toHaveTextContent('0 Downstream FK tables match "invoices_v2".');

    const inspector = screen.getByTestId('subset-table-inspector');
    expect(within(inspector).getByTestId('subset-inspector-matching-count')).toHaveTextContent(
      '0 of 3',
    );

    await user.click(within(overlay).getByRole('button', { name: 'Clear filters' }));
    expect(onClearFilters).toHaveBeenCalledTimes(1);

    await user.click(within(inspector).getByRole('button', { name: 'Clear filters' }));
    expect(onClearFilters).toHaveBeenCalledTimes(2);
  });

  it('forwards firstCycleBreakBtnRef to the first Cycle Inspector action button in list and selected-edge views', async () => {
    const user = userEvent.setup();
    const firstBtnRef: { current: HTMLButtonElement | null } = { current: null };

    function RefHarness() {
      const viewportRef = useRef<HTMLDivElement | null>(null);
      return (
        <SubsetCascadeGraph
          preview={CYCLE_PREVIEW}
          estimateByTable={ESTIMATES}
          activeRoleFilter={null}
          searchQuery=""
          selectedTable={null}
          onSelectTable={vi.fn()}
          zoom={1}
          viewportRef={viewportRef}
          editable={true}
          firstCycleBreakBtnRef={firstBtnRef}
          onAddCycleBreak={vi.fn()}
          onRemoveVirtualFkByName={vi.fn()}
          roleBadgeClass={roleBadgeClass}
          roleLabel={roleLabel}
          formatTableRowFlow={formatFlow}
          formatTableByteFlow={formatFlow}
        />
      );
    }

    render(<RefHarness />);
    const inspector = screen.getByTestId('subset-table-inspector');
    const firstPhysicalBtn = within(inspector).getByRole('button', {
      name: /Break physical edge \(fk_users_account\)/i,
    });
    expect(firstBtnRef.current).toBe(firstPhysicalBtn);

    // Selecting the virtual edge moves firstCycleBreakBtnRef to the selected edge's action button.
    await user.click(screen.getByRole('button', { name: 'Virtual · vfk_accounts_owner' }));
    const virtualActionBtn = within(inspector).getByRole('button', {
      name: /Remove virtual FK \(vfk_accounts_owner\)/i,
    });
    expect(firstBtnRef.current).toBe(virtualActionBtn);
  });

  it('makes the canvas inert and skips obscured table node buttons in Tab order when zero tables match', async () => {
    const user = userEvent.setup();
    const onClearFilters = vi.fn();

    const { rerender } = render(
      <>
        <button type="button">Before graph</button>
        <GraphHarness
          activeRoleFilter="downstream"
          roleFilterLabel="Downstream FK"
          searchQuery="invoices_v2"
          onClearFilters={onClearFilters}
        />
      </>,
    );

    const canvas = document.querySelector<HTMLDivElement>(
      '[aria-label="Foreign-key cascade diagram canvas"]',
    );
    expect(canvas).not.toBeNull();
    expect(canvas).toHaveAttribute('inert');
    expect(canvas).not.toHaveAttribute('tabindex');

    for (const tableId of ['dbo.Patients', 'dbo.Encounters', 'dbo.Payments']) {
      expect(screen.getByTestId(`subset-graph-node-${tableId}`)).toHaveAttribute('tabindex', '-1');
    }

    const beforeBtn = screen.getByRole('button', { name: 'Before graph' });
    beforeBtn.focus();
    await user.tab();

    const overlay = screen.getByTestId('subset-graph-empty-overlay');
    const overlayClearBtn = within(overlay).getByRole('button', { name: 'Clear filters' });
    expect(overlayClearBtn).toHaveFocus();

    rerender(
      <>
        <button type="button">Before graph</button>
        <GraphHarness activeRoleFilter={null} searchQuery="" onClearFilters={onClearFilters} />
      </>,
    );

    expect(canvas).not.toHaveAttribute('inert');
    expect(canvas).toHaveAttribute('tabindex', '0');
    for (const tableId of ['dbo.Patients', 'dbo.Encounters', 'dbo.Payments']) {
      expect(screen.getByTestId(`subset-graph-node-${tableId}`)).not.toHaveAttribute('tabindex');
    }
  });

  it('restores focus to the overlay Clear filters button or #main-content when closing Table Inspector during zero matches', async () => {
    const user = userEvent.setup();

    const { unmount } = render(
      <GraphHarness
        initialSelectedTable="dbo.Encounters"
        activeRoleFilter="downstream"
        roleFilterLabel="Downstream FK"
        searchQuery="invoices_v2"
        onClearFilters={vi.fn()}
      />,
    );

    const closeBtn = screen.getByRole('button', { name: 'Close table inspector selection' });
    closeBtn.focus();
    await user.keyboard('{Enter}');

    const overlay = screen.getByTestId('subset-graph-empty-overlay');
    expect(within(overlay).getByRole('button', { name: 'Clear filters' })).toHaveFocus();

    unmount();

    render(
      <GraphHarness
        initialSelectedTable="dbo.Encounters"
        activeRoleFilter="downstream"
        roleFilterLabel="Downstream FK"
        searchQuery="invoices_v2"
      />,
    );

    const closeBtnWithoutClear = screen.getByRole('button', {
      name: 'Close table inspector selection',
    });
    closeBtnWithoutClear.focus();
    await user.keyboard('{Enter}');

    expect(document.getElementById('main-content')).toHaveFocus();
  });

  it('announces filter count changes and empty states via LiveAnnouncerProvider without announcing on initial mount, zoom, or hover', async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <LiveAnnouncerProvider>
        <GraphHarness activeRoleFilter={null} searchQuery="" zoom={1} />
      </LiveAnnouncerProvider>,
    );

    const liveRegion = screen.getByTestId('live-announcer');
    expect(liveRegion).toHaveAttribute('role', 'status');
    expect(liveRegion).toHaveAttribute('aria-live', 'polite');
    expect(liveRegion).toHaveAttribute('aria-atomic', 'true');
    expect(liveRegion).toHaveTextContent('');

    // Zoom and hover changes must not trigger filter announcements.
    rerender(
      <LiveAnnouncerProvider>
        <GraphHarness activeRoleFilter={null} searchQuery="" zoom={1.4} />
      </LiveAnnouncerProvider>,
    );
    await user.hover(screen.getByTestId('subset-graph-node-dbo.Patients'));
    await user.unhover(screen.getByTestId('subset-graph-node-dbo.Patients'));
    expect(liveRegion).toHaveTextContent('');

    // Non-zero filtered match announces matching count of total tables.
    rerender(
      <LiveAnnouncerProvider>
        <GraphHarness
          activeRoleFilter="downstream"
          roleFilterLabel="Downstream FK"
          searchQuery=""
          zoom={1.4}
        />
      </LiveAnnouncerProvider>,
    );
    expect(liveRegion).toHaveTextContent('Showing 2 of 3 tables.');

    // Zero matches with role + search announces emptyDetailText and keeps no duplicate live attributes.
    rerender(
      <LiveAnnouncerProvider>
        <GraphHarness
          activeRoleFilter="downstream"
          roleFilterLabel="Downstream FK"
          searchQuery="invoices_v2"
          zoom={1.4}
        />
      </LiveAnnouncerProvider>,
    );
    expect(liveRegion).toHaveTextContent('0 Downstream FK tables match "invoices_v2".');
    expect(screen.getByTestId('subset-graph-empty-overlay')).not.toHaveAttribute('role', 'status');
    expect(screen.getByTestId('subset-inspector-matching-count')).not.toHaveAttribute(
      'role',
      'status',
    );

    // Zero matches with search-only filter.
    rerender(
      <LiveAnnouncerProvider>
        <GraphHarness activeRoleFilter={null} searchQuery="nonexistent" zoom={1.4} />
      </LiveAnnouncerProvider>,
    );
    expect(liveRegion).toHaveTextContent('0 tables match "nonexistent".');

    // Zero matches with role-only filter.
    rerender(
      <LiveAnnouncerProvider>
        <GraphHarness
          activeRoleFilter="upstream_lookup"
          roleFilterLabel="Lookup"
          searchQuery=""
          zoom={1.4}
        />
      </LiveAnnouncerProvider>,
    );
    expect(liveRegion).toHaveTextContent('0 tables match the Lookup role.');

    // Clearing filters announces all tables restored.
    rerender(
      <LiveAnnouncerProvider>
        <GraphHarness activeRoleFilter={null} searchQuery="" zoom={1.4} />
      </LiveAnnouncerProvider>,
    );
    expect(liveRegion).toHaveTextContent('Showing all 3 tables.');
  });
});

const MULTI_BRANCH_PREVIEW: SubsetGraphPreview = {
  valid: true,
  error: null,
  cycle: null,
  cycleEdgeCandidates: [],
  orphanedVirtualFks: [],
  waves: [
    {
      index: 0,
      steps: [
        {
          table: 'dbo.Patients',
          mode: 'de_identify',
          role: 'root',
          waveIndex: 0,
          samplePercent: 10,
          incomingEdges: [],
        },
        {
          table: 'dbo.Countries',
          mode: 'de_identify',
          role: 'upstream_lookup',
          waveIndex: 0,
          incomingEdges: [],
        },
      ],
    },
    {
      index: 1,
      steps: [
        {
          table: 'dbo.Encounters',
          mode: 'de_identify',
          role: 'downstream',
          waveIndex: 1,
          incomingEdges: [
            {
              fromTable: 'dbo.Patients',
              toTable: 'dbo.Encounters',
              constraintName: 'fk_encounters_patient',
              columns: ['patient_id'],
              referencedColumns: ['id'],
              direction: 'parent_to_child',
              origin: 'physical',
            },
          ],
        },
        {
          table: 'dbo.Regions',
          mode: 'de_identify',
          role: 'full',
          waveIndex: 1,
          incomingEdges: [
            {
              fromTable: 'dbo.Countries',
              toTable: 'dbo.Regions',
              constraintName: 'fk_regions_country',
              columns: ['country_id'],
              referencedColumns: ['id'],
              direction: 'parent_to_child',
              origin: 'physical',
            },
          ],
        },
      ],
    },
    {
      index: 2,
      steps: [
        {
          table: 'dbo.Payments',
          mode: 'de_identify',
          role: 'downstream',
          waveIndex: 2,
          incomingEdges: [
            {
              fromTable: 'dbo.Encounters',
              toTable: 'dbo.Payments',
              constraintName: 'vfk_payments_encounter',
              columns: ['encounter_id'],
              referencedColumns: ['id'],
              direction: 'parent_to_child',
              origin: 'virtual',
            },
          ],
        },
      ],
    },
  ],
};

describe('SubsetCascadeGraph hover render isolation', () => {
  it('does not re-render unaffected node cards or edges when hovering edges or moving focus across nodes', async () => {
    const user = userEvent.setup();
    const renderedNodes: string[] = [];
    const renderedEdges: string[] = [];
    const stableNoop = vi.fn();

    setSubsetGraphRenderObserver((kind, id) => {
      if (kind === 'node') {
        renderedNodes.push(id);
      } else {
        renderedEdges.push(id);
      }
    });

    try {
      function IsolatedHarness() {
        const [selectedTable, setSelectedTable] = useState<string | null>('dbo.Patients');
        const viewportRef = useRef<HTMLDivElement | null>(null);
        return (
          <SubsetCascadeGraph
            preview={MULTI_BRANCH_PREVIEW}
            estimateByTable={ESTIMATES}
            activeRoleFilter={null}
            searchQuery=""
            selectedTable={selectedTable}
            onSelectTable={setSelectedTable}
            zoom={1}
            viewportRef={viewportRef}
            editable={true}
            onAddCycleBreak={stableNoop}
            onRemoveVirtualFkByName={stableNoop}
            roleBadgeClass={roleBadgeClass}
            roleLabel={roleLabel}
            formatTableRowFlow={formatFlow}
            formatTableByteFlow={formatFlow}
          />
        );
      }

      render(<IsolatedHarness />);
      expect(renderedNodes).toHaveLength(5);
      expect(renderedEdges).toHaveLength(3);

      const edges = screen.getAllByTestId('subset-dag-edge');
      expect(edges).toHaveLength(3);

      // Hovering an edge re-renders only that edge and zero node cards.
      renderedNodes.length = 0;
      renderedEdges.length = 0;
      await user.hover(edges[0]!);
      expect(renderedNodes).toEqual([]);
      expect(renderedEdges).toHaveLength(1);
      expect(renderedEdges[0]).toContain('fk_regions_country');

      // Leaving the edge re-renders only that edge and zero node cards.
      renderedNodes.length = 0;
      renderedEdges.length = 0;
      await user.unhover(edges[0]!);
      expect(renderedNodes).toEqual([]);
      expect(renderedEdges).toHaveLength(1);
      expect(renderedEdges[0]).toContain('fk_regions_country');

      // Hovering dbo.Encounters while dbo.Patients is selected:
      // only dbo.Payments (dimmed -> active) and vfk_payments_encounter (unconnected -> connected)
      // change props; unrelated dbo.Countries, dbo.Regions, and fk_regions_country do not re-render.
      const encountersNode = screen.getByTestId('subset-graph-node-dbo.Encounters');
      const paymentsNode = screen.getByTestId('subset-graph-node-dbo.Payments');
      const countriesNode = screen.getByTestId('subset-graph-node-dbo.Countries');
      const regionsNode = screen.getByTestId('subset-graph-node-dbo.Regions');

      expect(paymentsNode).toHaveAttribute('data-dimmed', 'true');
      expect(countriesNode).toHaveAttribute('data-dimmed', 'true');
      expect(regionsNode).toHaveAttribute('data-dimmed', 'true');

      renderedNodes.length = 0;
      renderedEdges.length = 0;
      await user.hover(encountersNode);
      expect(paymentsNode).not.toHaveAttribute('data-dimmed');
      expect(countriesNode).toHaveAttribute('data-dimmed', 'true');
      expect(regionsNode).toHaveAttribute('data-dimmed', 'true');
      expect(renderedNodes).toEqual(['dbo.Payments']);
      expect(renderedEdges).toHaveLength(1);
      expect(renderedEdges[0]).toContain('vfk_payments_encounter');

      // Leaving hover restores dimmed state on dbo.Payments without touching unrelated nodes or edges.
      renderedNodes.length = 0;
      renderedEdges.length = 0;
      await user.unhover(encountersNode);
      expect(paymentsNode).toHaveAttribute('data-dimmed', 'true');
      expect(renderedNodes).toEqual(['dbo.Payments']);
      expect(renderedEdges).toHaveLength(1);
      expect(renderedEdges[0]).toContain('vfk_payments_encounter');
    } finally {
      setSubsetGraphRenderObserver(null);
    }
  });

  it('stacks DAG card headers with full-width table names above wide role badges and exposes title tooltips in cycle mode', () => {
    const longCyclePreview: SubsetGraphPreview = {
      ...CYCLE_PREVIEW,
      cycle: [
        'billing.customer_accounts',
        'billing.payment_ledger_entries',
        'billing.customer_accounts',
      ],
      cycleEdgeCandidates: [
        {
          fromSchema: 'billing',
          fromTable: 'payment_ledger_entries',
          toTable: 'billing.customer_accounts',
          constraintName: 'fk_ledger_customer',
          origin: 'physical',
        },
        {
          fromSchema: 'billing',
          fromTable: 'customer_accounts',
          toTable: 'billing.payment_ledger_entries',
          constraintName: 'vfk_customer_ledger',
          origin: 'virtual',
        },
      ],
    };

    const unionPreview: SubsetGraphPreview = {
      ...DAG_PREVIEW,
      waves: [
        {
          index: 0,
          steps: [
            {
              table: 'billing.customer_accounts',
              mode: 'de_identify',
              role: 'root',
              waveIndex: 0,
              samplePercent: 10,
              isUnionTarget: true,
              incomingEdges: [],
            },
          ],
        },
      ],
    };

    const wideRoleLabel = (
      role: SubsetPreviewRole,
      _samplePercent?: number,
      isUnionTarget?: boolean,
    ) => (role === 'root' && isUnionTarget ? 'Root + Downstream (Union)' : role);

    const { unmount } = render(
      <SubsetCascadeGraph
        preview={unionPreview}
        estimateByTable={ESTIMATES}
        activeRoleFilter={null}
        searchQuery=""
        selectedTable={null}
        onSelectTable={vi.fn()}
        zoom={1}
        viewportRef={{ current: null }}
        editable={true}
        onAddCycleBreak={vi.fn()}
        onRemoveVirtualFkByName={vi.fn()}
        roleBadgeClass={roleBadgeClass}
        roleLabel={wideRoleLabel}
        formatTableRowFlow={formatFlow}
        formatTableByteFlow={formatFlow}
      />,
    );

    const dagNode = screen.getByTestId('subset-graph-node-billing.customer_accounts');
    const dagNameSpan = within(dagNode).getByText('billing.customer_accounts');
    const dagRoleBadge = within(dagNode).getByText('Root + Downstream (Union)');
    expect(dagNameSpan).toHaveAttribute('title', 'billing.customer_accounts');
    expect(dagNameSpan.parentElement).toBe(dagNode);
    expect(dagRoleBadge.parentElement).not.toBe(dagNameSpan.parentElement);

    unmount();

    render(<GraphHarness initialPreview={longCyclePreview} />);
    const cycleNode = screen.getByTestId('subset-graph-node-billing.payment_ledger_entries');
    const cycleNameSpan = within(cycleNode).getByText('billing.payment_ledger_entries');
    const cycleBadge = within(cycleNode).getByText('Cycle');
    expect(cycleNameSpan).toHaveAttribute('title', 'billing.payment_ledger_entries');
    expect(cycleNameSpan.parentElement).toBe(cycleNode);
    expect(cycleBadge.parentElement).not.toBe(cycleNameSpan.parentElement);
  });

  it('renders active edge-label pills in a foreground pointer-events-none overlay above node cards with clamped x and centered text', () => {
    const skipWavePreview: SubsetGraphPreview = {
      valid: true,
      error: null,
      cycle: null,
      cycleEdgeCandidates: [],
      orphanedVirtualFks: [],
      waves: [
        {
          index: 0,
          steps: [
            {
              table: 'billing.customer_accounts',
              mode: 'de_identify',
              role: 'root',
              waveIndex: 0,
              samplePercent: 10,
              incomingEdges: [],
            },
          ],
        },
        {
          index: 1,
          steps: [
            {
              table: 'billing.invoice_headers',
              mode: 'de_identify',
              role: 'downstream',
              waveIndex: 1,
              incomingEdges: [
                {
                  fromTable: 'billing.customer_accounts',
                  toTable: 'billing.invoice_headers',
                  constraintName: 'fk_invoices_customer',
                  columns: ['customer_account_id'],
                  referencedColumns: ['id'],
                  direction: 'parent_to_child',
                  origin: 'physical',
                },
              ],
            },
          ],
        },
        {
          index: 2,
          steps: [
            {
              table: 'billing.payment_ledger_entries',
              mode: 'de_identify',
              role: 'downstream',
              waveIndex: 2,
              incomingEdges: [
                {
                  fromTable: 'billing.invoice_headers',
                  toTable: 'billing.payment_ledger_entries',
                  constraintName: 'fk_ledger_invoice',
                  columns: ['invoice_id'],
                  referencedColumns: ['id'],
                  direction: 'parent_to_child',
                  origin: 'physical',
                },
                {
                  fromTable: 'billing.customer_accounts',
                  toTable: 'billing.payment_ledger_entries',
                  constraintName: 'vfk_ledger_customer_account',
                  columns: ['customer_account_id'],
                  referencedColumns: ['id'],
                  direction: 'parent_to_child',
                  origin: 'virtual',
                },
              ],
            },
          ],
        },
      ],
    };

    const layout = layoutSubsetGraph(skipWavePreview);
    render(
      <GraphHarness
        initialPreview={skipWavePreview}
        initialSelectedTable="billing.customer_accounts"
      />,
    );

    const baseSvg = screen.getByRole('img', { name: 'Foreign-key cascade DAG diagram' });
    expect(baseSvg.querySelectorAll('rect')).toHaveLength(0);
    expect(baseSvg.querySelectorAll('text')).toHaveLength(0);

    const foregroundOverlay = screen.getByTestId('subset-dag-edge-labels');
    expect(foregroundOverlay).toHaveClass('pointer-events-none', 'z-30');

    // Foreground overlay must follow node cards in DOM order so pills render above opaque cards.
    const middleCard = screen.getByTestId('subset-graph-node-billing.invoice_headers');
    expect(
      middleCard.compareDocumentPosition(foregroundOverlay) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    const pills = within(foregroundOverlay).getAllByTestId('subset-dag-edge-label');
    expect(pills).toHaveLength(2);

    for (const pill of pills) {
      const rect = pill.querySelector('rect')!;
      const text = pill.querySelector('text')!;
      const rectX = Number(rect.getAttribute('x'));
      const rectW = Number(rect.getAttribute('width'));
      const textX = Number(text.getAttribute('x'));

      expect(rectX).toBeGreaterThanOrEqual(8);
      expect(rectX + rectW).toBeLessThanOrEqual(layout.width - 8);
      expect(textX).toBeCloseTo(rectX + rectW / 2, 3);
    }
  });
});
