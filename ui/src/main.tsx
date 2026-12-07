import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { applyStoredTheme } from './context/ThemeContext';
import { MOCKS_ENABLED } from './mocks/loginHint';
import './index.css';

// Paint the stored theme before React renders, so a dark preference does not flash light.
applyStoredTheme();

async function enableMocking(): Promise<void> {
  if (!MOCKS_ENABLED) {
    return;
  }
  const { worker } = await import('./mocks/browser');
  await worker.start({
    onUnhandledRequest: 'bypass',
  });
}

void enableMocking().then(() => {
  const container = document.getElementById('root');
  if (!container) {
    throw new Error('Root element #root not found');
  }
  createRoot(container).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
});
