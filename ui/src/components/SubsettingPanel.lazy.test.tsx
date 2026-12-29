import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CatalogTable, PolicySubsettingConfig, PolicyTableRule } from '../api/types';
import {
  MAX_LAZY_RETRIES,
  resetAllLazyLoaders,
  setLazyImportInterceptor,
} from '../lib/lazyWithRetry';
import { SubsettingPanel } from './SubsettingPanel';

const CATALOG: CatalogTable[] = [
  {
    id: 't1',
    schema_name: 'dbo',
    table_name: 'Patients',
    description: null,
    estimated_rows: 1000,
    estimated_bytes: 10000,
    primary_key: ['patient_id'],
    foreign_keys: [],
    columns: [],
  },
  {
    id: 't2',
    schema_name: 'dbo',
    table_name: 'Encounters',
    description: null,
    estimated_rows: 3000,
    estimated_bytes: 30000,
    primary_key: ['encounter_id'],
    foreign_keys: [
      {
        constraint_name: 'FK_Encounters_Patients',
        columns: ['patient_id'],
        referenced_schema: 'dbo',
        referenced_table: 'Patients',
        referenced_columns: ['patient_id'],
      },
    ],
    columns: [],
  },
  {
    id: 't3',
    schema_name: 'dbo',
    table_name: 'AuditLogs',
    description: null,
    estimated_rows: 50000,
    estimated_bytes: 500000,
    primary_key: ['log_id'],
    foreign_keys: [],
    columns: [],
  },
];

const TABLES: PolicyTableRule[] = [
  {
    schema_name: 'dbo',
    table_name: 'Patients',
    mode: 'de_identify',
    columns: [{ column: 'patient_id', action: 'keep', classification: 'public' }],
    rows: [],
  },
  {
    schema_name: 'dbo',
    table_name: 'Encounters',
    mode: 'de_identify',
    columns: [{ column: 'encounter_id', action: 'keep', classification: 'public' }],
    rows: [],
  },
  {
    schema_name: 'dbo',
    table_name: 'AuditLogs',
    mode: 'truncate',
    columns: [{ column: 'log_id', action: 'keep', classification: 'public' }],
    rows: [],
  },
];

const VALID_SUBSETTING: PolicySubsettingConfig = {
  targets: [
    {
      target_schema: 'dbo',
      target_table: 'Patients',
      sample_percent: 10,
      root_predicate: null,
    },
  ],
  seed_ref: 'lazy-graph-seed',
  lookup_mode: 'full',
  out_of_subset_mode: 'full',
  cycle_break_edges: [],
  virtual_foreign_keys: [],
};

const CYCLIC_CATALOG: CatalogTable[] = [
  {
    id: 'c1',
    schema_name: 'dbo',
    table_name: 'Orders',
    description: null,
    estimated_rows: 1000,
    estimated_bytes: 10000,
    primary_key: ['order_id'],
    foreign_keys: [
      {
        constraint_name: 'FK_Orders_Invoices',
        columns: ['invoice_id'],
        referenced_schema: 'dbo',
        referenced_table: 'Invoices',
        referenced_columns: ['invoice_id'],
      },
    ],
    columns: [],
  },
  {
    id: 'c2',
    schema_name: 'dbo',
    table_name: 'Invoices',
    description: null,
    estimated_rows: 1000,
    estimated_bytes: 10000,
    primary_key: ['invoice_id'],
    foreign_keys: [
      {
        constraint_name: 'FK_Invoices_Orders',
        columns: ['order_id'],
        referenced_schema: 'dbo',
        referenced_table: 'Orders',
        referenced_columns: ['order_id'],
      },
    ],
    columns: [],
  },
];

const CYCLIC_TABLES: PolicyTableRule[] = [
  {
    schema_name: 'dbo',
    table_name: 'Orders',
    mode: 'de_identify',
    columns: [{ column: 'order_id', action: 'keep', classification: 'public' }],
    rows: [],
  },
  {
    schema_name: 'dbo',
    table_name: 'Invoices',
    mode: 'de_identify',
    columns: [{ column: 'invoice_id', action: 'keep', classification: 'public' }],
    rows: [],
  },
];

const CYCLIC_SUBSETTING: PolicySubsettingConfig = {
  targets: [
    {
      target_schema: 'dbo',
      target_table: 'Orders',
      sample_percent: 10,
      root_predicate: null,
    },
  ],
  seed_ref: 'lazy-cycle-seed',
  lookup_mode: 'full',
  out_of_subset_mode: 'full',
  cycle_break_edges: [],
  virtual_foreign_keys: [],
};

