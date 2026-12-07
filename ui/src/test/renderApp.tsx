import { render } from '@testing-library/react';
import { App } from '../App';
import type { ScreenId } from '../components/AppShell';
import { issueMockSession } from '../mocks/handlers';

/** Render the app signed in as one of the synthetic mock users (see `src/mocks/data.ts`). */
export function renderAppAs(username: string, initialScreen: ScreenId = 'connections') {
  const session = issueMockSession(username);
  return render(<App initialScreen={initialScreen} initialSession={session} />);
}
