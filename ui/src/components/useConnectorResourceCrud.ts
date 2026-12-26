import { useCallback, useMemo, useState, type SubmitEvent } from 'react';
import { errorMessage } from '../api/client';
import type { ConnectionTestResponse } from '../api/types';
import type { RequestNavigation } from '../lib/dirtyGuard';
import { focusFieldById } from './FormControls';

interface ConnectorMutationLike<TData, TVariables> {
  isPending: boolean;
  mutate: (
    variables: TVariables,
    options?: {
      onSuccess?: (data: TData) => void;
      onError?: (error: unknown) => void;
      onSettled?: () => void;
    },
  ) => void;
}

interface ConnectorAsyncMutationLike<TData, TVariables> extends ConnectorMutationLike<
  TData,
  TVariables
> {
  mutateAsync: (variables: TVariables) => Promise<TData>;
}

export type ConnectorFieldErrors = Partial<Record<string, string>>;

export interface ConnectorSecretBaseline {
  secretId: string;
  sshTunnelSecretId?: string;
  tlsClientSecretId?: string;
}

type ConnectorValidationResult<TCreate, TTest, TUpdate = TCreate> =
  | {
      error?: string;
      fieldErrors?: ConnectorFieldErrors;
      firstInvalidFieldIdSuffix?: string;
      create?: undefined;
    }
  | {
      error?: undefined;
      fieldErrors?: undefined;
      firstInvalidFieldIdSuffix?: undefined;
      create: TCreate;
      test: TTest;
      update: TUpdate;
    };

export interface UseConnectorResourceCrudOptions<
  TItem extends { id: string },
  TForm extends { secretId: string; sshTunnelSecretId?: string; tlsClientSecretId?: string },
  TCreate,
  TTest,
  TUpdate = TCreate,
> {
  idPrefix: string;
  emptyForm: () => TForm;
  itemToForm: (item: TItem) => TForm;
  validatePayload: (
    form: TForm,
    opts: { requireName: boolean; validateUuid: boolean },
  ) => ConnectorValidationResult<TCreate, TTest, TUpdate>;
  canReadKeys: boolean;
  createMutation: ConnectorAsyncMutationLike<unknown, TCreate>;
  updateMutation: ConnectorAsyncMutationLike<unknown, { id: string; body: TUpdate }>;
  testMutation: ConnectorMutationLike<ConnectionTestResponse, TTest>;
  testByIdMutation: ConnectorMutationLike<ConnectionTestResponse, string>;
  onRequestNavigation?: RequestNavigation;
}

export interface ConnectorResourceCrudState<
  TItem extends { id: string },
  TForm extends { secretId: string; sshTunnelSecretId?: string; tlsClientSecretId?: string },
> {
  showForm: boolean;
  setShowForm: (open: boolean) => void;
  addForm: TForm;
  isAddDirty: boolean;
  addValidationError: string | null;
  addError: string | null;
  addFieldErrors: ConnectorFieldErrors;
  addProbe: ConnectionTestResponse | null;
  editingId: string | null;
  editForm: TForm;
  editBaselineSecrets: ConnectorSecretBaseline | null;
  isEditDirty: boolean;
  editValidationError: string | null;
  editError: string | null;
  editFieldErrors: ConnectorFieldErrors;
  editProbe: ConnectionTestResponse | null;
  rowProbes: Record<string, ConnectionTestResponse>;
  rowProbeErrors: Record<string, string>;
  probingId: string | null;
  isCreating: boolean;
  isUpdating: boolean;
  isTesting: boolean;
  handleAddDisclosureChange: (next: boolean) => void;
  handleAddFormChange: (next: TForm) => void;
  handleEditFormChange: (next: TForm) => void;
  handleCreate: (event: SubmitEvent<HTMLFormElement>) => void;
  handleCreateWithoutLiveVerification: () => Promise<void>;
  discardAdd: () => void;
  saveAddAsync: () => Promise<void>;
  handleTestAdd: () => void;
  handleOpenEdit: (item: TItem) => void;
  handleCancelEdit: () => void;
  discardEdit: () => void;
  saveEditAsync: () => Promise<void>;
  handleTestEdit: () => void;
  handleSaveEdit: (event: SubmitEvent<HTMLFormElement>, itemId: string) => void;
  handleSaveEditWithoutLiveVerification: (itemId: string) => Promise<void>;
  handleTestRow: (itemId: string) => void;
  dismissAddProbe: () => void;
  dismissEditProbe: () => void;
  dismissRowProbe: (itemId: string) => void;
  setAddSecretId: (secretId: string) => void;
  setEditSecretId: (secretId: string) => void;
  setAddSshTunnelSecretId: (sshTunnelSecretId: string) => void;
  setEditSshTunnelSecretId: (sshTunnelSecretId: string) => void;
  clearEditingIfDeleted: (deletedId: string) => void;
}