describe('SubsettingPanelBody lazy-loaded SubsetCascadeGraph', () => {
  beforeEach(() => {
    resetAllLazyLoaders();
    setLazyImportInterceptor(null);
  });

  afterEach(() => {
    setLazyImportInterceptor(null);
    resetAllLazyLoaders();
    vi.restoreAllMocks();
  });

  it('keeps SubsetCascadeGraph and subsetGraphLayout out of static value imports in SubsettingPanelBody', () => {
    const bodySource = readFileSync(
      resolve(process.cwd(), 'src/components/SubsettingPanelBody.tsx'),
      'utf8',
    );

    const staticValueImportRe = /^\s*import\s+(?!type\b)[\s\S]*?\s+from\s+['"]([^'"]+)['"];?/gm;
    const staticValueSpecifiers = Array.from(bodySource.matchAll(staticValueImportRe), (m) => m[1]);

    expect(staticValueSpecifiers).not.toContain('./SubsetCascadeGraph');
    expect(staticValueSpecifiers).not.toContain('../lib/subsetGraphLayout');
    expect(bodySource).not.toMatch(/from\s+['"]\.\.\/lib\/subsetGraphLayout['"]/);
  });

  it('does not load SubsetCascadeGraph in default Waves or Table views, and loads on demand in Graph view with Enter-key search selection', async () => {
    const user = userEvent.setup();
    let graphAttempts = 0;

    setLazyImportInterceptor((id, importer) => {
      if (id === 'subset-cascade-graph') {
        graphAttempts += 1;
      }
      return importer();
    });

    render(
      <SubsettingPanel
        tables={TABLES}
        catalogTables={CATALOG}
        subsetting={VALID_SUBSETTING}
        editable={true}
        onChange={vi.fn()}
      />,
    );

    const preview = await screen.findByTestId('fk-cascade-preview');
    expect(within(preview).getByRole('button', { name: 'Waves' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(graphAttempts).toBe(0);

    // Switching to Table view also avoids fetching the graph chunk.
    await user.click(within(preview).getByRole('button', { name: 'Table' }));
    expect(within(preview).getByRole('table')).toBeInTheDocument();
    expect(graphAttempts).toBe(0);

    // Switching to Graph view fetches the graph chunk on demand.
    await user.click(within(preview).getByRole('button', { name: 'Graph' }));
    const graph = await within(preview).findByTestId('subset-dag-graph');
    expect(graph).toBeInTheDocument();
    expect(graphAttempts).toBe(1);

    // Pressing Enter in the search box immediately selects the first matching node without
    // requiring filterDagNodes to be imported into SubsettingPanelBody.
    const searchInput = within(preview).getByRole('searchbox', { name: 'Find table' });
    await user.type(searchInput, 'Encounters{Enter}');
    expect(within(preview).getByTestId('subset-table-inspector')).toHaveTextContent(
      'dbo.Encounters',
    );
  });

  it('loads SubsetCascadeGraph on demand when a foreign-key cycle is present', async () => {
    let graphAttempts = 0;

    setLazyImportInterceptor((id, importer) => {
      if (id === 'subset-cascade-graph') {
        graphAttempts += 1;
      }
      return importer();
    });

    render(
      <SubsettingPanel
        tables={CYCLIC_TABLES}
        catalogTables={CYCLIC_CATALOG}
        subsetting={CYCLIC_SUBSETTING}
        editable={true}
        onChange={vi.fn()}
      />,
    );

    const preview = await screen.findByTestId('fk-cascade-preview');
    const graph = await within(preview).findByTestId('subset-dag-graph');
    expect(graph).toBeInTheDocument();
    expect(within(graph).getAllByTestId('subset-cycle-edge-path').length).toBeGreaterThan(0);
    expect(graphAttempts).toBe(1);
  });

  it('isolates graph chunk failures in LazyInlineSection while keeping Waves, Table, and form state intact, and recovers on Try again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const user = userEvent.setup();

    let shouldFail = true;
    let graphAttempts = 0;

    setLazyImportInterceptor((id, importer) => {
      if (id === 'subset-cascade-graph') {
        graphAttempts += 1;
        if (shouldFail) {
          return Promise.reject(
            new TypeError('Failed to fetch dynamically imported module: SubsetCascadeGraph.js'),
          );
        }
      }
      return importer();
    });

    render(
      <SubsettingPanel
        tables={TABLES}
        catalogTables={CATALOG}
        subsetting={VALID_SUBSETTING}
        editable={true}
        onChange={vi.fn()}
      />,
    );

    const preview = await screen.findByTestId('fk-cascade-preview');
    await user.click(within(preview).getByRole('button', { name: 'Graph' }));

    const alert = await within(preview).findByRole('alert');
    expect(graphAttempts).toBe(MAX_LAZY_RETRIES + 1);
    expect(alert).toHaveTextContent('Unable to load cascade graph.');
    expect(alert).toHaveTextContent(
      'This section could not be loaded after a brief network interruption.',
    );

    // Policy form controls and view switcher remain intact while the graph chunk failed.
    expect(screen.getByRole('combobox', { name: 'Target table' })).toBeInTheDocument();
    expect(within(preview).getByRole('button', { name: 'Waves' })).toBeEnabled();
    expect(within(preview).getByRole('button', { name: 'Table' })).toBeEnabled();

    // Switching back to Waves works and resets the failed loader on unmount, or clicking Try again recovers directly.
    shouldFail = false;
    await user.click(within(alert).getByRole('button', { name: 'Try again' }));

    expect(await within(preview).findByTestId('subset-dag-graph')).toBeInTheDocument();
    expect(graphAttempts).toBe(MAX_LAZY_RETRIES + 2);
  });
});
