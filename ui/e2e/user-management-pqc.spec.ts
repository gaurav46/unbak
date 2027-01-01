import { expect, test, type Page } from '@playwright/test';

const PASSWORD = 'demo-password';

async function signIn(page: Page, username: string, password = PASSWORD) {
  await page.goto('/');
  await expect(page.getByText(/encrypted sign-in active/i)).toBeVisible();
  await page.getByLabel('Username').fill(username);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: /^sign in$/i }).click();
  await expect(page.getByRole('region', { name: /signed-in user/i })).toContainText(username);
}

test.describe('Admin User, Role & Permission Management with End-to-End NIST PQC', () => {
  test('Admin creates custom role, provisions user via ML-KEM-768, verifies permissions end-to-end, rotates PQC keys, and verifies ML-DSA-65 audit signatures client-side', async ({
    page,
  }) => {
    // Capture login & user-creation HTTP request payloads to verify ZERO plaintext passwords leave the browser!
    const interceptedBodies: { url: string; body: Record<string, unknown> }[] = [];
    page.on('request', (req) => {
      const url = req.url();
      if (
        req.method() === 'POST' &&
        (url.endsWith('/api/auth/login') ||
          url.endsWith('/api/users') ||
          url.endsWith('/reset-password'))
      ) {
        const raw = req.postData();
        if (raw) {
          try {
            interceptedBodies.push({ url, body: JSON.parse(raw) as Record<string, unknown> });
          } catch {
            // ignore non-JSON
          }
        }
      }
    });

    await signIn(page, 'casey.admin');

    // Confirm login request sent an ML-KEM-768+AES-256-GCM envelope with zero plaintext password and a single-use challenge.
    const loginCall = interceptedBodies.find((c) => c.url.endsWith('/api/auth/login'));
    expect(loginCall).toBeDefined();
    expect(loginCall!.body.password).toBeUndefined();
    const loginEnv = loginCall!.body.pqc_encrypted_password as
      { algorithm?: string; challenge?: string } | undefined;
    expect(loginEnv?.algorithm).toBe('ML-KEM-768+AES-256-GCM');
    expect(loginEnv?.challenge).toMatch(/^[A-Za-z0-9_-]{32,}$/);

    // Open Users & Access screen (no cryptography banner here).
    await page.getByRole('link', { name: /users & access/i }).click();
    await expect(page.getByRole('heading', { name: 'Users & Access', level: 1 })).toBeVisible();
    await expect(page.getByText(/end-to-end nist post-quantum cryptography active/i)).toHaveCount(
      0,
    );

    // 1. Create custom role `compliance_auditor` in Roles & Permissions tab.
    await page.getByRole('tab', { name: /roles & permissions/i }).click();
    await page.getByRole('button', { name: /new custom role/i }).click();
    const roleForm = page.getByRole('form', { name: /create custom role/i });
    await roleForm.getByLabel(/role slug/i).fill('compliance_auditor');
    await roleForm.getByLabel(/display name/i).fill('Compliance Auditor');
    await roleForm
      .getByLabel(/description/i)
      .fill('Read-only governance auditor with PQC audit log verification');
    await roleForm.getByLabel(/read & verify audit log/i).check();
    await roleForm.getByRole('button', { name: /^create role$/i }).click();
    await expect(page.getByText(/created custom role "compliance auditor"/i)).toBeVisible();

    // 2. Create user `taylor.auditor` via ML-KEM-768 assigned to `compliance_auditor` + explicit override.
    await page.getByRole('tab', { name: /^users$/i }).click();
    await page.getByRole('button', { name: /create manually/i }).click();
    const userForm = page.getByRole('form', { name: /create user/i });
    await userForm.getByLabel(/^username$/i).fill('taylor.auditor');
    await userForm.getByLabel(/display name/i).fill('Taylor Auditor');
    await userForm.getByLabel(/initial password/i).fill('synthetic-e2e-pqc-99');

    // Uncheck Viewer, assign custom Compliance Auditor role.
    await userForm.getByLabel(/^viewer$/i).uncheck();
    await userForm.getByLabel(/compliance auditor/i).check();
    await userForm.getByRole('button', { name: /^create user$/i }).click();
    await expect(page.getByText(/created user taylor\.auditor\./i)).toBeVisible();

    // Verify zero plaintext password and single-use challenge in POST /api/users payload!
    const createCall = interceptedBodies.find((c) => c.url.endsWith('/api/users'));
    expect(createCall).toBeDefined();
    expect(createCall!.body.password).toBeUndefined();
    const createEnv = createCall!.body.pqc_encrypted_password as
      { algorithm?: string; challenge?: string } | undefined;
    expect(createEnv?.algorithm).toBe('ML-KEM-768+AES-256-GCM');
    expect(createEnv?.challenge).toMatch(/^[A-Za-z0-9_-]{32,}$/);
    expect(createEnv?.challenge).not.toBe(loginEnv?.challenge);

    // 3. Open Keys & Secrets -> Post-Quantum Keys to rotate ML-KEM-768 & ML-DSA-65 keys, then verify all audit signatures client-side on Audit Log!
    await page.getByRole('link', { name: /keys & secrets/i }).click();
    await expect(page.getByRole('heading', { name: 'Keys & Secrets', level: 1 })).toBeVisible();
    await page.getByRole('tab', { name: /^post-quantum keys$/i }).click();
    await expect(page.getByText(/end-to-end nist post-quantum cryptography active/i)).toBeVisible();
    const activeKeys = page.getByRole('region', { name: /active post-quantum keys/i });
    await expect(activeKeys.getByText('pqc-kem-v1', { exact: true })).toBeVisible();

    const rotateForm = page.getByRole('form', { name: /rotate post-quantum keys/i });
    await rotateForm.getByLabel(/rotation justification/i).fill('E2E post-quantum rotation test');
    await rotateForm.getByRole('button', { name: /rotate pqc keys/i }).click();
    const confirmDialog = page.getByRole('dialog', {
      name: /confirm global post-quantum key rotation/i,
    });
    await expect(confirmDialog).toBeVisible();
    await confirmDialog.getByRole('button', { name: /confirm pqc rotation/i }).click();
    await expect(page.getByText(/rotated pqc keys cleanly/i)).toBeVisible();
    await expect(activeKeys.getByText('pqc-kem-v2', { exact: true })).toBeVisible();
    await expect(activeKeys.getByText('pqc-audit-v2', { exact: true })).toBeVisible();

    await page.getByRole('link', { name: /audit log/i }).click();
    await expect(page.getByRole('heading', { name: 'Audit Log', level: 1 })).toBeVisible();
    await page
      .getByRole('button', { name: /verify ml-dsa-65 signatures \(client-side\)/i })
      .click();
    await expect(page.getByText(/audit signatures verified locally in browser/i)).toBeVisible();

    // 4. Sign out and sign in as the newly provisioned custom-role user `taylor.auditor` (using rotated ML-KEM-768 v2!).
    await page
      .getByRole('region', { name: /signed-in user/i })
      .getByRole('button', { name: /account menu$/i })
      .click();
    await page
      .getByRole('menu', { name: /^account menu$/i })
      .getByRole('menuitem', { name: /sign out/i })
      .click();
    await page.getByRole('button', { name: /security details/i }).click();
    await expect(page.getByText('pqc-kem-v2')).toBeVisible();
    await page.getByLabel('Username').fill('taylor.auditor');
    await page.getByLabel('Password').fill('synthetic-e2e-pqc-99');
    await page.getByRole('button', { name: /^sign in$/i }).click();
    await expect(page.getByRole('region', { name: /signed-in user/i })).toContainText(
      'taylor.auditor',
    );
    await page
      .getByRole('region', { name: /signed-in user/i })
      .getByRole('button', { name: /account menu$/i })
      .click();
    await expect(
      page.getByRole('region', { name: /signed-in user/i }).getByRole('list', { name: 'Roles' }),
    ).toContainText('Compliance Auditor');
    await page.keyboard.press('Escape');
    await expect(page.getByRole('heading', { name: 'Catalog Explorer', level: 1 })).toBeVisible();

    // Verify `taylor.auditor` sees the permission gate on Users & Access (without crypto banner),
    // and can verify the audit log on Security & Audit (audit:read).
    await page.getByRole('link', { name: /users & access/i }).click();
    await expect(
      page.getByRole('heading', { name: /platform administrator access required/i }),
    ).toBeVisible();
    await expect(page.getByText(/end-to-end nist post-quantum cryptography active/i)).toHaveCount(
      0,
    );
    await expect(page.getByRole('tab', { name: /^users$/i })).toHaveCount(0);
    await expect(page.getByRole('tab', { name: /roles & permissions/i })).toHaveCount(0);

    await page.getByRole('link', { name: /audit log/i }).click();
    await expect(
      page.getByRole('region', { name: /post-quantum signed audit log/i }),
    ).toBeVisible();
    await expect(page.getByRole('form', { name: /rotate post-quantum keys/i })).toHaveCount(0);
  });

  test('Non-admin Viewer cannot access Users & Access admin mutations', async ({ page }) => {
    await signIn(page, 'pat.viewer');
    await page.getByRole('link', { name: /users & access/i }).click();
    await expect(
      page.getByRole('heading', { name: /platform administrator access required/i }),
    ).toBeVisible();
    await expect(page.getByText(/end-to-end nist post-quantum cryptography active/i)).toHaveCount(
      0,
    );
    await expect(page.getByRole('list', { name: /your workspace permissions/i })).toContainText(
      'catalog:read',
    );
    await expect(page.getByRole('tab', { name: /^users$/i })).toHaveCount(0);
  });

  for (const entryCount of [100, 500] as const) {
    test(`Client-side ML-DSA-65 verification of ${entryCount} audit entries runs off main thread with zero >50ms long tasks`, async ({
      page,
    }) => {
      await signIn(page, 'casey.admin');

      await page.evaluate((count) => {
        const origFetch = window.fetch.bind(window);
        window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
          const url =
            typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          const method = (
            init?.method ?? (input instanceof Request ? input.method : 'GET')
          ).toUpperCase();
          const res = await origFetch(input, init);
          const pathname = new URL(url, window.location.origin).pathname;
          if (method === 'GET' && pathname.endsWith('/api/audit')) {
            const json = (await res.clone().json()) as {
              entries: Array<Record<string, unknown>>;
              chain_valid: boolean;
              pqc_verified: boolean;
              total?: number;
              limit?: number;
              offset?: number;
              has_more?: boolean;
            };
            const template = json.entries[0];
            if (template) {
              const expanded = Array.from({ length: count }, (_, idx) => ({
                ...template,
                id: `bench-audit-${idx + 1}`,
                seq: idx + 1,
              }));
              return new Response(
                JSON.stringify({
                  ...json,
                  entries: expanded,
                  total: count,
                  limit: count,
                  offset: 0,
                  has_more: false,
                }),
                {
                  status: res.status,
                  statusText: res.statusText,
                  headers: { 'Content-Type': 'application/json' },
                },
              );
            }
          }
          return res;
        };
      }, entryCount);

      await page.getByRole('link', { name: /audit log/i }).click();
      await expect(page.getByText(`${entryCount} entries`)).toBeVisible();

      // Let initial render settle before observing main-thread long tasks.
      await page.evaluate(
        () =>
          new Promise<void>((resolve) => {
            requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
          }),
      );

      await page.evaluate(() => {
        const w = window as unknown as {
          __pqcLongTasks?: number[];
          __pqcLongTaskObserver?: PerformanceObserver;
        };
        w.__pqcLongTasks = [];
        const observer = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            w.__pqcLongTasks?.push(entry.duration);
          }
        });
        observer.observe({ type: 'longtask', buffered: false });
        w.__pqcLongTaskObserver = observer;
      });

      const verifyBtn = page.getByRole('button', {
        name: /verify ml-dsa-65 signatures \(client-side\)/i,
      });
      await verifyBtn.click();

      const statusBanner = page.getByText(/audit signatures verified locally in browser/i);
      await expect(statusBanner).toBeVisible({ timeout: 30_000 });
      await expect(page.getByText(`${entryCount}/${entryCount}`)).toBeVisible();
      await expect(verifyBtn).toBeEnabled();

      const longTasks = await page.evaluate(() => {
        const w = window as unknown as {
          __pqcLongTasks?: number[];
          __pqcLongTaskObserver?: PerformanceObserver;
        };
        w.__pqcLongTaskObserver?.disconnect();
        return w.__pqcLongTasks ?? [];
      });

      const blockingTasks = longTasks.filter((duration) => duration > 50);
      expect(
        blockingTasks,
        `Expected zero main-thread long tasks > 50ms during ${entryCount}-entry verification, got: ${JSON.stringify(blockingTasks)}`,
      ).toEqual([]);
    });
  }
});