function focusInvalidControl(fullId: string) {
  if (!focusFieldById(fullId) && typeof window !== 'undefined') {
    window.requestAnimationFrame(() => {
      focusFieldById(fullId);
    });
  }
}

export function useConnectorResourceCrud<
  TItem extends { id: string },
  TForm extends { secretId: string; sshTunnelSecretId?: string; tlsClientSecretId?: string },
  TCreate,
  TTest,
  TUpdate = TCreate,
>({
  idPrefix,
  emptyForm,
  itemToForm,
  validatePayload,
  canReadKeys,
  createMutation,
  updateMutation,
  testMutation,
  testByIdMutation,
  onRequestNavigation,
}: UseConnectorResourceCrudOptions<
  TItem,
  TForm,
  TCreate,
  TTest,
  TUpdate
>): ConnectorResourceCrudState<TItem, TForm> {
  // Add form state
  const [showForm, setShowForm] = useState(false);
  const [addInitialForm, setAddInitialForm] = useState<TForm>(() => emptyForm());
  const [addForm, setAddForm] = useState<TForm>(() => emptyForm());
  const [addError, setAddError] = useState<string | null>(null);
  const [addFieldErrors, setAddFieldErrors] = useState<ConnectorFieldErrors>({});
  const [addProbe, setAddProbe] = useState<ConnectionTestResponse | null>(null);

  const isAddDirty = useMemo(() => {
    if (!showForm) return false;
    return JSON.stringify(addForm) !== JSON.stringify(addInitialForm);
  }, [showForm, addForm, addInitialForm]);

  const addValidationError = useMemo(() => {
    if (!showForm) return null;
    const built = validatePayload(addForm, {
      requireName: true,
      validateUuid: !canReadKeys,
    });
    return built.error ?? null;
  }, [showForm, addForm, validatePayload, canReadKeys]);

  // Inline edit state
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editInitialForm, setEditInitialForm] = useState<TForm | null>(null);
  const [editForm, setEditForm] = useState<TForm>(() => emptyForm());
  const [editError, setEditError] = useState<string | null>(null);
  const [editFieldErrors, setEditFieldErrors] = useState<ConnectorFieldErrors>({});
  const [editProbe, setEditProbe] = useState<ConnectionTestResponse | null>(null);

  const editBaselineSecrets = useMemo<ConnectorSecretBaseline | null>(() => {
    if (editingId === null || editInitialForm === null) return null;
    return {
      secretId: editInitialForm.secretId,
      sshTunnelSecretId: editInitialForm.sshTunnelSecretId,
      tlsClientSecretId: editInitialForm.tlsClientSecretId,
    };
  }, [editingId, editInitialForm]);

  const isEditDirty = useMemo(() => {
    if (editingId === null || editInitialForm === null) return false;
    return JSON.stringify(editForm) !== JSON.stringify(editInitialForm);
  }, [editingId, editForm, editInitialForm]);

  const editValidationError = useMemo(() => {
    if (editingId === null) return null;
    const built = validatePayload(editForm, {
      requireName: true,
      validateUuid: !canReadKeys,
    });
    return built.error ?? null;
  }, [editingId, editForm, validatePayload, canReadKeys]);

  // Row-level probe results
  const [rowProbes, setRowProbes] = useState<Record<string, ConnectionTestResponse>>({});
  const [rowProbeErrors, setRowProbeErrors] = useState<Record<string, string>>({});
  const [probingId, setProbingId] = useState<string | null>(null);

  const clearRowProbeState = (itemId: string) => {
    setRowProbes((prev) => {
      if (!(itemId in prev)) return prev;
      const next = { ...prev };
      delete next[itemId];
      return next;
    });
    setRowProbeErrors((prev) => {
      if (!(itemId in prev)) return prev;
      const next = { ...prev };
      delete next[itemId];
      return next;
    });
  };

  const discardAdd = useCallback(() => {
    const fresh = emptyForm();
    setShowForm(false);
    setAddInitialForm(fresh);
    setAddForm(fresh);
    setAddError(null);
    setAddFieldErrors({});
    setAddProbe(null);
  }, [emptyForm]);

  const guardAction = (action: () => void) => {
    if (onRequestNavigation) {
      onRequestNavigation(action);
    } else {
      action();
    }
  };

  const handleAddDisclosureChange = (next: boolean) => {
    if (next) {
      if (!showForm) {
        const fresh = emptyForm();
        setAddInitialForm(fresh);
        setAddForm(fresh);
        setAddError(null);
        setAddFieldErrors({});
        setAddProbe(null);
      }
      setShowForm(true);
      return;
    }
    if (isAddDirty) {
      guardAction(discardAdd);
    } else {
      discardAdd();
    }
  };

  const handleAddFormChange = (next: TForm) => {
    setAddForm(next);
    setAddError(null);
    setAddFieldErrors({});
    setAddProbe(null);
  };

  const handleEditFormChange = (next: TForm) => {
    setEditForm(next);
    setEditError(null);
    setEditFieldErrors({});
    setEditProbe(null);
  };

  const applyAddValidationFailure = (result: {
    error?: string;
    fieldErrors?: ConnectorFieldErrors;
    firstInvalidFieldIdSuffix?: string;
  }) => {
    const fieldErrors = result.fieldErrors ?? {};
    const hasFieldErrors = Object.keys(fieldErrors).length > 0;
    setAddFieldErrors(fieldErrors);
    setAddError(hasFieldErrors ? null : (result.error ?? null));
    setAddProbe(null);
    if (result.firstInvalidFieldIdSuffix) {
      focusInvalidControl(`add-${idPrefix}-${result.firstInvalidFieldIdSuffix}`);
    }
  };

  const applyEditValidationFailure = (
    itemId: string | null,
    result: {
      error?: string;
      fieldErrors?: ConnectorFieldErrors;
      firstInvalidFieldIdSuffix?: string;
    },
  ) => {
    const fieldErrors = result.fieldErrors ?? {};
    const hasFieldErrors = Object.keys(fieldErrors).length > 0;
    setEditFieldErrors(fieldErrors);
    setEditError(hasFieldErrors ? null : (result.error ?? null));
    setEditProbe(null);
    if (itemId && result.firstInvalidFieldIdSuffix) {
      focusInvalidControl(`edit-${idPrefix}-${itemId}-${result.firstInvalidFieldIdSuffix}`);
    }
  };

  const handleCreate = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const built = validatePayload(addForm, {
      requireName: true,
      validateUuid: !canReadKeys,
    });
    if (built.create === undefined) {
      applyAddValidationFailure(built);
      return;
    }
    setAddError(null);
    setAddFieldErrors({});
    createMutation.mutate(built.create, {
      onSuccess: () => {
        const fresh = emptyForm();
        setAddInitialForm(fresh);
        setAddForm(fresh);
        setAddProbe(null);
        setAddFieldErrors({});
        setShowForm(false);
      },
      onError: (err) => setAddError(errorMessage(err)),
    });
  };

  const handleCreateWithoutLiveVerification = async () => {
    const built = validatePayload(addForm, {
      requireName: true,
      validateUuid: !canReadKeys,
    });
    if (built.create === undefined) {
      applyAddValidationFailure(built);
      return;
    }
    setAddError(null);
    setAddFieldErrors({});
    try {
      await createMutation.mutateAsync(built.create);
      const fresh = emptyForm();
      setAddInitialForm(fresh);
      setAddForm(fresh);
      setAddProbe(null);
      setAddFieldErrors({});
      setShowForm(false);
    } catch (err) {
      setAddError(errorMessage(err));
    }
  };

  const saveAddAsync = useCallback(async () => {
    if (!showForm) return;
    const built = validatePayload(addForm, {
      requireName: true,
      validateUuid: !canReadKeys,
    });
    if (built.create === undefined) {
      const fieldErrors = built.fieldErrors ?? {};
      const hasFieldErrors = Object.keys(fieldErrors).length > 0;
      setAddFieldErrors(fieldErrors);
      setAddError(hasFieldErrors ? null : (built.error ?? null));
      setAddProbe(null);
      if (built.firstInvalidFieldIdSuffix) {
        focusInvalidControl(`add-${idPrefix}-${built.firstInvalidFieldIdSuffix}`);
      }
      throw new Error(built.error ?? 'Invalid configuration.');
    }
    setAddError(null);
    setAddFieldErrors({});
    await createMutation.mutateAsync(built.create);
    const fresh = emptyForm();
    setAddInitialForm(fresh);
    setAddForm(fresh);
    setAddProbe(null);
    setAddFieldErrors({});
    setShowForm(false);
  }, [showForm, addForm, validatePayload, canReadKeys, idPrefix, createMutation, emptyForm]);

  const handleTestAdd = () => {
    const built = validatePayload(addForm, {
      requireName: false,
      validateUuid: !canReadKeys,
    });
    if (!('test' in built)) {
      applyAddValidationFailure(built);
      return;
    }
    setAddError(null);
    setAddFieldErrors({});
    testMutation.mutate(built.test, {
      onSuccess: (res) => setAddProbe(res),
      onError: (err) => {
        setAddProbe(null);
        setAddError(errorMessage(err));
      },
    });
  };

  const discardEdit = useCallback(() => {
    setEditingId(null);
    setEditInitialForm(null);
    setEditError(null);
    setEditFieldErrors({});
    setEditProbe(null);
  }, []);

  const handleOpenEdit = (item: TItem) => {
    if (editingId === item.id) {
      guardAction(discardEdit);
      return;
    }
    guardAction(() => {
      const initial = itemToForm(item);
      setEditingId(item.id);
      setEditInitialForm(initial);
      setEditForm(initial);
      setEditError(null);
      setEditFieldErrors({});
      setEditProbe(null);
    });
  };

  const handleCancelEdit = () => {
    guardAction(discardEdit);
  };

  const saveEditAsync = useCallback(async () => {
    if (editingId === null) return;
    const built = validatePayload(editForm, {
      requireName: true,
      validateUuid: !canReadKeys,
    });
    if (!('update' in built)) {
      const fieldErrors = built.fieldErrors ?? {};
      const hasFieldErrors = Object.keys(fieldErrors).length > 0;
      setEditFieldErrors(fieldErrors);
      setEditError(hasFieldErrors ? null : (built.error ?? null));
      setEditProbe(null);
      if (built.firstInvalidFieldIdSuffix) {
        focusInvalidControl(`edit-${idPrefix}-${editingId}-${built.firstInvalidFieldIdSuffix}`);
      }
      throw new Error(built.error ?? 'Invalid configuration.');
    }
    setEditError(null);
    setEditFieldErrors({});
    await updateMutation.mutateAsync({ id: editingId, body: built.update });
    setEditingId(null);
    setEditInitialForm(null);
    setEditFieldErrors({});
    setEditProbe(null);
    setRowProbes((prev) => {
      if (!(editingId in prev)) return prev;
      const next = { ...prev };
      delete next[editingId];
      return next;
    });
    setRowProbeErrors((prev) => {
      if (!(editingId in prev)) return prev;
      const next = { ...prev };
      delete next[editingId];
      return next;
    });
  }, [editingId, editForm, validatePayload, canReadKeys, idPrefix, updateMutation]);

  const handleTestEdit = () => {
    const built = validatePayload(editForm, {
      requireName: false,
      validateUuid: !canReadKeys,
    });
    if (!('test' in built)) {
      applyEditValidationFailure(editingId, built);
      return;
    }
    setEditError(null);
    setEditFieldErrors({});
    testMutation.mutate(built.test, {
      onSuccess: (res) => setEditProbe(res),
      onError: (err) => {
        setEditProbe(null);
        setEditError(errorMessage(err));
      },
    });
  };

  const handleSaveEdit = (event: SubmitEvent<HTMLFormElement>, itemId: string) => {
    event.preventDefault();
    const built = validatePayload(editForm, {
      requireName: true,
      validateUuid: !canReadKeys,
    });
    if (!('update' in built)) {
      applyEditValidationFailure(itemId, built);
      return;
    }
    setEditError(null);
    setEditFieldErrors({});
    updateMutation.mutate(
      { id: itemId, body: built.update },
      {
        onSuccess: () => {
          setEditingId(null);
          setEditInitialForm(null);
          setEditFieldErrors({});
          setEditProbe(null);
          clearRowProbeState(itemId);
        },
        onError: (err) => setEditError(errorMessage(err)),
      },
    );
  };

  const handleSaveEditWithoutLiveVerification = async (itemId: string) => {
    const built = validatePayload(editForm, {
      requireName: true,
      validateUuid: !canReadKeys,
    });
    if (!('update' in built)) {
      applyEditValidationFailure(itemId, built);
      return;
    }
    setEditError(null);
    setEditFieldErrors({});
    try {
      await updateMutation.mutateAsync({ id: itemId, body: built.update });
      setEditingId(null);
      setEditInitialForm(null);
      setEditFieldErrors({});
      setEditProbe(null);
      clearRowProbeState(itemId);
    } catch (err) {
      setEditError(errorMessage(err));
    }
  };

  const handleTestRow = (itemId: string) => {
    setProbingId(itemId);
    setRowProbeErrors((prev) => {
      const next = { ...prev };
      delete next[itemId];
      return next;
    });
    testByIdMutation.mutate(itemId, {
      onSuccess: (res) => {
        setRowProbes((prev) => ({ ...prev, [itemId]: res }));
      },
      onError: (err) => {
        setRowProbes((prev) => {
          if (!(itemId in prev)) return prev;
          const next = { ...prev };
          delete next[itemId];
          return next;
        });
        setRowProbeErrors((prev) => ({ ...prev, [itemId]: errorMessage(err) }));
      },
      onSettled: () => {
        setProbingId((cur) => (cur === itemId ? null : cur));
      },
    });
  };

  const dismissAddProbe = () => setAddProbe(null);
  const dismissEditProbe = () => setEditProbe(null);
  const dismissRowProbe = (itemId: string) => {
    setRowProbes((prev) => {
      const next = { ...prev };
      delete next[itemId];
      return next;
    });
  };

  const setAddSecretId = (secretId: string) => {
    setAddForm((prev) => ({ ...prev, secretId }));
    setAddError(null);
    setAddFieldErrors({});
    setAddProbe(null);
  };

  const setEditSecretId = (secretId: string) => {
    setEditForm((prev) => ({ ...prev, secretId }));
    setEditError(null);
    setEditFieldErrors({});
    setEditProbe(null);
  };

  const setAddSshTunnelSecretId = (sshTunnelSecretId: string) => {
    setAddForm((prev) => ({ ...prev, sshTunnelSecretId }));
    setAddError(null);
    setAddFieldErrors({});
    setAddProbe(null);
  };

  const setEditSshTunnelSecretId = (sshTunnelSecretId: string) => {
    setEditForm((prev) => ({ ...prev, sshTunnelSecretId }));
    setEditError(null);
    setEditFieldErrors({});
    setEditProbe(null);
  };

  const clearEditingIfDeleted = (deletedId: string) => {
    setEditingId((cur) => {
      if (cur === deletedId) {
        setEditInitialForm(null);
        return null;
      }
      return cur;
    });
    clearRowProbeState(deletedId);
  };

  return {
    showForm,
    setShowForm,
    addForm,
    isAddDirty,
    addValidationError,
    addError,
    addFieldErrors,
    addProbe,
    editingId,
    editForm,
    editBaselineSecrets,
    isEditDirty,
    editValidationError,
    editError,
    editFieldErrors,
    editProbe,
    rowProbes,
    rowProbeErrors,
    probingId,
    isCreating: createMutation.isPending,
    isUpdating: updateMutation.isPending,
    isTesting: testMutation.isPending,
    handleAddDisclosureChange,
    handleAddFormChange,
    handleEditFormChange,
    handleCreate,
    handleCreateWithoutLiveVerification,
    discardAdd,
    saveAddAsync,
    handleTestAdd,
    handleOpenEdit,
    handleCancelEdit,
    discardEdit,
    saveEditAsync,
    handleTestEdit,
    handleSaveEdit,
    handleSaveEditWithoutLiveVerification,
    handleTestRow,
    dismissAddProbe,
    dismissEditProbe,
    dismissRowProbe,
    setAddSecretId,
    setEditSecretId,
    setAddSshTunnelSecretId,
    setEditSshTunnelSecretId,
    clearEditingIfDeleted,
  };
}
