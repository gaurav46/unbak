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

    // Non-viewer / write / high-risk roles must be excluded from the default role selector.
    const roleSelect = within(policyForm).getByLabelText(/default role for new accounts/i);
    const optionValues = Array.from(roleSelect.querySelectorAll('option')).map((opt) => opt.value);
    expect(optionValues).toContain('viewer');
    expect(optionValues).not.toContain('admin');
    expect(optionValues).not.toContain('approver');
    expect(optionValues).not.toContain('operator');
    expect(optionValues).not.toContain('data_steward');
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
});
