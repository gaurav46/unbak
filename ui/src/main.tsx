import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { ErrorBoundary } from './components/ErrorBoundary';
import { applyStoredTheme } from './context/ThemeContext';
import './index.css';

// Paint the stored theme before React renders, so a dark preference does not flash light.
applyStoredTheme();

async function enableMocking(): Promise<void> {
  if (import.meta.env.DEV && import.meta.env.VITE_USE_MOCKS !== 'false') {
    const { worker } = await import('./mocks/browser');
    await worker.start({
      onUnhandledFrame: 'bypass',
    });
  }
}

void enableMocking().then(() => {
  const container = document.getElementById('root');
  if (!container) {
    throw new Error('Root element #root not found');
  }
  createRoot(container).render(
    <StrictMode>
      <ErrorBoundary
        fullScreen
        showReload
        title="The unbak console ran into an unexpected error."
        description="Try recovering the console below. If the problem persists, reload the page to start a fresh session."
      >
        <App />
      </ErrorBoundary>
    </StrictMode>,
  );
});
