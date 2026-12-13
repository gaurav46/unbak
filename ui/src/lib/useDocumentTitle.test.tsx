import { render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { formatDocumentTitle, useDocumentTitle } from './useDocumentTitle';

function TitleHarness({ title }: { title: string | null | undefined }) {
  useDocumentTitle(title);
  return null;
}

describe('useDocumentTitle', () => {
  const initialTitle = 'Initial Console Title';

  beforeEach(() => {
    document.title = initialTitle;
  });

  afterEach(() => {
    document.title = initialTitle;
  });

  it('formats page titles with the unbak suffix', () => {
    expect(formatDocumentTitle('Sign in')).toBe('Sign in - unbak');
    expect(formatDocumentTitle('Catalog Explorer')).toBe('Catalog Explorer - unbak');
    expect(formatDocumentTitle('   ')).toBe('unbak');
  });

  it('updates document.title on mount and prop change, and restores previous title on unmount', () => {
    const { rerender, unmount } = render(<TitleHarness title="Sign in" />);
    expect(document.title).toBe('Sign in - unbak');

    rerender(<TitleHarness title="Catalog Explorer" />);
    expect(document.title).toBe('Catalog Explorer - unbak');

    unmount();
    expect(document.title).toBe(initialTitle);
  });

  it('leaves document.title unchanged when given null or undefined', () => {
    const { rerender } = render(<TitleHarness title={null} />);
    expect(document.title).toBe(initialTitle);

    rerender(<TitleHarness title={undefined} />);
    expect(document.title).toBe(initialTitle);
  });
});
