import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/preact';
import { Page } from './ui';

describe('Page', () => {
  it('names the page in the browser tab, and puts the plain name back when it goes', () => {
    const { rerender, unmount } = render(<Page title="Topology">x</Page>);
    expect(document.title).toBe('Topology · netui');
    rerender(<Page title="Client Devices">x</Page>);
    expect(document.title).toBe('Client Devices · netui');
    unmount();
    expect(document.title).toBe('netui');
  });
});
