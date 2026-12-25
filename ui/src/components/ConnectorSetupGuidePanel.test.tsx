import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LiveAnnouncerProvider } from '../context/LiveAnnouncerContext';
import { getConnectorSetupGuide, type GuideSectionId } from '../lib/connectorSetupGuides';
import { renderAppAs } from '../test/renderApp';
import { ConnectorSetupGuidePanel } from './ConnectorSetupGuidePanel';

describe('ConnectorSetupGuidePanel', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
  });

  it('provides structured sections for all four connector kinds with dynamic TLS and SSH guidance', () => {
    const pgVerifyFull = getConnectorSetupGuide({
      kind: 'postgres',
      host: 'pg-claims.synthetic.example',
      sslMode: 'verify-full',
      sshTunnelMethod: 'ssh_key',
      sshTunnelHost: 'bastion-east.synthetic.example',
      sshTunnelPort: '2222',
    });
    expect(pgVerifyFull.connectorLabel).toBe('PostgreSQL');
    expect(pgVerifyFull.defaultHighlightSection).toBe('tls');
    expect(pgVerifyFull.sections.map((s) => s.id)).toEqual([
      'prerequisites',
      'permissions',
      'tls',
      'ssh',
      'errors',
    ]);
    const tlsSection = pgVerifyFull.sections.find((s) => s.id === 'tls');
    expect(tlsSection?.calloutBadge).toBe('Required for verify-full');
    expect(tlsSection?.summary).toContain('pg-claims.synthetic.example');
    const sshSection = pgVerifyFull.sections.find((s) => s.id === 'ssh');
    expect(sshSection?.snippets?.[0]?.code).toBe(
      'ssh-keyscan -p 2222 bastion-east.synthetic.example | ssh-keygen -lf -',
    );

    const pgDisable = getConnectorSetupGuide({
      kind: 'postgres',
      sslMode: 'disable',
      sshTunnelMethod: 'none',
    });
    expect(pgDisable.sections.find((s) => s.id === 'tls')?.calloutBadge).toBe('TLS disabled');

    const mssql = getConnectorSetupGuide({ kind: 'mssql-bak' });
    expect(mssql.connectorLabel).toBe('SQL Server (.bak)');
    expect(mssql.sections.map((s) => s.id)).toEqual([
      'prerequisites',
      'permissions',
      'network',
      'errors',
    ]);

    const clickhouse = getConnectorSetupGuide({
      kind: 'clickhouse',
      database: 'analytics_db',
      sshTunnelMethod: 'password',
    });
    expect(clickhouse.connectorLabel).toBe('ClickHouse');
    expect(clickhouse.defaultHighlightSection).toBe('ssh');
    expect(clickhouse.sections.find((s) => s.id === 'permissions')?.snippets?.[0]?.code).toContain(
      'analytics_db',
    );

    const iceberg = getConnectorSetupGuide({
      kind: 'iceberg',
      objectStoreUrl: 's3://lakehouse-prod/iceberg/',
      namespace: 'claims_lake',
    });
    expect(iceberg.connectorLabel).toBe('Apache Iceberg');
    expect(iceberg.sections.find((s) => s.id === 'permissions')?.snippets?.[0]?.code).toContain(
      'arn:aws:s3:::lakehouse-prod',
    );
  });

  it('copies SQL, IAM, and ssh-keyscan snippets with visible Copied feedback and supports keyboard jump pills', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    const onSelectSection = vi.fn();
    const { rerender } = render(
      <LiveAnnouncerProvider>
        <ConnectorSetupGuidePanel
          id="test-guide"
          context={{
            kind: 'postgres',
            host: 'pg.synthetic.example',
            sslMode: 'verify-full',
            sshTunnelMethod: 'ssh_key',
          }}
          activeSection={null}
          onSelectSection={onSelectSection}
        />
      </LiveAnnouncerProvider>,
    );

    const guide = screen.getByRole('complementary', { name: /setup guide: postgresql/i });
    expect(within(guide).getByRole('button', { name: /^tls$/i })).toHaveAttribute(
      'aria-pressed',
      'true',
    );

    // Keyboard activation of jump pill selects Permissions section
    const permissionsPill = within(guide).getByRole('button', { name: /^permissions$/i });
    expect(permissionsPill).toHaveClass('border-outline');
    permissionsPill.focus();
    await user.keyboard('{Enter}');
    expect(onSelectSection).toHaveBeenCalledWith('permissions');

    rerender(
      <LiveAnnouncerProvider>
        <ConnectorSetupGuidePanel
          id="test-guide"
          context={{
            kind: 'postgres',
            host: 'pg.synthetic.example',
            sslMode: 'verify-full',
            sshTunnelMethod: 'ssh_key',
          }}
          activeSection={'permissions' satisfies GuideSectionId}
          onSelectSection={onSelectSection}
        />
      </LiveAnnouncerProvider>,
    );
    expect(within(guide).getByRole('button', { name: /^permissions$/i })).toHaveAttribute(
      'aria-pressed',
      'true',
    );

    // Copy PostgreSQL SQL grant snippet
    const copySqlBtn = within(guide).getByRole('button', {
      name: /copy postgresql read-only sql grants/i,
    });
    expect(copySqlBtn).toHaveClass('border-outline');
    await user.click(copySqlBtn);
    expect(writeText).toHaveBeenCalledWith(
      'GRANT USAGE ON SCHEMA public TO unbak_ro;\nGRANT SELECT ON ALL TABLES IN SCHEMA public TO unbak_ro;',
    );
    await waitFor(() => {
      expect(copySqlBtn).toHaveTextContent('Copied');
    });
    expect(copySqlBtn).toHaveAttribute('aria-label', 'Copied Read-only SQL grants');

    // Copy ssh-keyscan snippet
    const copySshBtn = within(guide).getByRole('button', {
      name: /copy postgresql bastion ssh-keyscan command/i,
    });
    await user.click(copySshBtn);
    expect(writeText).toHaveBeenLastCalledWith(
      'ssh-keyscan -p 22 bastion.synthetic.example | ssh-keygen -lf -',
    );
    await waitFor(() => {
      expect(copySshBtn).toHaveTextContent('Copied');
    });
  });

  it('switches guides, syncs focus highlights, expands cards, and persists Hide/Show Guide across add and edit forms', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'connections');
    await screen.findByText('clickhouse-lower-env');

    const sourcesSection = screen.getByRole('region', { name: /source connections/i });
    expect(sourcesSection.className).not.toContain('xl:col-span-2');

    // Open Add Source -> expands card and shows mssql-bak Setup Guide
    await user.click(within(sourcesSection).getByRole('button', { name: /add source/i }));
    expect(sourcesSection.className).toContain('xl:col-span-2');
    expect(
      within(sourcesSection).getByRole('complementary', {
        name: /setup guide: sql server \(\.bak\)/i,
      }),
    ).toBeInTheDocument();

    // Type a connection name, then switch Source Kind to PostgreSQL -> preserves name and switches guide
    const connForm = within(sourcesSection).getByRole('form', {
      name: /register source connection/i,
    });
    await user.type(within(connForm).getByLabelText(/connection name/i), 'prod-claims-pg');
    await user.selectOptions(within(connForm).getByLabelText(/source kind/i), 'postgres');

    expect(within(connForm).getByLabelText(/connection name/i)).toHaveValue('prod-claims-pg');
    const pgGuide = within(sourcesSection).getByRole('complementary', {
      name: /setup guide: postgresql/i,
    });

    // Change SSL Mode to verify-full -> highlights TLS section and updates guidance
    await user.selectOptions(within(connForm).getByLabelText(/ssl mode/i), 'verify-full');
    expect(within(pgGuide).getByRole('button', { name: /^tls$/i })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(pgGuide).toHaveTextContent(/required for verify-full/i);

    // Focus SSH Tunnel Method -> syncs highlight to SSH Tunnel section
    const sshMethodSelect = within(connForm).getByLabelText(/ssh tunnel method/i);
    await user.click(sshMethodSelect);
    expect(within(pgGuide).getByRole('button', { name: /ssh tunnel/i })).toHaveAttribute(
      'aria-pressed',
      'true',
    );

    // Focus Secret Key -> syncs highlight to Permissions section
    const secretSelect = within(connForm).getByLabelText(/^secret key$/i);
    await user.click(secretSelect);
    expect(within(pgGuide).getByRole('button', { name: /^permissions$/i })).toHaveAttribute(
      'aria-pressed',
      'true',
    );

    // Hide Guide collapses the panel and persists in localStorage
    const hideBtn = within(sourcesSection).getByRole('button', { name: /hide guide/i });
    expect(hideBtn).toHaveAttribute('aria-expanded', 'true');
    expect(hideBtn).toHaveClass('border-outline');
    await user.click(hideBtn);

    expect(
      within(sourcesSection).queryByRole('complementary', { name: /setup guide/i }),
    ).not.toBeInTheDocument();
    expect(window.localStorage.getItem('unbak.connectorSetupGuide.visible.v1')).toBe('false');

    const showBtn = within(sourcesSection).getByRole('button', { name: /show guide/i });
    expect(showBtn).toHaveAttribute('aria-expanded', 'false');
    await user.click(showBtn);
    expect(
      within(sourcesSection).getByRole('complementary', { name: /setup guide: postgresql/i }),
    ).toBeInTheDocument();
    expect(window.localStorage.getItem('unbak.connectorSetupGuide.visible.v1')).toBe('true');

    // Close Add Source
    await user.click(within(connForm).getByRole('button', { name: /^cancel$/i }));
    expect(sourcesSection.className).not.toContain('xl:col-span-2');

    // Open Add Sink -> shows ClickHouse guide, then switches to Apache Iceberg
    const sinksSection = screen.getByRole('region', { name: /target sinks/i });
    await user.click(within(sinksSection).getByRole('button', { name: /add sink/i }));
    expect(sinksSection.className).toContain('xl:col-span-2');
    expect(
      within(sinksSection).getByRole('complementary', { name: /setup guide: clickhouse/i }),
    ).toBeInTheDocument();

    const sinkForm = within(sinksSection).getByRole('form', { name: /register target sink/i });
    await user.type(within(sinkForm).getByLabelText(/sink name/i), 'iceberg-lake');
    await user.selectOptions(within(sinkForm).getByLabelText(/sink engine/i), 'iceberg');
    expect(within(sinkForm).getByLabelText(/sink name/i)).toHaveValue('iceberg-lake');

    const icebergGuide = within(sinksSection).getByRole('complementary', {
      name: /setup guide: apache iceberg/i,
    });
    // Focusing Object Store URL highlights Storage & Catalog section
    await user.click(within(sinkForm).getByLabelText(/object store url/i));
    expect(
      within(icebergGuide).getByRole('button', { name: /storage & catalog/i }),
    ).toHaveAttribute('aria-pressed', 'true');
    await user.click(within(sinkForm).getByRole('button', { name: /^cancel$/i }));

    // Opening Edit on an existing sink displays the Setup Guide side by side
    const editSinkBtn = within(sinksSection).getByRole('button', {
      name: /^edit clickhouse-lower-env$/i,
    });
    await user.click(editSinkBtn);
    expect(sinksSection.className).toContain('xl:col-span-2');
    expect(
      within(sinksSection).getByRole('complementary', { name: /setup guide:/i }),
    ).toBeInTheDocument();
  });
});
