import { useState } from 'react';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import type { CatalogTable, PolicyVirtualForeignKey } from '../api/types';
import { PolicyVirtualForeignKeysModal } from './PolicyVirtualForeignKeysModal';

const CATALOG_TABLES: CatalogTable[] = [
  {
    id: 'tbl-claims',
    schema_name: 'dbo',
    table_name: 'claims',
    primary_key: ['claim_id'],
    foreign_keys: [],
    columns: [
      {
        id: 'col-claim-id',
        name: 'claim_id',
        native_type: 'bigint',
        logical_type: 'int64',
        nullable: false,
        ordinal: 1,
        is_primary_key: true,
      },
      {
        id: 'col-patient-id',
        name: 'patient_id',
        native_type: 'bigint',
        logical_type: 'int64',
        nullable: false,
        ordinal: 2,
        is_primary_key: false,
      },
    ],
  },
  {
    id: 'tbl-patients',
    schema_name: 'dbo',
    table_name: 'patients',
    primary_key: ['patient_id'],
    foreign_keys: [],
    columns: [
      {
        id: 'col-patients-pk',
        name: 'patient_id',
        native_type: 'bigint',
        logical_type: 'int64',
        nullable: false,
        ordinal: 1,
        is_primary_key: true,
      },
    ],
  },
];

function makeEdge(name: string): PolicyVirtualForeignKey {
  return {
    name,
    child_schema: 'dbo',
    child_table: 'claims',
    child_columns: ['patient_id'],
    parent_schema: 'dbo',
    parent_table: 'patients',
    parent_columns: ['patient_id'],
  };
}

function ModalHarness({
  initialEdges = [],
  legacyEdges = [],
  editable = true,
  initialOpen = true,
}: {
  initialEdges?: PolicyVirtualForeignKey[];
  legacyEdges?: PolicyVirtualForeignKey[];
  editable?: boolean;
  initialOpen?: boolean;
}) {
  const [open, setOpen] = useState(initialOpen);
  const [edges, setEdges] = useState<PolicyVirtualForeignKey[]>(initialEdges);

  return (
    <div>
      <main id="main-content" tabIndex={-1}>
        <button type="button" onClick={() => setOpen(true)}>
          Open virtual FKs
        </button>
      </main>
      <PolicyVirtualForeignKeysModal
        open={open}
        onClose={() => setOpen(false)}
        editable={editable}
        catalogTables={CATALOG_TABLES}
        policyVirtualFks={edges}
        legacySubsettingVirtualFks={legacyEdges}
        onSavePolicyVirtualFks={setEdges}
      />
    </div>
  );
}

