import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { PermissionGateNotice } from './PermissionGateNotice';

describe('PermissionGateNotice', () => {
  it('renders heading, required permission badges joined by "or", count, username heading, and effective permissions list', () => {
    const { container } = render(
      <PermissionGateNotice
        title="Security & audit permissions required"
        actionDescription="Inspecting audit logs or rotating post-quantum keys"
        requiredPermissions={['audit:read', 'keys:manage']}
        username="pat.viewer"
        effectivePermissions={['catalog:read', 'policies:read']}
      />,
    );

    expect(
      screen.getByRole('heading', { level: 2, name: 'Security & audit permissions required' }),
    ).toBeInTheDocument();

    const lockIcon = container.querySelector('svg');
    expect(lockIcon).toHaveAttribute('aria-hidden', 'true');

    const description = container.querySelector('p');
    expect(description).toHaveTextContent(
      'Inspecting audit logs or rotating post-quantum keys requires audit:read or keys:manage (enforced server-side). Your current account holds 2 effective permissions.',
    );

    const codeBadges = Array.from(container.querySelectorAll('code')).map((el) => el.textContent);
    expect(codeBadges).toEqual(['audit:read', 'keys:manage']);

    expect(
      screen.getByRole('heading', { level: 3, name: 'Your Effective Permissions (pat.viewer)' }),
    ).toBeInTheDocument();

    const list = screen.getByRole('list', { name: 'Your effective permissions' });
    const items = within(list).getAllByRole('listitem');
    expect(items.map((item) => item.textContent)).toEqual(['catalog:read', 'policies:read']);
  });

  it('renders a single required permission without a trailing "or"', () => {
    const { container } = render(
      <PermissionGateNotice
        title="Key rotation permissions required"
        actionDescription="Rotating post-quantum keys"
        requiredPermissions={['keys:manage']}
        username="morgan.approver"
        effectivePermissions={['audit:read']}
      />,
    );

    const description = container.querySelector('p');
    expect(description).toHaveTextContent(
      'Rotating post-quantum keys requires keys:manage (enforced server-side). Your current account holds 1 effective permissions.',
    );
    expect(description?.textContent).not.toContain('keys:manage or');

    const codeBadges = Array.from(container.querySelectorAll('code')).map((el) => el.textContent);
    expect(codeBadges).toEqual(['keys:manage']);
  });

  it('handles an empty effectivePermissions array by rendering count 0 and an empty list', () => {
    const { container } = render(
      <PermissionGateNotice
        title="Administrator permissions required"
        actionDescription="Managing users, custom roles, and granular permissions"
        requiredPermissions={['users:manage', 'roles:manage']}
        username="guest.user"
        effectivePermissions={[]}
      />,
    );

    const description = container.querySelector('p');
    expect(description).toHaveTextContent('Your current account holds 0 effective permissions.');
    expect(container.querySelector('strong')).toHaveTextContent('0');

    expect(
      screen.getByRole('heading', { level: 3, name: 'Your Effective Permissions (guest.user)' }),
    ).toBeInTheDocument();

    const list = screen.getByRole('list', { name: 'Your effective permissions' });
    expect(within(list).queryAllByRole('listitem')).toHaveLength(0);
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('renders an optional primary action button and invokes onClick', async () => {
    const user = userEvent.setup();
    const onNavigate = vi.fn();

    render(
      <PermissionGateNotice
        title="Catalog read permission required"
        actionDescription="Viewing source connections, target sinks, and discovered snapshots"
        requiredPermissions={['catalog:read']}
        username="auditor1"
        effectivePermissions={['audit:read']}
        primaryAction={{ label: 'Go to Security & Audit', onClick: onNavigate }}
      />,
    );

    const button = screen.getByRole('button', { name: 'Go to Security & Audit' });
    expect(button).toBeInTheDocument();
    await user.click(button);
    expect(onNavigate).toHaveBeenCalledTimes(1);
  });

  it('renders platform-admin scope message, workspace permissions label, and optional secondary action', async () => {
    const user = userEvent.setup();
    const onPrimary = vi.fn();
    const onSecondary = vi.fn();

    render(
      <PermissionGateNotice
        title="Platform administrator access required"
        actionDescription="Managing global users, groups, custom roles, applications, SCIM provisioning, and workspaces"
        platformAdminScopeMessage="Managing global identity resources requires a platform administrator account. Workspace permissions are not sufficient."
        requiredPermissions={['users:manage', 'roles:manage']}
        username="alex.workspace-admin"
        effectivePermissions={['catalog:read', 'users:manage']}
        primaryAction={{ label: 'Go to Connections & Snapshots', onClick: onPrimary }}
        secondaryAction={{ label: 'View System Status', onClick: onSecondary }}
      />,
    );

    expect(
      screen.getByRole('heading', { level: 2, name: 'Platform administrator access required' }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        /requires a platform administrator account\. Workspace permissions are not sufficient\./i,
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('heading', {
        level: 3,
        name: 'Your Workspace Permissions (alex.workspace-admin)',
      }),
    ).toBeInTheDocument();

    const list = screen.getByRole('list', { name: 'Your workspace permissions' });
    expect(
      within(list)
        .getAllByRole('listitem')
        .map((el) => el.textContent),
    ).toEqual(['catalog:read', 'users:manage']);

    await user.click(screen.getByRole('button', { name: 'Go to Connections & Snapshots' }));
    expect(onPrimary).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('button', { name: 'View System Status' }));
    expect(onSecondary).toHaveBeenCalledTimes(1);
  });
});
