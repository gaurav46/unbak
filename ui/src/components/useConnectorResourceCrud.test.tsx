import { act, renderHook } from '@testing-library/react';
import type { SubmitEvent } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { useConnectorResourceCrud } from './useConnectorResourceCrud';

interface DummyItem {
  id: string;
  name: string;
  secretId: string;
}

interface DummyForm {
  name: string;
  secretId: string;
  sshTunnelSecretId: string;
}

function makeDummyMutations() {
  return {
    createMutation: {
      isPending: false,
      mutate: vi.fn(),
      mutateAsync: vi.fn().mockResolvedValue({}),
    },
    updateMutation: {
      isPending: false,
      mutate: vi.fn(),
      mutateAsync: vi.fn().mockResolvedValue({}),
    },
    testMutation: {
      isPending: false,
      mutate: vi.fn(),
    },
    testByIdMutation: {
      isPending: false,
      mutate: vi.fn(),
    },
  };
}

function fakeSubmitEvent(): SubmitEvent<HTMLFormElement> {
  return { preventDefault: vi.fn() } as unknown as SubmitEvent<HTMLFormElement>;
}

describe('useConnectorResourceCrud', () => {
  it('clears addFieldErrors and editFieldErrors when setAddSecretId or setEditSecretId is called', () => {
    const mutations = makeDummyMutations();
    const { result } = renderHook(() =>
      useConnectorResourceCrud<DummyItem, DummyForm, DummyForm, DummyForm>({
        idPrefix: 'sink',
        emptyForm: () => ({ name: 'iceberg-lake', secretId: '', sshTunnelSecretId: '' }),
        itemToForm: (item) => ({
          name: item.name,
          secretId: item.secretId,
          sshTunnelSecretId: '',
        }),
        validatePayload: (form) => {
          if (!form.secretId) {
            return {
              error: 'Select a credential secret.',
              fieldErrors: { secretId: 'Secret Key is required.' },
              firstInvalidFieldIdSuffix: 'secret',
            };
          }
          return { create: form, test: form, update: form };
        },
        canReadKeys: true,
        ...mutations,
      }),
    );

    // Trigger add form validation error on secretId
    act(() => {
      result.current.handleCreate(fakeSubmitEvent());
    });
    expect(result.current.addError).toBeNull();
    expect(result.current.addFieldErrors).toEqual({ secretId: 'Secret Key is required.' });

    // Setting secretId clears addFieldErrors immediately
    act(() => {
      result.current.setAddSecretId('00000000-0000-4000-8014-000000000005');
    });
    expect(result.current.addForm.secretId).toBe('00000000-0000-4000-8014-000000000005');
    expect(result.current.addError).toBeNull();
    expect(result.current.addFieldErrors).toEqual({});

    // Open edit form and trigger edit validation error on secretId
    act(() => {
      result.current.handleOpenEdit({ id: 'sink-1', name: 'iceberg-lake', secretId: '' });
    });
    act(() => {
      result.current.handleSaveEdit(fakeSubmitEvent(), 'sink-1');
    });
    expect(result.current.editError).toBeNull();
    expect(result.current.editFieldErrors).toEqual({ secretId: 'Secret Key is required.' });

    // Setting edit secretId clears editFieldErrors immediately
    act(() => {
      result.current.setEditSecretId('00000000-0000-4000-8014-000000000006');
    });
    expect(result.current.editForm.secretId).toBe('00000000-0000-4000-8014-000000000006');
    expect(result.current.editError).toBeNull();
    expect(result.current.editFieldErrors).toEqual({});
  });

  it('tracks isAddDirty and addValidationError, guards dirty add-panel close, and resets addForm on discard or saveAddAsync', async () => {
    const mutations = makeDummyMutations();
    let pendingAction: (() => void) | null = null;
    const onRequestNavigation = vi.fn((action: () => void) => {
      pendingAction = action;
      return false;
    });
    const emptyForm = () => ({ name: '', secretId: '', sshTunnelSecretId: '' });

    const { result } = renderHook(() =>
      useConnectorResourceCrud<DummyItem, DummyForm, DummyForm, DummyForm>({
        idPrefix: 'conn',
        emptyForm,
        itemToForm: (item) => ({
          name: item.name,
          secretId: item.secretId,
          sshTunnelSecretId: '',
        }),
        validatePayload: (form) => {
          if (!form.name.trim()) {
            return {
              error: 'Connection Name is required.',
              fieldErrors: { name: 'Connection Name is required.' },
              firstInvalidFieldIdSuffix: 'name',
            };
          }
          return { create: form, test: form, update: form };
        },
        canReadKeys: true,
        onRequestNavigation,
        ...mutations,
      }),
    );

    expect(result.current.isAddDirty).toBe(false);
    expect(result.current.addValidationError).toBeNull();

    // Opening add form starts clean with validation error for missing required name.
    act(() => {
      result.current.handleAddDisclosureChange(true);
    });
    expect(result.current.showForm).toBe(true);
    expect(result.current.isAddDirty).toBe(false);
    expect(result.current.addValidationError).toBe('Connection Name is required.');

    // Closing a clean add form does not invoke onRequestNavigation.
    act(() => {
      result.current.handleAddDisclosureChange(false);
    });
    expect(onRequestNavigation).not.toHaveBeenCalled();
    expect(result.current.showForm).toBe(false);

    // Reopen, edit addForm -> becomes dirty; closing invokes onRequestNavigation.
    act(() => {
      result.current.handleAddDisclosureChange(true);
    });
    act(() => {
      result.current.handleAddFormChange({
        name: 'clinical-pg-draft',
        secretId: '',
        sshTunnelSecretId: '',
      });
    });
    expect(result.current.isAddDirty).toBe(true);
    expect(result.current.addValidationError).toBeNull();

    act(() => {
      result.current.handleAddDisclosureChange(false);
    });
    expect(onRequestNavigation).toHaveBeenCalledTimes(1);
    expect(result.current.showForm).toBe(true);

    // Executing the guarded discard resets addForm and closes the panel.
    act(() => {
      pendingAction?.();
    });
    expect(result.current.showForm).toBe(false);
    expect(result.current.isAddDirty).toBe(false);
    expect(result.current.addForm).toEqual(emptyForm());

    // Reopening shows clean default fields, and saveAddAsync persists and resets.
    act(() => {
      result.current.handleAddDisclosureChange(true);
    });
    expect(result.current.addForm).toEqual(emptyForm());
    act(() => {
      result.current.handleAddFormChange({
        name: 'clinical-pg-saved',
        secretId: '',
        sshTunnelSecretId: '',
      });
    });
    await act(async () => {
      await result.current.saveAddAsync();
    });
    expect(mutations.createMutation.mutateAsync).toHaveBeenCalledWith({
      name: 'clinical-pg-saved',
      secretId: '',
      sshTunnelSecretId: '',
    });
    expect(result.current.showForm).toBe(false);
    expect(result.current.isAddDirty).toBe(false);
    expect(result.current.addForm).toEqual(emptyForm());
  });
});
