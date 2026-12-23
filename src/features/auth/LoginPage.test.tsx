import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { LoginPage } from './LoginPage';
import * as ubus from '../../api/ubus';

const session: ubus.Session = { id: 'sid', username: 'netui', timeoutMs: 86_400_000, expiresAt: Date.now() + 86_400_000 };
const keep = () => screen.getByRole('checkbox', { name: /Keep me signed in/ }) as HTMLInputElement;

beforeEach(() => {
  localStorage.removeItem('netui.keepSignedIn');
  vi.restoreAllMocks();
});

describe('sign in', () => {
  it('signs out after 5 minutes away unless kept signed in', async () => {
    const login = vi.spyOn(ubus, 'login').mockResolvedValue(session);
    render(<LoginPage onLogin={vi.fn()} />);
    expect(keep().checked).toBe(false);
    fireEvent.input(screen.getByLabelText('Password'), { target: { value: 'pw' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign In' }));
    await waitFor(() => expect(login).toHaveBeenCalledWith('netui', 'pw', 300));
  });

  it('keeps the session for a day and remembers the tick for next time', async () => {
    const login = vi.spyOn(ubus, 'login').mockResolvedValue(session);
    const onLogin = vi.fn();
    const { unmount } = render(<LoginPage onLogin={onLogin} />);
    fireEvent.click(keep());
    fireEvent.input(screen.getByLabelText('Password'), { target: { value: 'pw' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign In' }));
    await waitFor(() => expect(onLogin).toHaveBeenCalledWith(session));
    expect(login).toHaveBeenCalledWith('netui', 'pw', 86_400);
    unmount();

    render(<LoginPage onLogin={onLogin} />);
    expect(keep().checked).toBe(true);
  });

  it('keeps the old choice when the sign-in fails', async () => {
    vi.spyOn(ubus, 'login').mockRejectedValue(new ubus.LoginError());
    render(<LoginPage onLogin={vi.fn()} />);
    fireEvent.click(keep());
    fireEvent.click(screen.getByRole('button', { name: 'Sign In' }));
    await screen.findByText('Invalid username or password');
    expect(ubus.getKeepSignedIn()).toBe(false);
  });
});
