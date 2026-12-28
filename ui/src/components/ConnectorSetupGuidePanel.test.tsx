import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LiveAnnouncerProvider } from '../context/LiveAnnouncerContext';
import { getConnectorSetupGuide } from '../lib/connectorSetupGuides';
import type { GuideSectionId } from '../lib/connectorSetupGuideState';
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
      'aria-current',
      'location',
    );

    // Keyboard activation of jump pill selects Permissions section
    const permissionsPill = within(guide).getByRole('button', { name: /^permissions$/i });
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
      'aria-current',
      'location',
    );

    // Copy PostgreSQL SQL grant snippet
    const copySqlBtn = within(guide).getByRole('button', {
      name: /copy postgresql read-only sql grants/i,
    });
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
      await within(sourcesSection).findByRole('complementary', {
        name: /setup guide: sql server \(\.bak\)/i,
      }),
    ).toBeInTheDocument();

    // Type a connection name, then switch Source Kind to PostgreSQL -> preserves name and switches guide
    const connForm = within(sourcesSection).getByRole('form', {
      name: /register source connection/i,
    });
    await user.type(await within(connForm).findByLabelText(/connection name/i), 'prod-claims-pg');
    await user.selectOptions(within(connForm).getByLabelText(/source kind/i), 'postgres');

    expect(within(connForm).getByLabelText(/connection name/i)).toHaveValue('prod-claims-pg');
    const pgGuide = within(sourcesSection).getByRole('complementary', {
      name: /setup guide: postgresql/i,
    });

    // Change SSL Mode to verify-full -> highlights TLS section and updates guidance
    await user.selectOptions(within(connForm).getByLabelText(/ssl mode/i), 'verify-full');
    expect(within(pgGuide).getByRole('button', { name: /^tls$/i })).toHaveAttribute(
      'aria-current',
      'location',
    );
    expect(pgGuide).toHaveTextContent(/required for verify-full/i);

    // Focus SSH Tunnel Method -> syncs highlight to SSH Tunnel section
    const sshMethodSelect = within(connForm).getByLabelText(/ssh tunnel method/i);
    await user.click(sshMethodSelect);
    expect(within(pgGuide).getByRole('button', { name: /ssh tunnel/i })).toHaveAttribute(
      'aria-current',
      'location',
    );

    // Focus Secret Key -> syncs highlight to Permissions section
    const secretSelect = within(connForm).getByLabelText(/^secret key$/i);
    await user.click(secretSelect);
    expect(within(pgGuide).getByRole('button', { name: /^permissions$/i })).toHaveAttribute(
      'aria-current',
      'location',
    );

    // Hide Guide collapses the panel and persists in localStorage
    const hideBtn = within(sourcesSection).getByRole('button', { name: /hide guide/i });
    expect(hideBtn).toHaveAttribute('aria-expanded', 'true');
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

    // Close Add Source (dirty after changing SSL mode, so confirm discard dialog from #955)
    await user.click(within(connForm).getByRole('button', { name: /^cancel$/i }));
    const discardDialog = await screen.findByRole('dialog', {
      name: /unsaved connection changes/i,
    });
    await user.click(within(discardDialog).getByRole('button', { name: /discard/i }));
    await waitFor(() => {
      expect(sourcesSection.className).not.toContain('xl:col-span-2');
    });

    // Open Add Sink -> shows ClickHouse guide, then switches to Apache Iceberg
    const sinksSection = screen.getByRole('region', { name: /target sinks/i });
    await user.click(within(sinksSection).getByRole('button', { name: /add sink/i }));
    expect(sinksSection.className).toContain('xl:col-span-2');
    expect(
      within(sinksSection).getByRole('complementary', { name: /setup guide: clickhouse/i }),
    ).toBeInTheDocument();

    const sinkForm = within(sinksSection).getByRole('form', { name: /register target sink/i });
    await user.type(await within(sinkForm).findByLabelText(/sink name/i), 'iceberg-lake');
    await user.selectOptions(within(sinkForm).getByLabelText(/sink engine/i), 'iceberg');
    expect(within(sinkForm).getByLabelText(/sink name/i)).toHaveValue('iceberg-lake');

    const icebergGuide = within(sinksSection).getByRole('complementary', {
      name: /setup guide: apache iceberg/i,
    });
    // Focusing Object Store URL highlights Storage & Catalog section
    await user.click(within(sinkForm).getByLabelText(/object store url/i));
    expect(
      within(icebergGuide).getByRole('button', { name: /storage & catalog/i }),
    ).toHaveAttribute('aria-current', 'location');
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

  it('renders zero CheckCircle2 icons and zero configured prerequisites on blank forms across all four connector kinds', () => {
    const kinds = ['postgres', 'mssql-bak', 'clickhouse', 'iceberg'] as const;

    for (const kind of kinds) {
      const guide = getConnectorSetupGuide({ kind });
      const prereq = guide.sections.find((s) => s.id === 'prerequisites');
      expect(prereq?.checklist?.length).toBeGreaterThan(0);
      expect(prereq?.checklist?.some((item) => item.status === 'configured')).toBe(false);

      const { container, unmount } = render(
        <LiveAnnouncerProvider>
          <ConnectorSetupGuidePanel
            id={`blank-guide-${kind}`}
            context={{ kind }}
            activeSection={null}
            onSelectSection={vi.fn()}
          />
        </LiveAnnouncerProvider>,
      );

      expect(container.querySelector('.lucide-circle-check')).toBeNull();
      expect(container.querySelector('.lucide-check-circle-2')).toBeNull();
      const prereqCard = container.querySelector('[data-guide-card="prerequisites"]');
      expect(prereqCard).not.toBeNull();
      expect(prereqCard?.querySelector('.lucide-clipboard-list')).not.toBeNull();
      expect(prereqCard?.querySelectorAll('.lucide-circle').length).toBeGreaterThan(0);
      expect(prereqCard?.querySelectorAll('[data-prerequisite-status="configured"]')).toHaveLength(
        0,
      );
      expect(within(prereqCard as HTMLElement).queryByText('Provided')).not.toBeInTheDocument();

      unmount();
    }
  });

  it('interpolates custom PostgreSQL port in SSH bastion forwarding instructions with 5432 fallback', () => {
    const customPortGuide = getConnectorSetupGuide({
      kind: 'postgres',
      host: 'pg-custom.synthetic.example',
      port: '5433',
      sshTunnelMethod: 'ssh_key',
      sshTunnelHost: 'bastion.synthetic.example',
      sshTunnelPort: '2222',
    });
    const sshBullets = customPortGuide.sections.find((s) => s.id === 'ssh')?.bullets ?? [];
    expect(sshBullets[0]).toContain('pg-custom.synthetic.example:5433');
    expect(sshBullets[0]).not.toContain(':5432');

    const fallbackPortGuide = getConnectorSetupGuide({
      kind: 'postgres',
      host: 'pg-default.synthetic.example',
      port: '',
      sshTunnelMethod: 'password',
    });
    const fallbackBullets = fallbackPortGuide.sections.find((s) => s.id === 'ssh')?.bullets ?? [];
    expect(fallbackBullets[0]).toContain('pg-default.synthetic.example:5432');
  });

  it('emits provider-specific Apache Iceberg warehouse paths, three-state statuses, and permission snippets for GCS, Azure, S3, and file URIs', () => {
    const gcs = getConnectorSetupGuide({
      kind: 'iceberg',
      objectStoreUrl: 'gs://claims-lake/iceberg/',
      namespace: 'claims_lake',
    });
    const gcsPrereq = gcs.sections.find((s) => s.id === 'prerequisites');
    const gcsPerms = gcs.sections.find((s) => s.id === 'permissions');
    expect(gcsPrereq?.checklist?.[0]).toMatchObject({
      code: 'gs://claims-lake/iceberg/',
      status: 'configured',
    });
    expect(gcsPrereq?.checklist?.[1]).toMatchObject({
      code: 'claims_lake',
      status: 'configured',
    });
    expect(gcsPrereq?.checklist?.[2]?.status).toBe('optional');
    expect(gcsPerms?.snippets?.[0]?.label).toBe('GCS warehouse IAM command');
    expect(gcsPerms?.snippets?.[0]?.code).toContain(
      'gcloud storage buckets add-iam-policy-binding gs://claims-lake',
    );
    expect(gcsPerms?.snippets?.[0]?.code).toContain('--role=roles/storage.objectUser');
    expect(gcsPerms?.snippets?.[0]?.code).not.toContain('arn:aws:s3:::');

    const azure = getConnectorSetupGuide({
      kind: 'iceberg',
      objectStoreUrl: 'abfss://warehouse@acct.dfs.core.windows.net/iceberg/',
      namespace: 'claims_lake',
      catalogUri: 'https://catalog.synthetic.example',
    });
    const azurePrereq = azure.sections.find((s) => s.id === 'prerequisites');
    const azurePerms = azure.sections.find((s) => s.id === 'permissions');
    expect(azurePrereq?.checklist?.[0]).toMatchObject({
      code: 'abfss://warehouse@acct.dfs.core.windows.net/iceberg/',
      status: 'configured',
    });
    expect(azurePrereq?.checklist?.[2]).toMatchObject({
      code: 'https://catalog.synthetic.example',
      status: 'unverified',
    });
    expect(azurePerms?.snippets?.[0]?.label).toBe('Azure ADLS warehouse RBAC command');
    expect(azurePerms?.snippets?.[0]?.code).toContain('"Storage Blob Data Contributor"');
    expect(azurePerms?.snippets?.[0]?.code).toContain(
      '/storageAccounts/acct/blobServices/default/containers/warehouse',
    );
    expect(azurePerms?.snippets?.[0]?.code).not.toContain('arn:aws:s3:::');

    const azWithFormAccount = getConnectorSetupGuide({
      kind: 'iceberg',
      objectStoreUrl: 'az://analytics-container/iceberg/',
      accountName: 'acctform',
    });
    expect(
      azWithFormAccount.sections.find((s) => s.id === 'permissions')?.snippets?.[0]?.code,
    ).toContain('/storageAccounts/acctform/blobServices/default/containers/analytics-container');

    const azWithoutAccount = getConnectorSetupGuide({
      kind: 'iceberg',
      objectStoreUrl: 'az://analytics-container/iceberg/',
    });
    expect(
      azWithoutAccount.sections.find((s) => s.id === 'permissions')?.snippets?.[0]?.code,
    ).toContain(
      '/storageAccounts/<STORAGE_ACCOUNT>/blobServices/default/containers/analytics-container',
    );

    const s3a = getConnectorSetupGuide({
      kind: 'iceberg',
      objectStoreUrl: 's3a://lakehouse-s3a/iceberg/',
    });
    expect(s3a.sections.find((s) => s.id === 'prerequisites')?.checklist?.[0]?.code).toBe(
      's3a://lakehouse-s3a/iceberg/',
    );
    expect(s3a.sections.find((s) => s.id === 'permissions')?.snippets?.[0]?.code).toContain(
      'arn:aws:s3:::lakehouse-s3a',
    );

    const localFile = getConnectorSetupGuide({
      kind: 'iceberg',
      objectStoreUrl: 'file:///var/lib/unbak/iceberg/',
    });
    expect(localFile.sections.find((s) => s.id === 'prerequisites')?.checklist?.[0]).toMatchObject({
      code: 'file:///var/lib/unbak/iceberg/',
      status: 'configured',
    });
    expect(localFile.sections.find((s) => s.id === 'permissions')?.snippets).toBeUndefined();
    expect(localFile.sections.find((s) => s.id === 'permissions')?.summary).toMatch(
      /local file:\/\/\/ warehouse paths/i,
    );
  });

  it('leads SQL Server (.bak) guide with local backup directory instructions, three-state readiness, and omits hardcoded S3 IAM policy', () => {
    const mssqlDefault = getConnectorSetupGuide({ kind: 'mssql-bak' });
    const defaultPrereq = mssqlDefault.sections.find((s) => s.id === 'prerequisites')?.checklist;
    expect(defaultPrereq?.[0]?.status).toBe('unverified');
    expect(defaultPrereq?.[1]?.status).toBe('unverified');
    expect(defaultPrereq?.[2]?.status).toBe('optional');
    const perms = mssqlDefault.sections.find((s) => s.id === 'permissions');
    expect(perms?.calloutBadge).toBe('Local worker directory');
    expect(perms?.summary).toMatch(/local \.bak files only/i);
    expect(perms?.summary).toMatch(/not yet enabled/i);
    expect(perms?.snippets?.[0]?.code).toContain('/var/lib/unbak/backups/sample.bak');
    expect(perms?.snippets?.[0]?.code).not.toContain('arn:aws:s3:::synthetic-backups');

    const mssqlCustomLocal = getConnectorSetupGuide({
      kind: 'mssql-bak',
      uri: 'file:///srv/backups/claims.bak',
      secretId: 'sec-tde-1',
    });
    const customPrereq = mssqlCustomLocal.sections.find((s) => s.id === 'prerequisites')?.checklist;
    expect(customPrereq?.[1]).toMatchObject({
      code: 'file:///srv/backups/claims.bak',
      status: 'configured',
    });
    expect(customPrereq?.[2]?.status).toBe('configured');
    expect(
      mssqlCustomLocal.sections.find((s) => s.id === 'permissions')?.snippets?.[0]?.code,
    ).toContain('chmod 750 /srv/backups && chmod 640 /srv/backups/claims.bak');

    // Valid filename containing ".." (not a parent directory segment) is allowed
    const mssqlDoubleDotFilename = getConnectorSetupGuide({
      kind: 'mssql-bak',
      uri: 'a..b.bak',
    });
    expect(
      mssqlDoubleDotFilename.sections.find((s) => s.id === 'prerequisites')?.checklist?.[1],
    ).toMatchObject({
      code: 'a..b.bak',
      status: 'configured',
    });
    expect(
      mssqlDoubleDotFilename.sections.find((s) => s.id === 'permissions')?.snippets?.[0]?.code,
    ).toContain('chmod 750 /var/lib/unbak/backups && chmod 640 /var/lib/unbak/backups/a..b.bak');

    const mssqlCloud = getConnectorSetupGuide({
      kind: 'mssql-bak',
      uri: 's3://synthetic-backups/claims.bak',
    });
    expect(mssqlCloud.sections.find((s) => s.id === 'prerequisites')?.checklist?.[1]?.status).toBe(
      'unverified',
    );
    expect(mssqlCloud.sections.find((s) => s.id === 'permissions')?.calloutBadge).toBe(
      'Local discovery only',
    );
    expect(
      mssqlCloud.sections.find((s) => s.id === 'permissions')?.snippets?.[0]?.code,
    ).not.toContain('arn:aws:s3:::');
  });

  it('rejects leading-dash buckets/containers, percent-encoded traversal, unsafe URI chars, and shell injection', () => {
    const leadingDashGcs = getConnectorSetupGuide({
      kind: 'iceberg',
      objectStoreUrl: 'gs://-flag-bucket/warehouse',
    });
    expect(
      leadingDashGcs.sections.find((s) => s.id === 'prerequisites')?.checklist?.[0]?.status,
    ).toBe('unverified');
    expect(
      leadingDashGcs.sections.find((s) => s.id === 'permissions')?.snippets?.[0]?.code,
    ).not.toContain('-flag-bucket');

    const leadingDashAz = getConnectorSetupGuide({
      kind: 'iceberg',
      objectStoreUrl: 'az://-flag-container/warehouse',
    });
    expect(
      leadingDashAz.sections.find((s) => s.id === 'prerequisites')?.checklist?.[0]?.status,
    ).toBe('unverified');
    expect(
      leadingDashAz.sections.find((s) => s.id === 'permissions')?.snippets?.[0]?.code,
    ).not.toContain('-flag-container');

    for (const badPath of ['../outside.bak', '%2e%2e/outside.bak', 'javascript:alert(1)']) {
      const guide = getConnectorSetupGuide({ kind: 'mssql-bak', uri: badPath });
      expect(guide.sections.find((s) => s.id === 'prerequisites')?.checklist?.[1]?.status).toBe(
        'unverified',
      );
      expect(guide.sections.find((s) => s.id === 'permissions')?.snippets?.[0]?.code).toContain(
        '/var/lib/unbak/backups/sample.bak',
      );
    }

    const unsafeIceberg = getConnectorSetupGuide({
      kind: 'iceberg',
      objectStoreUrl: 'gs://bucket$(whoami)/warehouse\nrm -rf /',
      namespace: 'bad;ns',
      catalogUri: 'https://user:pass@catalog.synthetic.example',
    });
    const icebergPrereq = unsafeIceberg.sections.find((s) => s.id === 'prerequisites')?.checklist;
    expect(icebergPrereq?.[0]?.status).toBe('unverified');
    expect(icebergPrereq?.[1]?.status).toBe('unverified');
    expect(icebergPrereq?.[2]).toMatchObject({
      code: undefined,
      status: 'optional',
    });
    expect(
      unsafeIceberg.sections.find((s) => s.id === 'permissions')?.snippets?.[0]?.code,
    ).not.toContain('whoami');

    const unsafeSshPg = getConnectorSetupGuide({
      kind: 'postgres',
      sshTunnelMethod: 'ssh_key',
      sshTunnelHost: 'bastion.example;id',
      sshTunnelPort: '22$(whoami)',
      secretId: 'sec-pg-1',
    });
    expect(unsafeSshPg.sections.find((s) => s.id === 'ssh')?.snippets?.[0]?.code).toBe(
      'ssh-keyscan -p 22 bastion.synthetic.example | ssh-keygen -lf -',
    );
    expect(
      unsafeSshPg.sections.find((s) => s.id === 'prerequisites')?.checklist?.[1],
    ).toMatchObject({
      label: 'Connection secret selected (verify read-only role)',
      status: 'configured',
    });

    const chWithSecret = getConnectorSetupGuide({
      kind: 'clickhouse',
      secretId: 'sec-ch-1',
    });
    expect(
      chWithSecret.sections.find((s) => s.id === 'prerequisites')?.checklist?.[2],
    ).toMatchObject({
      label: 'Connection secret selected (verify ingest user)',
      status: 'configured',
    });
  });

  it('shows Copy failed state with alert icon and live announcement when snippet clipboard write rejects', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockRejectedValue(new Error('Permission denied'));
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    const execCommandMock = vi.fn().mockReturnValue(false);
    Object.defineProperty(document, 'execCommand', {
      value: execCommandMock,
      configurable: true,
    });

    render(
      <LiveAnnouncerProvider>
        <ConnectorSetupGuidePanel
          id="copy-fail-guide"
          context={{
            kind: 'iceberg',
            objectStoreUrl: 'abfss://warehouse@acct.dfs.core.windows.net/iceberg/',
          }}
          activeSection="permissions"
          onSelectSection={vi.fn()}
        />
      </LiveAnnouncerProvider>,
    );

    const copyBtn = screen.getByRole('button', {
      name: /copy apache iceberg azure rbac command/i,
    });
    await user.click(copyBtn);

    await waitFor(() => {
      expect(copyBtn).toHaveTextContent('Copy failed');
    });
    expect(copyBtn).toHaveAttribute(
      'aria-label',
      'Failed to copy Azure ADLS warehouse RBAC command',
    );
    expect(copyBtn.querySelector('.lucide-circle-alert')).not.toBeNull();
    expect(
      screen.getByText(/clipboard unavailable\. select snippet to copy\./i),
    ).toBeInTheDocument();
    expect(screen.getByTestId('live-announcer')).toHaveTextContent(
      /failed to copy azure adls warehouse rbac command/i,
    );
  });

  it('moves focus to the target section heading when clicking a jump pill and marks aria-current location', async () => {
    const user = userEvent.setup();
    render(
      <LiveAnnouncerProvider>
        <ConnectorSetupGuidePanel
          context={{ kind: 'postgres', sslMode: 'verify-full' }}
          activeSection={null}
          onSelectSection={vi.fn()}
        />
      </LiveAnnouncerProvider>,
    );

    const nav = screen.getByRole('navigation', { name: /setup guide sections/i });
    const tlsPill = within(nav).getByRole('button', { name: /^tls$/i });
    const permsPill = within(nav).getByRole('button', { name: /^permissions$/i });
    expect(tlsPill).toHaveAttribute('aria-current', 'location');
    expect(permsPill).not.toHaveAttribute('aria-current');

    await user.click(permsPill);
    const permsHeading = screen.getByRole('heading', { name: /^required permissions$/i });
    expect(permsHeading).toHaveFocus();
  });
});
