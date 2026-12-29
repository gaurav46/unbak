import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { renderAppAs } from '../../test/renderApp';

describe('SignupSettingsCard in Users & Access', () => {
  it('renders disabled by default, filters high-risk roles, validates domains, and saves policy', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'users');

    const policyForm = await screen.findByRole('form', {
      name: /self-service registration policy/i,
    });

    const toggle = within(policyForm).getByRole('switch', {
      name: /allow self-service signup/i,
    });
    expect(toggle).toHaveAttribute('aria-checked', 'false');

    // High-risk roles (admin, approver) must be excluded from the default role selector.
    const roleSelect = within(policyForm).getByLabelText(/default role for new accounts/i);
    const optionValues = Array.from(roleSelect.querySelectorAll('option')).map((opt) => opt.value);
    expect(optionValues).toContain('viewer');
    expect(optionValues).not.toContain('admin');
    expect(optionValues).not.toContain('approver');
    expect(roleSelect).toHaveValue('viewer');

    // Enabling without any domains should show an inline validation error and block save.
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-checked', 'true');
    await user.click(within(policyForm).getByRole('button', { name: /save policy/i }));
    expect(
      within(policyForm).getByText(/add at least one allowed email domain/i),
    ).toBeInTheDocument();

    // Reject wildcard / invalid domain syntax.
    const domainInput = within(policyForm).getByLabelText(/allowed email domains/i);
    await user.type(domainInput, '*.acme.com');
    await user.click(within(policyForm).getByRole('button', { name: /add domain/i }));
    expect(
      within(policyForm).getByText(/domain labels may only contain ascii letters/i),
    ).toBeInTheDocument();

    // Add valid normalized domains (stripping @ and upper-case).
    await user.clear(domainInput);
    await user.type(domainInput, '@ACME.COM');
    await user.click(within(policyForm).getByRole('button', { name: /add domain/i }));
    expect(within(policyForm).getByText('acme.com')).toBeInTheDocument();

    await user.type(domainInput, 'subsidiary.io{Enter}');
    expect(within(policyForm).getByText('subsidiary.io')).toBeInTheDocument();

    // Remove a domain chip and re-add.
    await user.click(within(policyForm).getByRole('button', { name: /remove subsidiary\.io/i }));
    expect(within(policyForm).queryByText('subsidiary.io')).not.toBeInTheDocument();

    await user.type(domainInput, 'subsidiary.io');
    await user.click(within(policyForm).getByRole('button', { name: /add domain/i }));

    // Save policy and verify confirmation notice.
    await user.click(within(policyForm).getByRole('button', { name: /save policy/i }));
    await waitFor(() => {
      expect(within(policyForm).getByText(/policy saved/i)).toBeInTheDocument();
    });
  });

  it('mounts a persistent status region before save and announces domain additions and removals', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'users');

    const policyForm = await screen.findByRole('form', {
      name: /self-service registration policy/i,
    });

    // Live status region must already be mounted in the DOM before any save occurs.
    const policyStatus = within(policyForm).getByTestId('signup-policy-status');
    expect(policyStatus).toHaveAttribute('role', 'status');
    expect(policyStatus).toHaveAttribute('aria-live', 'polite');
    expect(policyStatus).toHaveAttribute('aria-atomic', 'true');
    expect(policyStatus).toHaveTextContent('');

    const announcer = screen.getByTestId('live-announcer');
    const domainInput = within(policyForm).getByLabelText(/allowed email domains/i);

    await user.type(domainInput, 'acme.com');
    await user.click(within(policyForm).getByRole('button', { name: /add domain/i }));
    expect(announcer.textContent?.trim()).toBe('Added acme.com to allowed email domains.');

    await user.click(within(policyForm).getByRole('button', { name: /remove acme\.com/i }));
    expect(announcer.textContent?.trim()).toBe('Removed acme.com from allowed email domains.');

    // Re-add and save: persistent status node should update in place.
    await user.type(domainInput, 'acme.com');
    await user.click(within(policyForm).getByRole('button', { name: /add domain/i }));
    await user.click(within(policyForm).getByRole('button', { name: /save policy/i }));
    await waitFor(() => {
      expect(policyStatus).toHaveTextContent('Policy saved');
    });
  });

  it('hands off focus deterministically on chip removal and moves focus on validation errors', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'users');

    const policyForm = await screen.findByRole('form', {
      name: /self-service registration policy/i,
    });

    const toggle = within(policyForm).getByRole('switch', {
      name: /allow self-service signup/i,
    });
    const domainInput = within(policyForm).getByLabelText(/allowed email domains/i);
    const addButton = within(policyForm).getByRole('button', { name: /add domain/i });
    const saveButton = within(policyForm).getByRole('button', { name: /save policy/i });

    // Reflow wrapping classes on domain entry row and input.
    expect(domainInput.parentElement).toHaveClass('flex-wrap');
    expect(domainInput).toHaveClass('min-w-0', 'basis-44');

    // Submit validation error when enabled with zero domains focuses #signup-new-domain.
    await user.click(toggle);
    await user.click(saveButton);
    expect(domainInput).toHaveFocus();

    // Submit validation error with invalid pending domain focuses #signup-new-domain.
    await user.type(domainInput, 'invalid_domain');
    await user.click(saveButton);
    expect(domainInput).toHaveFocus();

    // Add domain validation error (duplicate/invalid) focuses #signup-new-domain.
    await user.click(addButton);
    expect(domainInput).toHaveFocus();

    // Add three domains and inspect chip wrapping classes.
    await user.clear(domainInput);
    await user.type(domainInput, 'alpha.example.com{Enter}');
    await user.type(domainInput, 'beta.example.com{Enter}');
    await user.type(domainInput, 'gamma.example.com{Enter}');

    const alphaLabel = within(policyForm).getByText('alpha.example.com');
    expect(alphaLabel).toHaveClass('min-w-0', 'break-all');
    expect(alphaLabel.parentElement).toHaveClass('max-w-full');

    // Removing the first chip hands focus to the next chip's remove button (beta).
    const removeAlpha = within(policyForm).getByRole('button', {
      name: /remove alpha\.example\.com/i,
    });
    removeAlpha.focus();
    await user.keyboard('{Enter}');
    expect(
      within(policyForm).getByRole('button', { name: /remove beta\.example\.com/i }),
    ).toHaveFocus();

    // Removing the last chip (gamma) hands focus to the previous chip's remove button (beta).
    const removeGamma = within(policyForm).getByRole('button', {
      name: /remove gamma\.example\.com/i,
    });
    removeGamma.focus();
    await user.keyboard('{Enter}');
    expect(
      within(policyForm).getByRole('button', { name: /remove beta\.example\.com/i }),
    ).toHaveFocus();

    // Removing the final remaining chip (beta) hands focus to #signup-new-domain.
    await user.keyboard('{Enter}');
    expect(domainInput).toHaveFocus();
  });
});
