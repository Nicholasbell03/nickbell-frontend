import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type TurnstileModule = typeof import('./turnstile');

interface FakeOptions {
  callback?: (token: string) => void;
  'before-interactive-callback'?: () => void;
}

/**
 * A stand-in for Cloudflare's widget: each execute() issues the next token
 * (`token-1`, `token-2`, ...) unless the test holds it back to stay "in flight"
 * or asks for an interactive challenge the "visitor" must solve first.
 */
function fakeTurnstile() {
  let options: FakeOptions = {};
  let issued = 0;
  const held: Array<() => void> = [];
  const state = { holdNext: false, interactiveNext: false };

  const api = {
    render: vi.fn((_container: unknown, renderOptions: FakeOptions) => {
      options = renderOptions;
      return 'widget-1';
    }),
    execute: vi.fn(() => {
      const issue = () => options.callback?.(`token-${++issued}`);
      if (state.interactiveNext) {
        // Cloudflare wants a human: the token only comes once it's "solved".
        state.interactiveNext = false;
        queueMicrotask(() => options['before-interactive-callback']?.());
        held.push(issue);
      } else if (state.holdNext) held.push(issue);
      else queueMicrotask(issue);
    }),
    reset: vi.fn(),
    remove: vi.fn(),
  };

  return { api, state, releaseHeld: () => held.splice(0).forEach((issue) => issue()) };
}

/** Let queued microtasks (token callbacks, promise chains) run. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('turnstile token prefetching', () => {
  let turnstile: TurnstileModule;
  let fake: ReturnType<typeof fakeTurnstile>;

  beforeEach(async () => {
    vi.resetModules();
    vi.stubEnv('PUBLIC_TURNSTILE_SITE_KEY', 'test-site-key');
    fake = fakeTurnstile();
    vi.stubGlobal('window', { turnstile: fake.api });
    vi.stubGlobal('document', {
      createElement: () => ({ dataset: {}, style: {}, isConnected: true, remove: vi.fn() }),
      body: { appendChild: vi.fn() },
    });
    turnstile = await import('./turnstile');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('has a token waiting when the first message is sent', async () => {
    turnstile.preloadTurnstile();
    await flush();
    expect(fake.api.execute).toHaveBeenCalledTimes(1);

    await expect(turnstile.getTurnstileToken()).resolves.toBe('token-1');
  });

  it('fetches the next token as soon as one is used, and never reuses a token', async () => {
    turnstile.preloadTurnstile();
    await flush();

    const first = await turnstile.getTurnstileToken();
    await flush();
    const second = await turnstile.getTurnstileToken();

    expect([first, second]).toEqual(['token-1', 'token-2']);
    // One prefetch up front, then one after each message.
    await flush();
    expect(fake.api.execute).toHaveBeenCalledTimes(3);
  });

  it('waits for a prefetch that is still running instead of starting another', async () => {
    fake.state.holdNext = true;
    turnstile.preloadTurnstile();
    await flush();

    const sending = turnstile.getTurnstileToken();
    fake.state.holdNext = false;
    fake.releaseHeld();

    await expect(sending).resolves.toBe('token-1');
    await flush();
    // The claimed token wasn't also kept for the next message.
    await expect(turnstile.getTurnstileToken()).resolves.toBe('token-2');
  });

  it('throws away a prefetched token once it is close to expiring', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    turnstile.preloadTurnstile();
    await flush();

    vi.setSystemTime(Date.now() + 241_000);

    await expect(turnstile.getTurnstileToken()).resolves.toBe('token-2');
  });

  it('keeps the token for the next message when the visitor cancels while waiting', async () => {
    fake.state.holdNext = true;
    const controller = new AbortController();
    const sending = turnstile.getTurnstileToken(controller.signal);

    controller.abort();
    await expect(sending).rejects.toMatchObject({ name: 'AbortError' });

    fake.state.holdNext = false;
    fake.releaseHeld();
    await flush();
    await expect(turnstile.getTurnstileToken()).resolves.toBe('token-1');
  });
});

describe('turnstile interactive challenges', () => {
  let turnstile: TurnstileModule;
  let fake: ReturnType<typeof fakeTurnstile>;
  let container: { style: { visibility?: string } };

  beforeEach(async () => {
    vi.resetModules();
    vi.stubEnv('PUBLIC_TURNSTILE_SITE_KEY', 'test-site-key');
    fake = fakeTurnstile();
    vi.stubGlobal('window', { turnstile: fake.api });
    vi.stubGlobal('document', {
      createElement: () => {
        container = { style: {} };
        return Object.assign(container, { dataset: {}, isConnected: true, remove: vi.fn() });
      },
      body: { appendChild: vi.fn() },
    });
    turnstile = await import('./turnstile');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('keeps a challenge hidden while the visitor types, and shows it once they send', async () => {
    fake.state.interactiveNext = true;
    turnstile.preloadTurnstile();
    await flush();
    expect(container.style.visibility).toBe('hidden');

    const sending = turnstile.getTurnstileToken();
    expect(container.style.visibility).toBe('visible');

    fake.releaseHeld(); // the visitor solves it
    await expect(sending).resolves.toBe('token-1');
    expect(container.style.visibility).toBe('hidden');
  });

  it('shows a challenge straight away when a message is already waiting', async () => {
    fake.state.interactiveNext = true;
    const sending = turnstile.getTurnstileToken();
    await flush();
    expect(container.style.visibility).toBe('visible');

    fake.releaseHeld();
    await expect(sending).resolves.toBe('token-1');
  });

  it('hides the challenge again if the visitor cancels the message', async () => {
    fake.state.interactiveNext = true;
    const controller = new AbortController();
    const sending = turnstile.getTurnstileToken(controller.signal);
    await flush();
    expect(container.style.visibility).toBe('visible');

    controller.abort();
    await expect(sending).rejects.toMatchObject({ name: 'AbortError' });
    expect(container.style.visibility).toBe('hidden');
  });
});
