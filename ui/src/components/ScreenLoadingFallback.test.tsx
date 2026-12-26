import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ScreenLoadingFallback } from './ScreenLoadingFallback';

describe('ScreenLoadingFallback', () => {
  it('renders a structured screen skeleton with role="status" and screen-specific label', () => {
    render(<ScreenLoadingFallback screen="pipelines" />);

    const shell = screen.getByTestId('screen-loading-skeleton');
    expect(shell).toHaveClass('min-h-[65vh]');
    expect(shell.querySelector('[aria-hidden="true"]')).toBeInTheDocument();

    const status = screen.getByRole('status');
    expect(status).toHaveAttribute('aria-live', 'polite');
    expect(status).toHaveTextContent('Loading Pipelines & Runs…');
  });

  it('falls back to generic accessible loading label when screen is omitted', () => {
    render(<ScreenLoadingFallback />);

    expect(screen.getByTestId('screen-loading-skeleton')).toHaveClass('min-h-[65vh]');
    const status = screen.getByRole('status');
    expect(status).toHaveAttribute('aria-live', 'polite');
    expect(status).toHaveTextContent('Loading screen…');
  });
});
