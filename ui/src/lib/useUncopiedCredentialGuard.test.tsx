import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceDirtyGuard } from './dirtyGuard';
import {
  useUncopiedCredentialGuard,
  type UseUncopiedCredentialGuardOptions,
} from './useUncopiedCredentialGuard';

const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
const originalExecCommandDescriptor = Object.getOwnPropertyDescriptor(document, 'execCommand');

function restoreClipboard() {
  if (originalClipboardDescriptor) {
    Object.defineProperty(navigator, 'clipboard', originalClipboardDescriptor);
  } else {
    Reflect.deleteProperty(navigator, 'clipboard');
  }
  if (originalExecCommandDescriptor) {
    Object.defineProperty(document, 'execCommand', originalExecCommandDescriptor);
  } else {
    Reflect.deleteProperty(document, 'execCommand');
  }
}

describe('useUncopiedCredentialGuard', () => {
  afterEach(() => {
    restoreClipboard();
    vi.restoreAllMocks();
  });

  it('registers a guard when an uncopied secret is present and clears it on state change or unmount', () => {
    const guardBox: { current: WorkspaceDirtyGuard | null } = { current: null };
    const onRegisterDirtyGuard = vi.fn((guard: WorkspaceDirtyGuard | null) => {
      guardBox.current = guard;
    });
    const onDiscard = vi.fn();

    const initialProps: UseUncopiedCredentialGuardOptions = {
      onRegisterDirtyGuard,
      hasUncopiedCredential: true,
      secretValue: 'unbak_pat_secret_123',
      title: 'Uncopied personal API token',
      description: 'Copy before leaving.',
      saveLabel: 'Copy token & continue',
      clipboardUnavailableMessage: 'Clipboard unavailable.',
      onDiscard,
    };

    const { rerender, unmount } = renderHook(
      (props: UseUncopiedCredentialGuardOptions) => useUncopiedCredentialGuard(props),
      { initialProps },
    );

    expect(guardBox.current).not.toBeNull();
    expect(guardBox.current?.title).toBe('Uncopied personal API token');
    expect(guardBox.current?.description).toBe('Copy before leaving.');
    expect(guardBox.current?.discardLabel).toBe('Leave without copying');
    expect(guardBox.current?.saveLabel).toBe('Copy token & continue');
    expect(guardBox.current?.canSave).toBe(true);

    guardBox.current?.discard();
    expect(onDiscard).toHaveBeenCalledTimes(1);

    rerender({
      ...initialProps,
      hasUncopiedCredential: false,
    });
    expect(guardBox.current).toBeNull();

    rerender({
      ...initialProps,
      hasUncopiedCredential: true,
      secretValue: 'unbak_pat_secret_456',
      discardLabel: 'Skip copying',
    });
    expect(guardBox.current?.discardLabel).toBe('Skip copying');

    unmount();
    expect(guardBox.current).toBeNull();
  });

  it('copies the secret via clipboard and invokes onCopySuccess when save succeeds', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    let activeGuard: WorkspaceDirtyGuard | null = null;
    const onCopySuccess = vi.fn();

    renderHook(() =>
      useUncopiedCredentialGuard({
        onRegisterDirtyGuard: (guard) => {
          activeGuard = guard;
        },
        hasUncopiedCredential: true,
        secretValue: 'unbak_sec_abc',
        title: 'Uncopied OAuth2 client secret',
        description: 'Secret description',
        saveLabel: 'Copy secret & continue',
        clipboardUnavailableMessage: 'Clipboard unavailable on this page.',
        onDiscard: vi.fn(),
        onCopySuccess,
      }),
    );

    expect(activeGuard).not.toBeNull();
    await act(async () => {
      await activeGuard!.save();
    });

    expect(writeText).toHaveBeenCalledWith('unbak_sec_abc');
    expect(onCopySuccess).toHaveBeenCalledTimes(1);
  });

  it('throws clipboardUnavailableMessage and skips execCommand fallback by default when clipboard copy fails', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('Permission denied'));
    const execCommand = vi.fn().mockReturnValue(true);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      value: execCommand,
    });

    let activeGuard: WorkspaceDirtyGuard | null = null;
    const onCopySuccess = vi.fn();

    renderHook(() =>
      useUncopiedCredentialGuard({
        onRegisterDirtyGuard: (guard) => {
          activeGuard = guard;
        },
        hasUncopiedCredential: true,
        secretValue: 'unbak_scim_xyz',
        title: 'Uncopied SCIM bearer token',
        description: 'SCIM description',
        saveLabel: 'Copy token & continue',
        clipboardUnavailableMessage:
          'Clipboard unavailable. Stay on this tab to select and copy the token manually.',
        onDiscard: vi.fn(),
        onCopySuccess,
      }),
    );

    await expect(
      act(async () => {
        await activeGuard!.save();
      }),
    ).rejects.toThrow(
      'Clipboard unavailable. Stay on this tab to select and copy the token manually.',
    );
    expect(execCommand).not.toHaveBeenCalled();
    expect(onCopySuccess).not.toHaveBeenCalled();
  });

  it('uses execCommand fallback when allowExecCommandFallback is opted in', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('Permission denied'));
    const execCommand = vi.fn().mockReturnValue(true);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      value: execCommand,
    });

    let activeGuard: WorkspaceDirtyGuard | null = null;
    const onCopySuccess = vi.fn();

    renderHook(() =>
      useUncopiedCredentialGuard({
        onRegisterDirtyGuard: (guard) => {
          activeGuard = guard;
        },
        hasUncopiedCredential: true,
        secretValue: 'unbak_sec_fallback',
        title: 'Uncopied OAuth2 client secret',
        description: 'Secret description',
        saveLabel: 'Copy secret & continue',
        clipboardUnavailableMessage: 'Clipboard unavailable.',
        allowExecCommandFallback: true,
        onDiscard: vi.fn(),
        onCopySuccess,
      }),
    );

    await act(async () => {
      await activeGuard!.save();
    });

    expect(execCommand).toHaveBeenCalledWith('copy');
    expect(onCopySuccess).toHaveBeenCalledTimes(1);
  });

  it('does not invoke onCopySuccess or throw if unmounted while clipboard write is pending', async () => {
    let resolveWrite: (() => void) | null = null;
    const writeText = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveWrite = resolve;
        }),
    );
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    let activeGuard: WorkspaceDirtyGuard | null = null;
    const onCopySuccess = vi.fn();

    const { unmount } = renderHook(() =>
      useUncopiedCredentialGuard({
        onRegisterDirtyGuard: (guard) => {
          activeGuard = guard;
        },
        hasUncopiedCredential: true,
        secretValue: 'unbak_pat_pending',
        title: 'Uncopied personal API token',
        description: 'Pending write',
        saveLabel: 'Copy token & continue',
        clipboardUnavailableMessage: 'Clipboard unavailable.',
        onDiscard: vi.fn(),
        onCopySuccess,
      }),
    );

    const guardBeforeUnmount = activeGuard!;
    const savePromise = guardBeforeUnmount.save();
    unmount();
    resolveWrite!();

    await expect(savePromise).resolves.toBeUndefined();
    expect(onCopySuccess).not.toHaveBeenCalled();
  });

  it('invokes latest synced callbacks without requiring guard re-registration', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    let activeGuard: WorkspaceDirtyGuard | null = null;
    const onRegisterDirtyGuard = vi.fn((guard: WorkspaceDirtyGuard | null) => {
      activeGuard = guard;
    });
    const firstDiscard = vi.fn();
    const secondDiscard = vi.fn();
    const firstCopySuccess = vi.fn();
    const secondCopySuccess = vi.fn();

    const { rerender } = renderHook(
      (props: { onDiscard: () => void; onCopySuccess: () => void }) =>
        useUncopiedCredentialGuard({
          onRegisterDirtyGuard,
          hasUncopiedCredential: true,
          secretValue: 'unbak_pat_sync',
          title: 'Uncopied personal API token',
          description: 'Static description',
          saveLabel: 'Copy token & continue',
          clipboardUnavailableMessage: 'Clipboard unavailable.',
          onDiscard: props.onDiscard,
          onCopySuccess: props.onCopySuccess,
        }),
      {
        initialProps: {
          onDiscard: firstDiscard,
          onCopySuccess: firstCopySuccess,
        },
      },
    );

    expect(onRegisterDirtyGuard).toHaveBeenCalledTimes(1);

    rerender({
      onDiscard: secondDiscard,
      onCopySuccess: secondCopySuccess,
    });

    // Updating only callbacks must not churn guard registration.
    expect(onRegisterDirtyGuard).toHaveBeenCalledTimes(1);

    activeGuard!.discard();
    expect(firstDiscard).not.toHaveBeenCalled();
    expect(secondDiscard).toHaveBeenCalledTimes(1);

    await act(async () => {
      await activeGuard!.save();
    });
    expect(firstCopySuccess).not.toHaveBeenCalled();
    expect(secondCopySuccess).toHaveBeenCalledTimes(1);
  });
});
