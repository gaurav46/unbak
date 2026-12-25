import { useRef, useState } from 'react';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { TableSubsetEstimate } from '../api/types';
import type { SubsetGraphPreview, SubsetPreviewRole } from '../lib/subsetGraph';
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
        activeRoleFilter={null}
        searchQuery=""
        selectedTable={selectedTable}
        onSelectTable={(table) => {
          if (onSelectTableOverride) {
            onSelectTableOverride(table, setSelectedTable, setPreview);
          } else {
            setSelectedTable(table);
          }
        }}
        zoom={1}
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
});