describe('PolicyVirtualForeignKeysModal', () => {
  it('restores sibling focus when removing middle, last, and sole edges without escaping the modal', async () => {
    const user = userEvent.setup();
    render(
      <ModalHarness
        initialEdges={[makeEdge('vfk_alpha'), makeEdge('vfk_beta'), makeEdge('vfk_gamma')]}
      />,
    );

    const dialog = screen.getByTestId('policy-virtual-fks-modal');

    // Removing the middle edge focuses the next sibling Remove button (vfk_gamma).
    const removeBeta = within(dialog).getByRole('button', {
      name: 'Remove virtual foreign key vfk_beta',
    });
    removeBeta.focus();
    await user.click(removeBeta);

    const removeGamma = within(dialog).getByRole('button', {
      name: 'Remove virtual foreign key vfk_gamma',
    });
    expect(removeGamma).toHaveFocus();

    // Removing the last edge focuses the previous sibling Remove button (vfk_alpha).
    await user.click(removeGamma);
    const removeAlpha = within(dialog).getByRole('button', {
      name: 'Remove virtual foreign key vfk_alpha',
    });
    expect(removeAlpha).toHaveFocus();

    // Removing the sole remaining edge focuses the vfk-edge-name input inside the modal.
    await user.click(removeAlpha);
    const edgeNameInput = within(dialog).getByLabelText('Edge name');
    expect(edgeNameInput).toHaveAttribute('id', 'vfk-edge-name');
    expect(edgeNameInput).toHaveFocus();
    expect(document.getElementById('main-content')).not.toHaveFocus();
  });

  it('renders role="alert" with an SVG icon, links only the offending enabled control, and clears on edit', async () => {
    const user = userEvent.setup();
    render(<ModalHarness initialEdges={[makeEdge('vfk_existing')]} />);

    const dialog = screen.getByTestId('policy-virtual-fks-modal');
    const edgeNameInput = within(dialog).getByLabelText('Edge name');
    const childTableSelect = within(dialog).getByLabelText('Child table (referencing)');
    const childColumnSelect = within(dialog).getByLabelText('Child column');
    const parentTableSelect = within(dialog).getByLabelText('Parent table (referenced PK)');
    const parentColumnSelect = within(dialog).getByLabelText('Parent column');
    const addButton = within(dialog).getByRole('button', { name: 'Add virtual foreign key' });

    // 1. Empty name -> targets vfk-edge-name.
    await user.click(addButton);
    const alert = within(dialog).getByRole('alert');
    expect(alert).toHaveAttribute('id', 'vfk-form-error');
    expect(alert).toHaveTextContent('Enter a unique name for the virtual foreign key.');
    expect(alert.querySelector('svg')).toBeInTheDocument();
    expect(edgeNameInput).toHaveAttribute('aria-invalid', 'true');
    expect(edgeNameInput).toHaveAttribute('aria-describedby', 'vfk-form-error');
    expect(edgeNameInput).toHaveFocus();
    expect(childTableSelect).not.toHaveAttribute('aria-invalid');
    expect(childColumnSelect).not.toHaveAttribute('aria-invalid');
    expect(parentTableSelect).not.toHaveAttribute('aria-invalid');
    expect(parentColumnSelect).not.toHaveAttribute('aria-invalid');

    // Editing clears the error and ARIA invalid attributes.
    await user.type(edgeNameInput, 'vfk_existing');
    expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument();
    expect(edgeNameInput).not.toHaveAttribute('aria-invalid');
    expect(edgeNameInput).not.toHaveAttribute('aria-describedby');

    // 2. Duplicate name -> targets vfk-edge-name.
    await user.click(addButton);
    expect(within(dialog).getByRole('alert')).toHaveTextContent(
      'A virtual foreign key named "vfk_existing" already exists in this policy.',
    );
    expect(edgeNameInput).toHaveAttribute('aria-invalid', 'true');
    expect(edgeNameInput).toHaveAttribute('aria-describedby', 'vfk-form-error');

    // 3. Missing child table -> targets vfk-child-table, never disabled vfk-child-column.
    await user.clear(edgeNameInput);
    await user.type(edgeNameInput, 'vfk_new_edge');
    await user.click(addButton);
    expect(within(dialog).getByRole('alert')).toHaveTextContent(
      'Select a child table and referencing column.',
    );
    expect(childTableSelect).toHaveAttribute('aria-invalid', 'true');
    expect(childTableSelect).toHaveAttribute('aria-describedby', 'vfk-form-error');
    expect(childTableSelect).toHaveFocus();
    expect(childColumnSelect).toBeDisabled();
    expect(childColumnSelect).not.toHaveAttribute('aria-invalid');
    expect(childColumnSelect).not.toHaveAttribute('aria-describedby');

    // 4. Child table selected, missing child column -> targets enabled vfk-child-column.
    await user.selectOptions(childTableSelect, 'dbo.claims');
    expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument();
    await user.click(addButton);
    expect(childColumnSelect).toBeEnabled();
    expect(childColumnSelect).toHaveAttribute('aria-invalid', 'true');
    expect(childColumnSelect).toHaveAttribute('aria-describedby', 'vfk-form-error');
    expect(childColumnSelect).toHaveFocus();
    expect(childTableSelect).not.toHaveAttribute('aria-invalid');

    // 5. Missing parent table -> targets vfk-parent-table, never disabled vfk-parent-column.
    await user.selectOptions(childColumnSelect, 'patient_id');
    await user.click(addButton);
    expect(within(dialog).getByRole('alert')).toHaveTextContent(
      'Select a parent table and referenced column.',
    );
    expect(parentTableSelect).toHaveAttribute('aria-invalid', 'true');
    expect(parentTableSelect).toHaveAttribute('aria-describedby', 'vfk-form-error');
    expect(parentTableSelect).toHaveFocus();
    expect(parentColumnSelect).toBeDisabled();
    expect(parentColumnSelect).not.toHaveAttribute('aria-invalid');
    expect(parentColumnSelect).not.toHaveAttribute('aria-describedby');

    // 6. Parent table selected, missing parent column -> targets enabled vfk-parent-column.
    await user.selectOptions(parentTableSelect, 'dbo.patients');
    await user.click(addButton);
    expect(parentColumnSelect).toBeEnabled();
    expect(parentColumnSelect).toHaveAttribute('aria-invalid', 'true');
    expect(parentColumnSelect).toHaveAttribute('aria-describedby', 'vfk-form-error');
    expect(parentColumnSelect).toHaveFocus();
    expect(parentTableSelect).not.toHaveAttribute('aria-invalid');
  });

  it('mounts a persistent role="status" live region, announces add and remove, and resets on close', async () => {
    const user = userEvent.setup();
    render(<ModalHarness initialEdges={[]} />);

    const dialog = screen.getByTestId('policy-virtual-fks-modal');

    // Persistent role="status" node mounts immediately on open before any mutation.
    const statusNode = within(dialog).getByRole('status');
    expect(statusNode).toBeInTheDocument();
    expect(statusNode).toHaveAttribute('aria-live', 'polite');
    expect(statusNode).toHaveAttribute('aria-atomic', 'true');
    expect(statusNode).toHaveTextContent('');

    // Add an edge and verify announcement includes edge name and updated count.
    await user.type(within(dialog).getByLabelText('Edge name'), 'vfk_claims_patient');
    await user.selectOptions(
      within(dialog).getByLabelText('Child table (referencing)'),
      'dbo.claims',
    );
    await user.selectOptions(within(dialog).getByLabelText('Child column'), 'patient_id');
    await user.selectOptions(
      within(dialog).getByLabelText('Parent table (referenced PK)'),
      'dbo.patients',
    );
    await user.selectOptions(within(dialog).getByLabelText('Parent column'), 'patient_id');
    await user.click(within(dialog).getByRole('button', { name: 'Add virtual foreign key' }));

    expect(statusNode).toHaveTextContent(
      'Added virtual foreign key "vfk_claims_patient". 1 edge configured.',
    );

    // Remove the edge and verify announcement includes edge name and remaining count.
    await user.click(
      within(dialog).getByRole('button', {
        name: 'Remove virtual foreign key vfk_claims_patient',
      }),
    );
    expect(statusNode).toHaveTextContent(
      'Removed virtual foreign key "vfk_claims_patient". 0 edges remaining.',
    );

    // Triggering a validation error clears any prior status banner so it does not sit alongside role="alert".
    await user.click(within(dialog).getByRole('button', { name: 'Add virtual foreign key' }));
    expect(within(dialog).getByRole('alert')).toBeInTheDocument();
    expect(statusNode).toHaveTextContent('');

    // Closing and reopening resets active validation errors.
    await user.click(within(dialog).getByRole('button', { name: 'Done' }));
    expect(screen.queryByTestId('policy-virtual-fks-modal')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Open virtual FKs' }));
    const reopenedDialog = screen.getByTestId('policy-virtual-fks-modal');
    expect(within(reopenedDialog).getByRole('status')).toHaveTextContent('');
    expect(within(reopenedDialog).queryByRole('alert')).not.toBeInTheDocument();

    // Closing and reopening also resets an active status announcement so it does not replay.
    await user.type(within(reopenedDialog).getByLabelText('Edge name'), 'vfk_reopen_check');
    await user.selectOptions(within(reopenedDialog).getByLabelText('Child column'), 'patient_id');
    await user.selectOptions(within(reopenedDialog).getByLabelText('Parent column'), 'patient_id');
    await user.click(
      within(reopenedDialog).getByRole('button', { name: 'Add virtual foreign key' }),
    );
    expect(within(reopenedDialog).getByRole('status')).toHaveTextContent(
      'Added virtual foreign key "vfk_reopen_check". 1 edge configured.',
    );

    await user.click(within(reopenedDialog).getByRole('button', { name: 'Done' }));
    await user.click(screen.getByRole('button', { name: 'Open virtual FKs' }));
    const reopenedAgain = screen.getByTestId('policy-virtual-fks-modal');
    expect(within(reopenedAgain).getByRole('status')).toHaveTextContent('');
  });
});
