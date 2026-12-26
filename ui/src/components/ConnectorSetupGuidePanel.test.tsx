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

  it('renders zero configured prerequisites on blank forms across all four connectors', () => {
    const kinds = ['postgres', 'mssql-bak', 'clickhouse', 'iceberg'] as const;
    for (const kind of kinds) {
      const guide = getConnectorSetupGuide({ kind });
      const prereq = guide.sections.find((s) => s.id === 'prerequisites');
      expect(prereq?.checklist?.length).toBeGreaterThan(0);
      expect(prereq?.checklist?.some((item) => item.status === 'configured')).toBe(false);

      const { unmount } = render(
        <LiveAnnouncerProvider>
          <ConnectorSetupGuidePanel
            context={{ kind }}
            activeSection={null}
            onSelectSection={vi.fn()}
          />
        </LiveAnnouncerProvider>,
      );

      const prereqCard = screen.getByRole('region', { name: /^prerequisites$/i });
      expect(prereqCard.querySelectorAll('[data-prerequisite-status="configured"]')).toHaveLength(
        0,
      );
      expect(within(prereqCard).queryByText('Provided')).not.toBeInTheDocument();
      unmount();
    }
  });

  it('generates scheme-aware SQL Server (.bak) prerequisite previews and permission snippets', () => {
    const s3Guide = getConnectorSetupGuide({
      kind: 'mssql-bak',
      uri: 's3://my-real-backups/prod.bak',
    });
    const s3Prereq = s3Guide.sections.find((s) => s.id === 'prerequisites')?.checklist;
    expect(s3Prereq?.[0]?.status).toBe('unverified');
    expect(s3Prereq?.[1]).toMatchObject({
      code: 's3://my-real-backups/prod.bak',
      status: 'configured',
    });
    expect(s3Prereq?.[2]?.status).toBe('optional');
    const s3Snippet = s3Guide.sections.find((s) => s.id === 'permissions')?.snippets?.[0];
    expect(s3Snippet?.label).toBe('Read-only S3 IAM policy');
    expect(s3Snippet?.code).toContain('arn:aws:s3:::my-real-backups');
    expect(s3Snippet?.code).not.toContain('synthetic-backups');

    const gcsGuide = getConnectorSetupGuide({
      kind: 'mssql-bak',
      uri: 'gs://my-bak-bucket/prod.bak',
      secretId: 'sec-123',
    });
    const gcsPrereq = gcsGuide.sections.find((s) => s.id === 'prerequisites')?.checklist;
    expect(gcsPrereq?.[1]).toMatchObject({
      code: 'gs://my-bak-bucket/prod.bak',
      status: 'configured',
    });
    expect(gcsPrereq?.[2]?.status).toBe('configured');
    const gcsSnippet = gcsGuide.sections.find((s) => s.id === 'permissions')?.snippets?.[0];
    expect(gcsSnippet?.label).toBe('Read-only GCS IAM command');
    expect(gcsSnippet?.code).toContain(
      'gcloud storage buckets add-iam-policy-binding gs://my-bak-bucket',
    );
    expect(gcsSnippet?.code).toContain('--role=roles/storage.objectViewer');

    const azureAbfssGuide = getConnectorSetupGuide({
      kind: 'mssql-bak',
      uri: 'abfss://backups@myacct.dfs.core.windows.net/prod.bak',
    });
    const azureAbfssSnippet = azureAbfssGuide.sections.find((s) => s.id === 'permissions')
      ?.snippets?.[0];
    expect(azureAbfssSnippet?.label).toBe('Read-only Azure RBAC command');
    expect(azureAbfssSnippet?.code).toContain('az role assignment create');
    expect(azureAbfssSnippet?.code).toContain('"Storage Blob Data Reader"');
    expect(azureAbfssSnippet?.code).toContain('/storageAccounts/myacct/');
    expect(azureAbfssSnippet?.code).toContain('/containers/backups');

    const azureAzGuide = getConnectorSetupGuide({
      kind: 'mssql-bak',
      uri: 'az://backups/prod.bak',
      accountName: 'acctform',
    });
    expect(
      azureAzGuide.sections.find((s) => s.id === 'permissions')?.snippets?.[0]?.code,
    ).toContain('/storageAccounts/acctform/blobServices/default/containers/backups');

    for (const localUri of ['sample.bak', 'file:///var/lib/unbak/backups/sample.bak']) {
      const localGuide = getConnectorSetupGuide({ kind: 'mssql-bak', uri: localUri });
      const localPrereq = localGuide.sections.find((s) => s.id === 'prerequisites')?.checklist;
      expect(localPrereq?.[1]).toMatchObject({ code: localUri, status: 'configured' });
      const localPerms = localGuide.sections.find((s) => s.id === 'permissions');
      expect(localPerms?.snippets).toBeUndefined();
      expect(localPerms?.summary).toMatch(/local backup paths do not require cloud iam/i);
      expect(localPerms?.bullets?.length).toBeGreaterThan(0);
    }
  });

  it('generates scheme-aware Apache Iceberg prerequisites and permission snippets for S3, GCS, Azure, and local paths', () => {
    const gcsGuide = getConnectorSetupGuide({
      kind: 'iceberg',
      objectStoreUrl: 'gs://my-gcs-bucket/warehouse',
      namespace: 'claims_lake',
    });
    const gcsPrereq = gcsGuide.sections.find((s) => s.id === 'prerequisites')?.checklist;
    expect(gcsPrereq?.[0]).toMatchObject({
      code: 'gs://my-gcs-bucket/warehouse',
      status: 'configured',
    });
    expect(gcsPrereq?.[1]).toMatchObject({
      code: 'claims_lake',
      status: 'configured',
    });
    expect(gcsPrereq?.[2]?.status).toBe('optional');
    const gcsSnippet = gcsGuide.sections.find((s) => s.id === 'permissions')?.snippets?.[0];
    expect(gcsSnippet?.label).toBe('GCS warehouse IAM command');
    expect(gcsSnippet?.code).toContain(
      'gcloud storage buckets add-iam-policy-binding gs://my-gcs-bucket',
    );
    expect(gcsSnippet?.code).toContain('--role=roles/storage.objectUser');

    const abfssGuide = getConnectorSetupGuide({
      kind: 'iceberg',
      objectStoreUrl: 'abfss://container@acct.dfs.core.windows.net/warehouse',
      namespace: 'claims_lake',
      catalogUri: 'https://catalog.synthetic.example',
    });
    const abfssPrereq = abfssGuide.sections.find((s) => s.id === 'prerequisites')?.checklist;
    expect(abfssPrereq?.[0]).toMatchObject({
      code: 'abfss://container@acct.dfs.core.windows.net/warehouse',
      status: 'configured',
    });
    expect(abfssPrereq?.[2]).toMatchObject({
      code: 'https://catalog.synthetic.example',
      status: 'unverified',
    });
    const abfssSnippet = abfssGuide.sections.find((s) => s.id === 'permissions')?.snippets?.[0];
    expect(abfssSnippet?.label).toBe('Azure ADLS warehouse RBAC command');
    expect(abfssSnippet?.code).toContain('"Storage Blob Data Contributor"');
    expect(abfssSnippet?.code).toContain(
      '/storageAccounts/acct/blobServices/default/containers/container',
    );

    const s3aGuide = getConnectorSetupGuide({
      kind: 'iceberg',
      objectStoreUrl: 's3a://lakehouse-s3a/warehouse',
    });
    expect(s3aGuide.sections.find((s) => s.id === 'permissions')?.snippets?.[0]?.code).toContain(
      'arn:aws:s3:::lakehouse-s3a',
    );

    const gcsAltGuide = getConnectorSetupGuide({
      kind: 'iceberg',
      objectStoreUrl: 'gcs://alt-gcs-bucket/warehouse',
    });
    expect(gcsAltGuide.sections.find((s) => s.id === 'permissions')?.snippets?.[0]?.code).toContain(
      'gs://alt-gcs-bucket',
    );

    const azGuide = getConnectorSetupGuide({
      kind: 'iceberg',
      objectStoreUrl: 'az://warehouse-c/iceberg',
      accountName: 'acct2',
    });
    expect(azGuide.sections.find((s) => s.id === 'permissions')?.snippets?.[0]?.code).toContain(
      '/storageAccounts/acct2/blobServices/default/containers/warehouse-c',
    );

    const localGuide = getConnectorSetupGuide({
      kind: 'iceberg',
      objectStoreUrl: 'file:///var/lib/unbak/warehouse',
    });
    const localPerms = localGuide.sections.find((s) => s.id === 'permissions');
    expect(localPerms?.snippets).toBeUndefined();
    expect(localPerms?.summary).toMatch(/local file:\/\/\/ warehouse paths/i);
  });

  it('rejects malformed or unsafe characters before interpolating into generated snippets', () => {
    const unsafeMssql = getConnectorSetupGuide({
      kind: 'mssql-bak',
      uri: 's3://bad;rm -rf /prod.bak',
    });
    expect(unsafeMssql.sections.find((s) => s.id === 'prerequisites')?.checklist?.[1]?.status).toBe(
      'unverified',
    );
    const fallbackS3 = unsafeMssql.sections.find((s) => s.id === 'permissions')?.snippets?.[0]
      ?.code;
    expect(fallbackS3).toContain('arn:aws:s3:::synthetic-backups');
    expect(fallbackS3).not.toContain('rm -rf');

    const traversalMssql = getConnectorSetupGuide({
      kind: 'mssql-bak',
      uri: '../outside.bak',
    });
    expect(
      traversalMssql.sections.find((s) => s.id === 'prerequisites')?.checklist?.[1]?.status,
    ).toBe('unverified');

    const unsafeIceberg = getConnectorSetupGuide({
      kind: 'iceberg',
      objectStoreUrl: 'gs://bucket$(whoami)/warehouse',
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
    const fallbackIceberg = unsafeIceberg.sections.find((s) => s.id === 'permissions')
      ?.snippets?.[0]?.code;
    expect(fallbackIceberg).toContain('arn:aws:s3:::synthetic-warehouse');
    expect(fallbackIceberg).not.toContain('whoami');

    const bareCatalogIceberg = getConnectorSetupGuide({
      kind: 'iceberg',
      catalogUri: 'https://',
    });
    expect(
      bareCatalogIceberg.sections.find((s) => s.id === 'prerequisites')?.checklist?.[2],
    ).toMatchObject({
      code: undefined,
      status: 'optional',
    });

    const jsSchemeMssql = getConnectorSetupGuide({
      kind: 'mssql-bak',
      uri: 'javascript:alert(1)',
    });
    expect(
      jsSchemeMssql.sections.find((s) => s.id === 'prerequisites')?.checklist?.[1]?.status,
    ).toBe('unverified');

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

  it('updates prerequisites and permission snippets live when typing into source and sink forms', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'connections');
    await screen.findByText('clickhouse-lower-env');

    const sourcesSection = screen.getByRole('region', { name: /source connections/i });
    await user.click(within(sourcesSection).getByRole('button', { name: /add source/i }));

    const sourceForm = within(sourcesSection).getByRole('form', {
      name: /register source connection/i,
    });
    const sourceGuide = within(sourcesSection).getByRole('complementary', {
      name: /setup guide: sql server \(\.bak\)/i,
    });

    // Blank form has zero configured items
    expect(sourceGuide.querySelectorAll('[data-prerequisite-status="configured"]')).toHaveLength(0);

    // Entering GCS URI transitions Backup URI prerequisite to Provided and renders GCS IAM command
    const backupUriInput = within(sourceForm).getByLabelText(/backup uri/i);
    await user.type(backupUriInput, 'gs://my-bak-bucket/prod.bak');
    expect(sourceGuide.querySelectorAll('[data-prerequisite-status="configured"]')).toHaveLength(1);
    expect(within(sourceGuide).getByText('gs://my-bak-bucket/prod.bak')).toBeInTheDocument();
    expect(within(sourceGuide).getByText('Read-only GCS IAM command')).toBeInTheDocument();
    expect(sourceGuide).toHaveTextContent(
      'gcloud storage buckets add-iam-policy-binding gs://my-bak-bucket',
    );

    // Switching to local relative path hides S3/GCS snippets and shows filesystem guidance
    await user.clear(backupUriInput);
    await user.type(backupUriInput, 'sample.bak');
    expect(within(sourceGuide).queryByText(/IAM policy|IAM command/i)).not.toBeInTheDocument();
    expect(sourceGuide).toHaveTextContent(/local backup paths do not require cloud iam/i);

    await user.click(within(sourceForm).getByRole('button', { name: /^cancel$/i }));

    // Open Register Target Sink -> Apache Iceberg
    const sinksSection = screen.getByRole('region', { name: /target sinks/i });
    await user.click(within(sinksSection).getByRole('button', { name: /add sink/i }));
    const sinkForm = within(sinksSection).getByRole('form', { name: /register target sink/i });
    await user.selectOptions(within(sinkForm).getByLabelText(/sink engine/i), 'iceberg');

    const icebergGuide = within(sinksSection).getByRole('complementary', {
      name: /setup guide: apache iceberg/i,
    });
    expect(icebergGuide.querySelectorAll('[data-prerequisite-status="configured"]')).toHaveLength(
      0,
    );

    await user.type(
      within(sinkForm).getByLabelText(/object store url/i),
      'abfss://container@acct.dfs.core.windows.net/warehouse',
    );
    await user.type(within(sinkForm).getByLabelText(/namespace/i), 'claims_lake');

    expect(icebergGuide.querySelectorAll('[data-prerequisite-status="configured"]')).toHaveLength(
      2,
    );
    expect(
      within(icebergGuide).getByText('abfss://container@acct.dfs.core.windows.net/warehouse'),
    ).toBeInTheDocument();
    expect(within(icebergGuide).getByText('Azure ADLS warehouse RBAC command')).toBeInTheDocument();
    expect(icebergGuide).toHaveTextContent(
      '/storageAccounts/acct/blobServices/default/containers/container',
    );
  });
});
