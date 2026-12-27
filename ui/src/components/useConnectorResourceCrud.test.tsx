import { act, renderHook } from '@testing-library/react';
import type { SubmitEvent } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { ConnectionTestResponse } from '../api/types';
import { useConnectorResourceCrud } from './useConnectorResourceCrud';

interface MutationCallbacks<TData = unknown> {
  onSuccess?: (data: TData) => void;
  onError?: (error: unknown) => void;
  onSettled?: () => void;
}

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

  it('discards stale add probe responses after field edits, secret changes, or discard and keeps newer probes active', () => {
    const callbacks: Array<MutationCallbacks<ConnectionTestResponse>> = [];
    const mutations = makeDummyMutations();
    mutations.testMutation.mutate = vi.fn(
      (_vars: DummyForm, opts?: MutationCallbacks<ConnectionTestResponse>) => {
        callbacks.push(opts ?? {});
      },
    );

    const { result } = renderHook(() =>
      useConnectorResourceCrud<DummyItem, DummyForm, DummyForm, DummyForm>({
        idPrefix: 'conn',
        emptyForm: () => ({ name: 'pg-main', secretId: 'sec-1', sshTunnelSecretId: '' }),
        itemToForm: (item) => ({
          name: item.name,
          secretId: item.secretId,
          sshTunnelSecretId: '',
        }),
        validatePayload: (form) => ({ create: form, test: form, update: form }),
        canReadKeys: true,
        ...mutations,
      }),
    );

    // 1. Field edit mid-probe invalidates stale success and clears isTestingAdd immediately.
    act(() => {
      result.current.handleAddDisclosureChange(true);
    });
    act(() => {
      result.current.handleTestAdd();
    });
    expect(result.current.isTestingAdd).toBe(true);
    expect(mutations.testMutation.mutate).toHaveBeenCalledTimes(1);

    act(() => {
      result.current.handleAddFormChange({
        name: 'pg-main-fixed',
        secretId: 'sec-1',
        sshTunnelSecretId: '',
      });
    });
    expect(result.current.isTestingAdd).toBe(false);

    // Start a second probe before the first settles; settling probe #1 must not clear probe #2.
    act(() => {
      result.current.handleTestAdd();
    });
    expect(result.current.isTestingAdd).toBe(true);
    expect(mutations.testMutation.mutate).toHaveBeenCalledTimes(2);

    act(() => {
      callbacks[0]?.onSuccess?.({ ok: true, status: 'pass', total_latency_ms: 10, steps: [] });
      callbacks[0]?.onSettled?.();
    });
    expect(result.current.addProbe).toBeNull();
    expect(result.current.isTestingAdd).toBe(true);

    // Settling probe #2 writes addProbe and clears isTestingAdd.
    act(() => {
      callbacks[1]?.onSuccess?.({ ok: true, status: 'pass', total_latency_ms: 15, steps: [] });
      callbacks[1]?.onSettled?.();
    });
    expect(result.current.addProbe?.total_latency_ms).toBe(15);
    expect(result.current.isTestingAdd).toBe(false);

    // 2. Secret change mid-probe invalidates stale error callback.
    act(() => {
      result.current.handleTestAdd();
    });
    act(() => {
      result.current.setAddSecretId('sec-2');
    });
    act(() => {
      callbacks[2]?.onError?.(new Error('stale failure'));
      callbacks[2]?.onSettled?.();
    });
    expect(result.current.addError).toBeNull();
    expect(result.current.addProbe).toBeNull();

    // 3. SSH tunnel secret change mid-probe invalidates stale success callback.
    act(() => {
      result.current.handleTestAdd();
    });
    act(() => {
      result.current.setAddSshTunnelSecretId('ssh-2');
    });
    act(() => {
      callbacks[3]?.onSuccess?.({ ok: true, status: 'pass', total_latency_ms: 20, steps: [] });
      callbacks[3]?.onSettled?.();
    });
    expect(result.current.addProbe).toBeNull();

    // 4. Discarding the add form mid-probe invalidates stale success callback.
    act(() => {
      result.current.handleTestAdd();
    });
    act(() => {
      result.current.discardAdd();
    });
    act(() => {
      callbacks[4]?.onSuccess?.({ ok: true, status: 'pass', total_latency_ms: 25, steps: [] });
      callbacks[4]?.onSettled?.();
    });
    expect(result.current.addProbe).toBeNull();
    expect(result.current.isTestingAdd).toBe(false);
  });

  it('discards stale edit probe responses on edits, secret changes, row switches, or deletion and isolates add/edit pending flags', () => {
    const callbacks: Array<MutationCallbacks<ConnectionTestResponse>> = [];
    const mutations = makeDummyMutations();
    mutations.testMutation.mutate = vi.fn(
      (_vars: DummyForm, opts?: MutationCallbacks<ConnectionTestResponse>) => {
        callbacks.push(opts ?? {});
      },
    );

    const rowA: DummyItem = { id: 'row-a', name: 'Row A', secretId: 'sec-a' };
    const rowB: DummyItem = { id: 'row-b', name: 'Row B', secretId: 'sec-b' };

    const { result } = renderHook(() =>
      useConnectorResourceCrud<DummyItem, DummyForm, DummyForm, DummyForm>({
        idPrefix: 'conn',
        emptyForm: () => ({ name: 'new-conn', secretId: 'sec-new', sshTunnelSecretId: '' }),
        itemToForm: (item) => ({
          name: item.name,
          secretId: item.secretId,
          sshTunnelSecretId: '',
        }),
        validatePayload: (form) => ({ create: form, test: form, update: form }),
        canReadKeys: true,
        ...mutations,
      }),
    );

    // Open both add and edit forms and verify independent pending flags.
    act(() => {
      result.current.handleAddDisclosureChange(true);
      result.current.handleOpenEdit(rowA);
    });
    act(() => {
      result.current.handleTestAdd();
    });
    expect(result.current.isTestingAdd).toBe(true);
    expect(result.current.isTestingEdit).toBe(false);

    act(() => {
      result.current.handleTestEdit();
    });
    expect(result.current.isTestingAdd).toBe(true);
    expect(result.current.isTestingEdit).toBe(true);

    // Settling add probe leaves edit probe pending.
    act(() => {
      callbacks[0]?.onSuccess?.({ ok: true, status: 'pass', total_latency_ms: 11, steps: [] });
      callbacks[0]?.onSettled?.();
    });
    expect(result.current.isTestingAdd).toBe(false);
    expect(result.current.isTestingEdit).toBe(true);

    // Switching editingId from rowA to rowB discards rowA's in-flight edit probe.
    act(() => {
      result.current.handleOpenEdit(rowB);
    });
    expect(result.current.editingId).toBe('row-b');
    expect(result.current.isTestingEdit).toBe(false);

    act(() => {
      callbacks[1]?.onSuccess?.({ ok: true, status: 'pass', total_latency_ms: 12, steps: [] });
      callbacks[1]?.onSettled?.();
    });
    expect(result.current.editProbe).toBeNull();

    // Editing a field mid-probe discards stale edit error.
    act(() => {
      result.current.handleTestEdit();
    });
    act(() => {
      result.current.handleEditFormChange({
        name: 'Row B Edited',
        secretId: 'sec-b',
        sshTunnelSecretId: '',
      });
    });
    act(() => {
      callbacks[2]?.onError?.(new Error('stale edit error'));
      callbacks[2]?.onSettled?.();
    });
    expect(result.current.editError).toBeNull();

    // Secret change mid-probe discards stale edit success.
    act(() => {
      result.current.handleTestEdit();
    });
    act(() => {
      result.current.setEditSecretId('sec-b-2');
    });
    act(() => {
      callbacks[3]?.onSuccess?.({ ok: true, status: 'pass', total_latency_ms: 13, steps: [] });
      callbacks[3]?.onSettled?.();
    });
    expect(result.current.editProbe).toBeNull();

    // Deleting the edited row mid-probe clears editingId and discards stale result.
    act(() => {
      result.current.handleTestEdit();
    });
    act(() => {
      result.current.clearEditingIfDeleted('row-b');
    });
    expect(result.current.editingId).toBeNull();
    expect(result.current.isTestingEdit).toBe(false);
    act(() => {
      callbacks[4]?.onSuccess?.({ ok: true, status: 'pass', total_latency_ms: 14, steps: [] });
      callbacks[4]?.onSettled?.();
    });
    expect(result.current.editProbe).toBeNull();
  });

  it('tracks concurrent per-row probes in probingIds, blocks duplicate clicks on a pending row, and invalidates stale row probes on save or delete', () => {
    const rowCallbacks = new Map<string, Array<MutationCallbacks<ConnectionTestResponse>>>();
    const mutations = makeDummyMutations();
    mutations.testByIdMutation.mutate = vi.fn(
      (id: string, opts?: MutationCallbacks<ConnectionTestResponse>) => {
        const list = rowCallbacks.get(id) ?? [];
        list.push(opts ?? {});
        rowCallbacks.set(id, list);
      },
    );
    mutations.updateMutation.mutate = vi.fn((_vars: unknown, opts?: MutationCallbacks) => {
      opts?.onSuccess?.({});
      opts?.onSettled?.();
    });

    const { result } = renderHook(() =>
      useConnectorResourceCrud<DummyItem, DummyForm, DummyForm, DummyForm>({
        idPrefix: 'conn',
        emptyForm: () => ({ name: 'new', secretId: 'sec-1', sshTunnelSecretId: '' }),
        itemToForm: (item) => ({
          name: item.name,
          secretId: item.secretId,
          sshTunnelSecretId: '',
        }),
        validatePayload: (form) => ({ create: form, test: form, update: form }),
        canReadKeys: true,
        ...mutations,
      }),
    );

    act(() => {
      result.current.handleTestRow('row-a');
      result.current.handleTestRow('row-b');
      // Duplicate click on row-a while pending is ignored.
      result.current.handleTestRow('row-a');
    });

    expect(mutations.testByIdMutation.mutate).toHaveBeenCalledTimes(2);
    expect(result.current.probingIds.has('row-a')).toBe(true);
    expect(result.current.probingIds.has('row-b')).toBe(true);

    // Finish row-b while row-a stays pending.
    act(() => {
      rowCallbacks
        .get('row-b')?.[0]
        ?.onSuccess?.({ ok: true, status: 'pass', total_latency_ms: 21, steps: [] });
      rowCallbacks.get('row-b')?.[0]?.onSettled?.();
    });
    expect(result.current.probingIds.has('row-b')).toBe(false);
    expect(result.current.probingIds.has('row-a')).toBe(true);
    expect(result.current.rowProbes['row-b']?.total_latency_ms).toBe(21);

    // Deleting row-a mid-probe clears its spinner and ignores its stale response.
    act(() => {
      result.current.clearEditingIfDeleted('row-a');
    });
    expect(result.current.probingIds.has('row-a')).toBe(false);
    act(() => {
      rowCallbacks
        .get('row-a')?.[0]
        ?.onSuccess?.({ ok: true, status: 'pass', total_latency_ms: 99, steps: [] });
      rowCallbacks.get('row-a')?.[0]?.onSettled?.();
    });
    expect(result.current.rowProbes['row-a']).toBeUndefined();

    // Saving edits to row-b mid-probe invalidates its in-flight row probe.
    act(() => {
      result.current.handleTestRow('row-b');
      result.current.handleOpenEdit({ id: 'row-b', name: 'Row B', secretId: 'sec-b' });
    });
    expect(result.current.probingIds.has('row-b')).toBe(true);
    act(() => {
      result.current.handleSaveEdit(fakeSubmitEvent(), 'row-b');
    });
    expect(result.current.probingIds.has('row-b')).toBe(false);
    act(() => {
      rowCallbacks
        .get('row-b')?.[1]
        ?.onSuccess?.({ ok: true, status: 'pass', total_latency_ms: 88, steps: [] });
      rowCallbacks.get('row-b')?.[1]?.onSettled?.();
    });
    expect(result.current.rowProbes['row-b']).toBeUndefined();
  });

  it('blocks duplicate create and update submissions while a mutation is already pending', async () => {
    let resolveCreateAsync: (() => void) | null = null;
    let resolveUpdateAsync: (() => void) | null = null;
    let createMutateOpts: MutationCallbacks | undefined;
    let updateMutateOpts: MutationCallbacks | undefined;

    const mutations = makeDummyMutations();
    mutations.createMutation.mutate = vi.fn((_vars: unknown, opts?: MutationCallbacks) => {
      createMutateOpts = opts;
    });
    mutations.createMutation.mutateAsync = vi.fn(
      () =>
        new Promise<unknown>((resolve) => {
          resolveCreateAsync = () => resolve({});
        }),
    );
    mutations.updateMutation.mutate = vi.fn((_vars: unknown, opts?: MutationCallbacks) => {
      updateMutateOpts = opts;
    });
    mutations.updateMutation.mutateAsync = vi.fn(
      () =>
        new Promise<unknown>((resolve) => {
          resolveUpdateAsync = () => resolve({});
        }),
    );

    const { result } = renderHook(() =>
      useConnectorResourceCrud<DummyItem, DummyForm, DummyForm, DummyForm>({
        idPrefix: 'conn',
        emptyForm: () => ({ name: 'pg-main', secretId: 'sec-1', sshTunnelSecretId: '' }),
        itemToForm: (item) => ({
          name: item.name,
          secretId: item.secretId,
          sshTunnelSecretId: '',
        }),
        validatePayload: (form) => ({ create: form, test: form, update: form }),
        canReadKeys: true,
        ...mutations,
      }),
    );

    // 1. Rapid double handleCreate before re-render invokes mutate once.
    act(() => {
      result.current.handleAddDisclosureChange(true);
    });
    act(() => {
      result.current.handleCreate(fakeSubmitEvent());
      result.current.handleCreate(fakeSubmitEvent());
    });
    expect(mutations.createMutation.mutate).toHaveBeenCalledTimes(1);
    act(() => {
      createMutateOpts?.onSuccess?.({});
      createMutateOpts?.onSettled?.();
    });

    // 2. Rapid double handleCreateWithoutLiveVerification invokes mutateAsync once.
    act(() => {
      result.current.handleAddDisclosureChange(true);
    });
    let firstCreatePromise: Promise<void> | undefined;
    act(() => {
      firstCreatePromise = result.current.handleCreateWithoutLiveVerification();
      void result.current.handleCreateWithoutLiveVerification();
    });
    expect(mutations.createMutation.mutateAsync).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveCreateAsync?.();
      await firstCreatePromise;
    });

    // 3. Rapid double saveAddAsync invokes mutateAsync once.
    act(() => {
      result.current.handleAddDisclosureChange(true);
    });
    let firstSaveAddPromise: Promise<void> | undefined;
    act(() => {
      firstSaveAddPromise = result.current.saveAddAsync();
      void result.current.saveAddAsync();
    });
    expect(mutations.createMutation.mutateAsync).toHaveBeenCalledTimes(2);
    await act(async () => {
      resolveCreateAsync?.();
      await firstSaveAddPromise;
    });

    // 4. Rapid double handleSaveEdit invokes updateMutation.mutate once.
    act(() => {
      result.current.handleOpenEdit({ id: 'row-1', name: 'Row 1', secretId: 'sec-1' });
    });
    act(() => {
      result.current.handleSaveEdit(fakeSubmitEvent(), 'row-1');
      result.current.handleSaveEdit(fakeSubmitEvent(), 'row-1');
    });
    expect(mutations.updateMutation.mutate).toHaveBeenCalledTimes(1);
    act(() => {
      updateMutateOpts?.onSuccess?.({});
      updateMutateOpts?.onSettled?.();
    });

    // 5. Rapid double handleSaveEditWithoutLiveVerification invokes updateMutation.mutateAsync once.
    act(() => {
      result.current.handleOpenEdit({ id: 'row-1', name: 'Row 1', secretId: 'sec-1' });
    });
    let firstEditPromise: Promise<void> | undefined;
    act(() => {
      firstEditPromise = result.current.handleSaveEditWithoutLiveVerification('row-1');
      void result.current.handleSaveEditWithoutLiveVerification('row-1');
    });
    expect(mutations.updateMutation.mutateAsync).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveUpdateAsync?.();
      await firstEditPromise;
    });

    // 6. Rapid double saveEditAsync invokes updateMutation.mutateAsync once.
    act(() => {
      result.current.handleOpenEdit({ id: 'row-1', name: 'Row 1', secretId: 'sec-1' });
    });
    let firstSaveEditPromise: Promise<void> | undefined;
    act(() => {
      firstSaveEditPromise = result.current.saveEditAsync();
      void result.current.saveEditAsync();
    });
    expect(mutations.updateMutation.mutateAsync).toHaveBeenCalledTimes(2);
    await act(async () => {
      resolveUpdateAsync?.();
      await firstSaveEditPromise;
    });
  });

  it('preserves validation-failure throws, open/editing guards, and distinct error handling across create and edit handlers', async () => {
    let createMutateOpts: MutationCallbacks | undefined;
    let updateMutateOpts: MutationCallbacks | undefined;

    const mutations = makeDummyMutations();
    mutations.createMutation.mutate = vi.fn((_vars: unknown, opts?: MutationCallbacks) => {
      createMutateOpts = opts;
    });
    mutations.createMutation.mutateAsync = vi.fn().mockRejectedValue(new Error('create boom'));
    mutations.updateMutation.mutate = vi.fn((_vars: unknown, opts?: MutationCallbacks) => {
      updateMutateOpts = opts;
    });
    mutations.updateMutation.mutateAsync = vi.fn().mockRejectedValue(new Error('update boom'));

    const { result } = renderHook(() =>
      useConnectorResourceCrud<DummyItem, DummyForm, DummyForm, DummyForm>({
        idPrefix: 'conn',
        emptyForm: () => ({ name: '', secretId: 'sec-1', sshTunnelSecretId: '' }),
        itemToForm: (item) => ({
          name: item.name,
          secretId: item.secretId,
          sshTunnelSecretId: '',
        }),
        validatePayload: (form) => {
          if (!form.name.trim()) {
            return {
              error: 'Name is required.',
              fieldErrors: { name: 'Name is required.' },
              firstInvalidFieldIdSuffix: 'name',
            };
          }
          return { create: form, test: form, update: form };
        },
        canReadKeys: true,
        ...mutations,
      }),
    );

    // Guards: saveAddAsync when !showForm and saveEditAsync when editingId === null are no-ops.
    await act(async () => {
      await result.current.saveAddAsync();
      await result.current.saveEditAsync();
    });
    expect(mutations.createMutation.mutateAsync).not.toHaveBeenCalled();
    expect(mutations.updateMutation.mutateAsync).not.toHaveBeenCalled();

    // Validation failure in saveAddAsync sets addFieldErrors and throws.
    act(() => {
      result.current.handleAddDisclosureChange(true);
    });
    await act(async () => {
      await expect(result.current.saveAddAsync()).rejects.toThrow('Name is required.');
    });
    expect(result.current.addFieldErrors).toEqual({ name: 'Name is required.' });
    expect(result.current.addError).toBeNull();

    // Make addForm valid; handleCreate and handleCreateWithoutLiveVerification store errorMessage(err).
    act(() => {
      result.current.handleAddFormChange({
        name: 'pg-main',
        secretId: 'sec-1',
        sshTunnelSecretId: '',
      });
    });
    act(() => {
      result.current.handleCreate(fakeSubmitEvent());
    });
    act(() => {
      createMutateOpts?.onError?.(new Error('create callback boom'));
      createMutateOpts?.onSettled?.();
    });
    expect(result.current.addError).toBe('create callback boom');

    await act(async () => {
      await result.current.handleCreateWithoutLiveVerification();
    });
    expect(result.current.addError).toBe('create boom');

    // saveAddAsync rethrows mutation errors without setting addError and releases concurrency guard.
    await act(async () => {
      await expect(result.current.saveAddAsync()).rejects.toThrow('create boom');
    });
    expect(result.current.addError).toBeNull();
    expect(mutations.createMutation.mutateAsync).toHaveBeenCalledTimes(2);

    // Open edit with invalid name; saveEditAsync sets editFieldErrors and throws.
    act(() => {
      result.current.handleOpenEdit({ id: 'row-1', name: '', secretId: 'sec-1' });
    });
    await act(async () => {
      await expect(result.current.saveEditAsync()).rejects.toThrow('Name is required.');
    });
    expect(result.current.editFieldErrors).toEqual({ name: 'Name is required.' });
    expect(result.current.editError).toBeNull();

    // Make editForm valid; handleSaveEdit and handleSaveEditWithoutLiveVerification store errorMessage(err).
    act(() => {
      result.current.handleEditFormChange({
        name: 'Row 1 Updated',
        secretId: 'sec-1',
        sshTunnelSecretId: '',
      });
    });
    act(() => {
      result.current.handleSaveEdit(fakeSubmitEvent(), 'row-1');
    });
    act(() => {
      updateMutateOpts?.onError?.(new Error('update callback boom'));
      updateMutateOpts?.onSettled?.();
    });
    expect(result.current.editError).toBe('update callback boom');

    await act(async () => {
      await result.current.handleSaveEditWithoutLiveVerification('row-1');
    });
    expect(result.current.editError).toBe('update boom');

    // saveEditAsync rethrows mutation errors without setting editError and releases concurrency guard.
    await act(async () => {
      await expect(result.current.saveEditAsync()).rejects.toThrow('update boom');
    });
    expect(result.current.editError).toBeNull();
    expect(mutations.updateMutation.mutateAsync).toHaveBeenCalledTimes(2);
  });
});
