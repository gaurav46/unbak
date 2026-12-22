import { useState, type FormEvent } from 'react';
import { errorMessage } from '../api/client';
import type { ConnectionTestResponse } from '../api/types';

export interface ConnectorMutationLike<TData, TVariables> {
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

export interface ConnectorAsyncMutationLike<TData, TVariables> extends ConnectorMutationLike<
  TData,
  TVariables
> {
  mutateAsync: (variables: TVariables) => Promise<TData>;
}

export type ConnectorValidationResult<TCreate, TTest, TUpdate = TCreate> =
  | { error: string }
  | {
      error?: undefined;
      create: TCreate;
      test: TTest;
      update: TUpdate;
    };

export interface UseConnectorResourceCrudOptions<
  TItem extends { id: string },
  TForm extends { secretId: string },
  TCreate,
  TTest,
  TUpdate = TCreate,
> {
  emptyForm: () => TForm;
  itemToForm: (item: TItem) => TForm;
  validatePayload: (
    form: TForm,
    opts: { requireName: boolean; validateUuid: boolean },
  ) => ConnectorValidationResult<TCreate, TTest, TUpdate>;
  canReadKeys: boolean;
  createMutation: ConnectorMutationLike<unknown, TCreate>;
  updateMutation: ConnectorAsyncMutationLike<unknown, { id: string; body: TUpdate }>;
  testMutation: ConnectorMutationLike<ConnectionTestResponse, TTest>;
  testByIdMutation: ConnectorMutationLike<ConnectionTestResponse, string>;
}

export interface ConnectorResourceCrudState<
  TItem extends { id: string },
  TForm extends { secretId: string },
> {
  showForm: boolean;
  setShowForm: (open: boolean) => void;
  addForm: TForm;
  addError: string | null;
  addProbe: ConnectionTestResponse | null;
  editingId: string | null;
  editForm: TForm;
  editError: string | null;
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
  handleCreate: (event: FormEvent<HTMLFormElement>) => void;
  handleTestAdd: () => void;
  handleOpenEdit: (item: TItem) => void;
  handleCancelEdit: () => void;
  handleTestEdit: () => void;
  handleSaveEdit: (event: FormEvent<HTMLFormElement>, itemId: string) => void;
  handleSaveEditWithoutLiveVerification: (itemId: string) => Promise<void>;
  handleTestRow: (itemId: string) => void;
  dismissAddProbe: () => void;
  dismissEditProbe: () => void;
  dismissRowProbe: (itemId: string) => void;
  setAddSecretId: (secretId: string) => void;
  setEditSecretId: (secretId: string) => void;
  clearEditingIfDeleted: (deletedId: string) => void;
}

export function useConnectorResourceCrud<
  TItem extends { id: string },
  TForm extends { secretId: string },
  TCreate,
  TTest,
  TUpdate = TCreate,
>({
  emptyForm,
  itemToForm,
  validatePayload,
  canReadKeys,
  createMutation,
  updateMutation,
  testMutation,
  testByIdMutation,
}: UseConnectorResourceCrudOptions<
  TItem,
  TForm,
  TCreate,
  TTest,
  TUpdate
>): ConnectorResourceCrudState<TItem, TForm> {
  // Add form state
  const [showForm, setShowForm] = useState(false);
  const [addForm, setAddForm] = useState<TForm>(() => emptyForm());
  const [addError, setAddError] = useState<string | null>(null);
  const [addProbe, setAddProbe] = useState<ConnectionTestResponse | null>(null);

  // Inline edit state
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editForm, setEditForm] = useState<TForm>(() => emptyForm());
  const [editError, setEditError] = useState<string | null>(null);
  const [editProbe, setEditProbe] = useState<ConnectionTestResponse | null>(null);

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

  const handleAddDisclosureChange = (next: boolean) => {
    setShowForm(next);
    if (!next) {
      setAddError(null);
      setAddProbe(null);
    }
  };

  const handleAddFormChange = (next: TForm) => {
    setAddForm(next);
    setAddError(null);
    setAddProbe(null);
  };

  const handleEditFormChange = (next: TForm) => {
    setEditForm(next);
    setEditError(null);
    setEditProbe(null);
  };

  const handleCreate = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const built = validatePayload(addForm, {
      requireName: true,
      validateUuid: !canReadKeys,
    });
    if (built.error !== undefined) {
      setAddError(built.error);
      setAddProbe(null);
      return;
    }
    setAddError(null);
    createMutation.mutate(built.create, {
      onSuccess: () => {
        setAddForm(emptyForm());
        setAddProbe(null);
        setShowForm(false);
      },
      onError: (err) => setAddError(errorMessage(err)),
    });
  };

  const handleTestAdd = () => {
    const built = validatePayload(addForm, {
      requireName: false,
      validateUuid: !canReadKeys,
    });
    if (built.error !== undefined) {
      setAddError(built.error);
      setAddProbe(null);
      return;
    }
    setAddError(null);
    testMutation.mutate(built.test, {
      onSuccess: (res) => setAddProbe(res),
      onError: (err) => {
        setAddProbe(null);
        setAddError(errorMessage(err));
      },
    });
  };

  const handleOpenEdit = (item: TItem) => {
    if (editingId === item.id) {
      setEditingId(null);
      setEditError(null);
      setEditProbe(null);
      return;
    }
    setEditingId(item.id);
    setEditForm(itemToForm(item));
    setEditError(null);
    setEditProbe(null);
  };

  const handleCancelEdit = () => {
    setEditingId(null);
    setEditError(null);
    setEditProbe(null);
  };

  const handleTestEdit = () => {
    const built = validatePayload(editForm, {
      requireName: false,
      validateUuid: !canReadKeys,
    });
    if (built.error !== undefined) {
      setEditError(built.error);
      setEditProbe(null);
      return;
    }
    setEditError(null);
    testMutation.mutate(built.test, {
      onSuccess: (res) => setEditProbe(res),
      onError: (err) => {
        setEditProbe(null);
        setEditError(errorMessage(err));
      },
    });
  };

  const handleSaveEdit = (event: FormEvent<HTMLFormElement>, itemId: string) => {
    event.preventDefault();
    const built = validatePayload(editForm, {
      requireName: true,
      validateUuid: !canReadKeys,
    });
    if (built.error !== undefined) {
      setEditError(built.error);
      setEditProbe(null);
      return;
    }
    setEditError(null);
    updateMutation.mutate(
      { id: itemId, body: built.update },
      {
        onSuccess: () => {
          setEditingId(null);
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
    if (built.error !== undefined) {
      setEditError(built.error);
      setEditProbe(null);
      return;
    }
    setEditError(null);
    try {
      await updateMutation.mutateAsync({ id: itemId, body: built.update });
      setEditingId(null);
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
    setAddProbe(null);
  };

  const setEditSecretId = (secretId: string) => {
    setEditForm((prev) => ({ ...prev, secretId }));
    setEditError(null);
    setEditProbe(null);
  };

  const clearEditingIfDeleted = (deletedId: string) => {
    setEditingId((cur) => (cur === deletedId ? null : cur));
    clearRowProbeState(deletedId);
  };

  return {
    showForm,
    setShowForm,
    addForm,
    addError,
    addProbe,
    editingId,
    editForm,
    editError,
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
    handleTestAdd,
    handleOpenEdit,
    handleCancelEdit,
    handleTestEdit,
    handleSaveEdit,
    handleSaveEditWithoutLiveVerification,
    handleTestRow,
    dismissAddProbe,
    dismissEditProbe,
    dismissRowProbe,
    setAddSecretId,
    setEditSecretId,
    clearEditingIfDeleted,
  };
}
