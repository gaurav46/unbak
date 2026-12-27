import { useCallback, useMemo, useRef, useState, type SubmitEvent } from 'react';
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
  probingIds: ReadonlySet<string>;
  isCreating: boolean;
  isUpdating: boolean;
  isTestingAdd: boolean;
  isTestingEdit: boolean;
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
  const [showForm, setShowFormState] = useState(false);
  const [addInitialForm, setAddInitialForm] = useState<TForm>(() => emptyForm());
  const [addForm, setAddForm] = useState<TForm>(() => emptyForm());
  const [addError, setAddError] = useState<string | null>(null);
  const [addFieldErrors, setAddFieldErrors] = useState<ConnectorFieldErrors>({});
  const [addProbe, setAddProbe] = useState<ConnectionTestResponse | null>(null);
  const [isTestingAdd, setIsTestingAdd] = useState(false);
  const addProbeGenRef = useRef(0);
  const isTestingAddRef = useRef(false);
  const isCreatingRef = useRef(false);

  const invalidateAddProbe = useCallback(() => {
    addProbeGenRef.current += 1;
    isTestingAddRef.current = false;
    setIsTestingAdd(false);
  }, []);

  const setShowForm = useCallback(
    (open: boolean) => {
      invalidateAddProbe();
      setShowFormState(open);
    },
    [invalidateAddProbe],
  );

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
  const editingIdRef = useRef<string | null>(null);
  const [editInitialForm, setEditInitialForm] = useState<TForm | null>(null);
  const [editForm, setEditForm] = useState<TForm>(() => emptyForm());
  const [editError, setEditError] = useState<string | null>(null);
  const [editFieldErrors, setEditFieldErrors] = useState<ConnectorFieldErrors>({});
  const [editProbe, setEditProbe] = useState<ConnectionTestResponse | null>(null);
  const [isTestingEdit, setIsTestingEdit] = useState(false);
  const editProbeGenRef = useRef(0);
  const isTestingEditRef = useRef(false);
  const isUpdatingRef = useRef(false);

  const invalidateEditProbe = useCallback(() => {
    editProbeGenRef.current += 1;
    isTestingEditRef.current = false;
    setIsTestingEdit(false);
  }, []);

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
  const [probingIds, setProbingIds] = useState<ReadonlySet<string>>(() => new Set());
  const probingIdsRef = useRef<Set<string>>(new Set());
  const nextRowProbeGenRef = useRef(0);
  const rowProbeGenRef = useRef<Map<string, number>>(new Map());

  const invalidateRowProbe = useCallback((itemId: string) => {
    const nextToken = ++nextRowProbeGenRef.current;
    rowProbeGenRef.current.set(itemId, nextToken);
    if (probingIdsRef.current.delete(itemId)) {
      setProbingIds(new Set(probingIdsRef.current));
    }
  }, []);

  const clearRowProbeState = useCallback(
    (itemId: string) => {
      invalidateRowProbe(itemId);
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
    },
    [invalidateRowProbe],
  );

  const discardAdd = useCallback(() => {
    const fresh = emptyForm();
    invalidateAddProbe();
    setShowFormState(false);
    setAddInitialForm(fresh);
    setAddForm(fresh);
    setAddError(null);
    setAddFieldErrors({});
    setAddProbe(null);
  }, [emptyForm, invalidateAddProbe]);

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
        invalidateAddProbe();
        setAddInitialForm(fresh);
        setAddForm(fresh);
        setAddError(null);
        setAddFieldErrors({});
        setAddProbe(null);
      }
      setShowFormState(true);
      return;
    }
    if (isAddDirty) {
      guardAction(discardAdd);
    } else {
      discardAdd();
    }
  };

  const handleAddFormChange = (next: TForm) => {
    invalidateAddProbe();
    setAddForm(next);
    setAddError(null);
    setAddFieldErrors({});
    setAddProbe(null);
  };

  const handleEditFormChange = (next: TForm) => {
    invalidateEditProbe();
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
    invalidateAddProbe();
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
    invalidateEditProbe();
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
    if (isCreatingRef.current || createMutation.isPending) return;
    const built = validatePayload(addForm, {
      requireName: true,
      validateUuid: !canReadKeys,
    });
    if (built.create === undefined) {
      applyAddValidationFailure(built);
      return;
    }
    isCreatingRef.current = true;
    invalidateAddProbe();
    setAddError(null);
    setAddFieldErrors({});
    createMutation.mutate(built.create, {
      onSuccess: () => {
        isCreatingRef.current = false;
        invalidateAddProbe();
        const fresh = emptyForm();
        setAddInitialForm(fresh);
        setAddForm(fresh);
        setAddProbe(null);
        setAddFieldErrors({});
        setShowFormState(false);
      },
      onError: (err) => {
        isCreatingRef.current = false;
        setAddError(errorMessage(err));
      },
      onSettled: () => {
        isCreatingRef.current = false;
      },
    });
  };

  const handleCreateWithoutLiveVerification = async () => {
    if (isCreatingRef.current || createMutation.isPending) return;
    const built = validatePayload(addForm, {
      requireName: true,
      validateUuid: !canReadKeys,
    });
    if (built.create === undefined) {
      applyAddValidationFailure(built);
      return;
    }
    isCreatingRef.current = true;
    invalidateAddProbe();
    setAddError(null);
    setAddFieldErrors({});
    try {
      await createMutation.mutateAsync(built.create);
      invalidateAddProbe();
      const fresh = emptyForm();
      setAddInitialForm(fresh);
      setAddForm(fresh);
      setAddProbe(null);
      setAddFieldErrors({});
      setShowFormState(false);
    } catch (err) {
      setAddError(errorMessage(err));
    } finally {
      isCreatingRef.current = false;
    }
  };

  const saveAddAsync = useCallback(async () => {
    if (!showForm || isCreatingRef.current || createMutation.isPending) return;
    const built = validatePayload(addForm, {
      requireName: true,
      validateUuid: !canReadKeys,
    });
    if (built.create === undefined) {
      invalidateAddProbe();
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
    isCreatingRef.current = true;
    invalidateAddProbe();
    setAddError(null);
    setAddFieldErrors({});
    try {
      await createMutation.mutateAsync(built.create);
      invalidateAddProbe();
      const fresh = emptyForm();
      setAddInitialForm(fresh);
      setAddForm(fresh);
      setAddProbe(null);
      setAddFieldErrors({});
      setShowFormState(false);
    } finally {
      isCreatingRef.current = false;
    }
  }, [
    showForm,
    addForm,
    validatePayload,
    canReadKeys,
    idPrefix,
    createMutation,
    emptyForm,
    invalidateAddProbe,
  ]);

  const handleTestAdd = () => {
    if (isTestingAddRef.current) return;
    const built = validatePayload(addForm, {
      requireName: false,
      validateUuid: !canReadKeys,
    });
    if (!('test' in built)) {
      applyAddValidationFailure(built);
      return;
    }
    const token = ++addProbeGenRef.current;
    isTestingAddRef.current = true;
    setIsTestingAdd(true);
    setAddError(null);
    setAddFieldErrors({});
    testMutation.mutate(built.test, {
      onSuccess: (res) => {
        if (addProbeGenRef.current !== token) return;
        isTestingAddRef.current = false;
        setIsTestingAdd(false);
        setAddProbe(res);
      },
      onError: (err) => {
        if (addProbeGenRef.current !== token) return;
        isTestingAddRef.current = false;
        setIsTestingAdd(false);
        setAddProbe(null);
        setAddError(errorMessage(err));
      },
      onSettled: () => {
        if (addProbeGenRef.current !== token) return;
        isTestingAddRef.current = false;
        setIsTestingAdd(false);
      },
    });
  };

  const discardEdit = useCallback(() => {
    editingIdRef.current = null;
    invalidateEditProbe();
    setEditingId(null);
    setEditInitialForm(null);
    setEditError(null);
    setEditFieldErrors({});
    setEditProbe(null);
  }, [invalidateEditProbe]);

  const handleOpenEdit = (item: TItem) => {
    if (editingId === item.id) {
      guardAction(discardEdit);
      return;
    }
    guardAction(() => {
      const initial = itemToForm(item);
      editingIdRef.current = item.id;
      invalidateEditProbe();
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
    if (editingId === null || isUpdatingRef.current || updateMutation.isPending) return;
    const targetId = editingId;
    const built = validatePayload(editForm, {
      requireName: true,
      validateUuid: !canReadKeys,
    });
    if (!('update' in built)) {
      invalidateEditProbe();
      const fieldErrors = built.fieldErrors ?? {};
      const hasFieldErrors = Object.keys(fieldErrors).length > 0;
      setEditFieldErrors(fieldErrors);
      setEditError(hasFieldErrors ? null : (built.error ?? null));
      setEditProbe(null);
      if (built.firstInvalidFieldIdSuffix) {
        focusInvalidControl(`edit-${idPrefix}-${targetId}-${built.firstInvalidFieldIdSuffix}`);
      }
      throw new Error(built.error ?? 'Invalid configuration.');
    }
    isUpdatingRef.current = true;
    invalidateEditProbe();
    setEditError(null);
    setEditFieldErrors({});
    try {
      await updateMutation.mutateAsync({ id: targetId, body: built.update });
      editingIdRef.current = null;
      invalidateEditProbe();
      setEditingId(null);
      setEditInitialForm(null);
      setEditFieldErrors({});
      setEditProbe(null);
      clearRowProbeState(targetId);
    } finally {
      isUpdatingRef.current = false;
    }
  }, [
    editingId,
    editForm,
    validatePayload,
    canReadKeys,
    idPrefix,
    updateMutation,
    invalidateEditProbe,
    clearRowProbeState,
  ]);

  const handleTestEdit = () => {
    if (isTestingEditRef.current) return;
    const built = validatePayload(editForm, {
      requireName: false,
      validateUuid: !canReadKeys,
    });
    if (!('test' in built)) {
      applyEditValidationFailure(editingId, built);
      return;
    }
    const token = ++editProbeGenRef.current;
    const targetEditingId = editingIdRef.current;
    isTestingEditRef.current = true;
    setIsTestingEdit(true);
    setEditError(null);
    setEditFieldErrors({});
    testMutation.mutate(built.test, {
      onSuccess: (res) => {
        if (editProbeGenRef.current !== token || editingIdRef.current !== targetEditingId) return;
        isTestingEditRef.current = false;
        setIsTestingEdit(false);
        setEditProbe(res);
      },
      onError: (err) => {
        if (editProbeGenRef.current !== token || editingIdRef.current !== targetEditingId) return;
        isTestingEditRef.current = false;
        setIsTestingEdit(false);
        setEditProbe(null);
        setEditError(errorMessage(err));
      },
      onSettled: () => {
        if (editProbeGenRef.current !== token || editingIdRef.current !== targetEditingId) return;
        isTestingEditRef.current = false;
        setIsTestingEdit(false);
      },
    });
  };

  const handleSaveEdit = (event: SubmitEvent<HTMLFormElement>, itemId: string) => {
    event.preventDefault();
    if (isUpdatingRef.current || updateMutation.isPending) return;
    const built = validatePayload(editForm, {
      requireName: true,
      validateUuid: !canReadKeys,
    });
    if (!('update' in built)) {
      applyEditValidationFailure(itemId, built);
      return;
    }
    isUpdatingRef.current = true;
    invalidateEditProbe();
    setEditError(null);
    setEditFieldErrors({});
    updateMutation.mutate(
      { id: itemId, body: built.update },
      {
        onSuccess: () => {
          isUpdatingRef.current = false;
          editingIdRef.current = null;
          invalidateEditProbe();
          setEditingId(null);
          setEditInitialForm(null);
          setEditFieldErrors({});
          setEditProbe(null);
          clearRowProbeState(itemId);
        },
        onError: (err) => {
          isUpdatingRef.current = false;
          setEditError(errorMessage(err));
        },
        onSettled: () => {
          isUpdatingRef.current = false;
        },
      },
    );
  };

  const handleSaveEditWithoutLiveVerification = async (itemId: string) => {
    if (isUpdatingRef.current || updateMutation.isPending) return;
    const built = validatePayload(editForm, {
      requireName: true,
      validateUuid: !canReadKeys,
    });
    if (!('update' in built)) {
      applyEditValidationFailure(itemId, built);
      return;
    }
    isUpdatingRef.current = true;
    invalidateEditProbe();
    setEditError(null);
    setEditFieldErrors({});
    try {
      await updateMutation.mutateAsync({ id: itemId, body: built.update });
      editingIdRef.current = null;
      invalidateEditProbe();
      setEditingId(null);
      setEditInitialForm(null);
      setEditFieldErrors({});
      setEditProbe(null);
      clearRowProbeState(itemId);
    } catch (err) {
      setEditError(errorMessage(err));
    } finally {
      isUpdatingRef.current = false;
    }
  };

  const handleTestRow = (itemId: string) => {
    if (probingIdsRef.current.has(itemId)) return;
    const token = ++nextRowProbeGenRef.current;
    rowProbeGenRef.current.set(itemId, token);
    probingIdsRef.current.add(itemId);
    setProbingIds(new Set(probingIdsRef.current));
    setRowProbeErrors((prev) => {
      if (!(itemId in prev)) return prev;
      const next = { ...prev };
      delete next[itemId];
      return next;
    });
    testByIdMutation.mutate(itemId, {
      onSuccess: (res) => {
        if (rowProbeGenRef.current.get(itemId) !== token) return;
        if (probingIdsRef.current.delete(itemId)) {
          setProbingIds(new Set(probingIdsRef.current));
        }
        setRowProbes((prev) => ({ ...prev, [itemId]: res }));
      },
      onError: (err) => {
        if (rowProbeGenRef.current.get(itemId) !== token) return;
        if (probingIdsRef.current.delete(itemId)) {
          setProbingIds(new Set(probingIdsRef.current));
        }
        setRowProbes((prev) => {
          if (!(itemId in prev)) return prev;
          const next = { ...prev };
          delete next[itemId];
          return next;
        });
        setRowProbeErrors((prev) => ({ ...prev, [itemId]: errorMessage(err) }));
      },
      onSettled: () => {
        if (rowProbeGenRef.current.get(itemId) !== token) return;
        if (probingIdsRef.current.delete(itemId)) {
          setProbingIds(new Set(probingIdsRef.current));
        }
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
    invalidateAddProbe();
    setAddForm((prev) => ({ ...prev, secretId }));
    setAddError(null);
    setAddFieldErrors({});
    setAddProbe(null);
  };

  const setEditSecretId = (secretId: string) => {
    invalidateEditProbe();
    setEditForm((prev) => ({ ...prev, secretId }));
    setEditError(null);
    setEditFieldErrors({});
    setEditProbe(null);
  };

  const setAddSshTunnelSecretId = (sshTunnelSecretId: string) => {
    invalidateAddProbe();
    setAddForm((prev) => ({ ...prev, sshTunnelSecretId }));
    setAddError(null);
    setAddFieldErrors({});
    setAddProbe(null);
  };

  const setEditSshTunnelSecretId = (sshTunnelSecretId: string) => {
    invalidateEditProbe();
    setEditForm((prev) => ({ ...prev, sshTunnelSecretId }));
    setEditError(null);
    setEditFieldErrors({});
    setEditProbe(null);
  };

  const clearEditingIfDeleted = (deletedId: string) => {
    if (editingIdRef.current === deletedId) {
      editingIdRef.current = null;
      invalidateEditProbe();
      setEditingId(null);
      setEditInitialForm(null);
      setEditError(null);
      setEditFieldErrors({});
      setEditProbe(null);
    }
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
    probingIds,
    isCreating: createMutation.isPending,
    isUpdating: updateMutation.isPending,
    isTestingAdd,
    isTestingEdit,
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
