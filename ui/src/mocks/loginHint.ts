/** Whether the MSW mock API is active (dev server without `VITE_USE_MOCKS=false`). */
export const MOCKS_ENABLED = import.meta.env.DEV && import.meta.env.VITE_USE_MOCKS !== 'false';

/**
 * Shown on the login screen only with the mock API. The demo accounts and their shared password
 * exist only in `src/mocks/data.ts`; a real server has its own users.
 */
export const MOCK_LOGIN_HINT: string | null =
  import.meta.env.DEV &&
  import.meta.env.VITE_USE_MOCKS !== 'false' &&
  import.meta.env.MODE !== 'test'
    ? 'Mock API: sign in as pat.viewer, alex.steward, morgan.approver, jordan.approver, ' +
      'riley.operator or casey.admin with password "demo-password".'
    : null;
