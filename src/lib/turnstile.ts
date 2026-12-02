/**
 * Cloudflare Turnstile bot protection for the AI chat.
 *
 * The chat endpoint costs real money per request (paid LLM), so every
 * message must carry a fresh, single-use Turnstile token in the
 * `X-Turnstile-Token` header, which the backend verifies with Siteverify.
 *
 * - Disabled entirely when PUBLIC_TURNSTILE_SITE_KEY is unset (local dev):
 *   no script, no widget, no header.
 * - The script loads lazily on first chat interaction, not on page load.
 * - One widget is rendered with `execution: 'execute'` +
 *   `appearance: 'interaction-only'`, so it stays invisible unless Cloudflare
 *   decides a visitor must solve an interactive challenge.
 * - A challenge takes ~1.5-2s, so tokens are fetched ahead of time: one on
 *   first chat interaction (while the visitor types), and the next as soon as
 *   a message uses the current one. Sending a message normally finds a token
 *   already waiting. Each token is still used for exactly one message.
 * - An interactive challenge hit during a background prefetch stays hidden
 *   until the visitor sends a message, so nobody is interrupted mid-typing.
 *   It then shows centred over the chat panel, just above the message box.
 */

const SCRIPT_SRC = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';

/** Max wait for script load + non-interactive challenge. */
const TOKEN_TIMEOUT_MS = 10_000;

/** Extended wait once a visitor is shown an interactive challenge to solve. */
const INTERACTIVE_TIMEOUT_MS = 120_000;

/** Tokens expire after 300s; a prefetched one older than this is thrown away. */
const TOKEN_MAX_AGE_MS = 240_000;

const LOAD_FAILED_MESSAGE =
  "We couldn't load the security check needed to use the chat. If you use a content or script blocker, please allow challenges.cloudflare.com and try again.";
const VERIFICATION_FAILED_MESSAGE =
  "We couldn't verify your browser. Please refresh the page and try again.";
const TIMEOUT_MESSAGE =
  'The security check took too long to complete. Please try again.';

interface TurnstileRenderOptions {
  sitekey: string;
  execution?: 'render' | 'execute';
  appearance?: 'always' | 'execute' | 'interaction-only';
  size?: 'normal' | 'flexible' | 'compact';
  theme?: 'auto' | 'light' | 'dark';
  retry?: 'auto' | 'never';
  'refresh-expired'?: 'auto' | 'manual' | 'never';
  'response-field'?: boolean;
  callback?: (token: string) => void;
  'error-callback'?: (errorCode: string) => boolean | void;
  'expired-callback'?: () => void;
  'timeout-callback'?: () => void;
  'before-interactive-callback'?: () => void;
}

interface TurnstileApi {
  render(container: HTMLElement | string, options: TurnstileRenderOptions): string | undefined;
  execute(container: HTMLElement | string): void;
  reset(widgetId?: string): void;
  remove(widgetId?: string): void;
}

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

/** A Turnstile failure whose message is safe to show to the visitor. */
export class TurnstileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TurnstileError';
  }
}

interface Widget {
  api: TurnstileApi;
  id: string;
  container: HTMLDivElement;
  executed: boolean;
  /** Cloudflare wants the visitor to solve a visible challenge for the current token. */
  needsInteraction: boolean;
}

interface PendingRequest {
  resolve: (token: string) => void;
  reject: (error: Error) => void;
  onInteractive: () => void;
}

/** A token request running on the widget. `claimed` once a message is waiting on it. */
interface Inflight {
  promise: Promise<string>;
  claimed: boolean;
}

const siteKey = (import.meta.env.PUBLIC_TURNSTILE_SITE_KEY ?? '').trim();

let scriptPromise: Promise<TurnstileApi> | null = null;
let widget: Widget | null = null;
let pending: PendingRequest | null = null;
let inflight: Inflight | null = null;
let ready: { token: string; fetchedAt: number } | null = null;

/** Whether Turnstile is configured for this build. */
export function isTurnstileEnabled(): boolean {
  return siteKey !== '';
}

function loadScript(): Promise<TurnstileApi> {
  if (window.turnstile) return Promise.resolve(window.turnstile);
  if (scriptPromise) return scriptPromise;

  const script = document.createElement('script');
  scriptPromise = new Promise<TurnstileApi>((resolve, reject) => {
    script.src = SCRIPT_SRC;
    script.async = true;
    script.onload = () => {
      if (window.turnstile) resolve(window.turnstile);
      else reject(new Error('Turnstile script loaded without an API'));
    };
    script.onerror = () => reject(new Error('Turnstile script failed to load'));
    document.head.appendChild(script);
  }).catch((error: unknown) => {
    // Allow a later attempt (e.g. a blocker was disabled) to retry the load.
    scriptPromise = null;
    script.remove();
    throw error;
  });

  return scriptPromise;
}

function hideWidget(container: HTMLElement): void {
  // visibility (not display: none) keeps the iframe laid out and working.
  container.style.visibility = 'hidden';
}

/**
 * Show an interactive challenge, but only once a message is waiting on it.
 * Also restarts the interactive timeout, so a challenge that sat hidden
 * during a prefetch still gives the visitor the full time to solve it.
 */
function showChallengeIfWaiting(): void {
  if (!widget?.needsInteraction || !inflight?.claimed) return;
  widget.container.style.visibility = 'visible';
  pending?.onInteractive();
}

/** Hide a challenge nobody is waiting on any more (the visitor cancelled). */
function hideUnclaimedChallenge(): void {
  if (widget && !inflight?.claimed) hideWidget(widget.container);
}

/**
 * Return the rendered widget, (re)creating it if needed. Astro's view
 * transitions replace <body>, which detaches the container on navigation,
 * so a disconnected container means the widget must be rendered again.
 */
function getWidget(api: TurnstileApi): Widget {
  if (widget?.container.isConnected) return widget;

  if (widget) {
    try {
      api.remove(widget.id);
    } catch {
      // Widget already gone along with its DOM
    }
    widget = null;
  }

  const container = document.createElement('div');
  container.dataset.turnstile = 'chat';
  // Matches the chat panel's position and width (see ChatPanel.tsx), centred just
  // above its message box, and stacked above it (z-50). The challenge only shows
  // once a message is sent, so the panel is always open by then. The wrapper
  // ignores clicks so only the challenge itself blocks the panel underneath.
  container.className =
    'fixed right-0 bottom-24 z-[60] flex w-full justify-center sm:w-3/5 max-w-[700px] pointer-events-none [&>*]:pointer-events-auto';
  hideWidget(container);
  document.body.appendChild(container);

  const done = () => {
    if (widget) widget.needsInteraction = false;
    hideWidget(container);
  };

  const id = api.render(container, {
    sitekey: siteKey,
    execution: 'execute',
    appearance: 'interaction-only',
    theme: 'dark',
    retry: 'never',
    'refresh-expired': 'manual',
    'response-field': false,
    callback: (token) => {
      done();
      pending?.resolve(token);
    },
    'error-callback': () => {
      done();
      pending?.reject(new TurnstileError(VERIFICATION_FAILED_MESSAGE));
      // Returning true marks the error as handled by us.
      return true;
    },
    'timeout-callback': () => {
      done();
      pending?.reject(new TurnstileError(TIMEOUT_MESSAGE));
    },
    'before-interactive-callback': () => {
      if (widget) widget.needsInteraction = true;
      pending?.onInteractive();
      showChallengeIfWaiting();
    },
  });

  if (!id) {
    container.remove();
    throw new Error('Turnstile widget failed to render');
  }

  widget = { api, id, container, executed: false, needsInteraction: false };
  return widget;
}

/**
 * Warm up Turnstile and fetch a token in the background, so the visitor's
 * first message doesn't wait for a challenge. Call on chat interaction
 * (open, focus). Safe to call repeatedly; a no-op when Turnstile is disabled
 * or a fresh token is already waiting or on its way.
 */
export function preloadTurnstile(): void {
  if (!isTurnstileEnabled() || typeof window === 'undefined') return;
  prefetchToken();
}

function hasFreshToken(): boolean {
  return ready !== null && Date.now() - ready.fetchedAt < TOKEN_MAX_AGE_MS;
}

function prefetchToken(): void {
  if (hasFreshToken() || inflight) return;
  startRequest();
}

/**
 * Run the widget for one token. If no message claims it while it runs, the
 * token is kept as the ready token for the next message. Failures are left
 * for the next getTurnstileToken() call to retry and report.
 */
function startRequest(): Inflight {
  const entry: Inflight = { promise: executeWidget(), claimed: false };
  inflight = entry;
  entry.promise.then(
    (token) => {
      if (inflight === entry) inflight = null;
      if (!entry.claimed) ready = { token, fetchedAt: Date.now() };
    },
    () => {
      if (inflight === entry) inflight = null;
    },
  );
  return entry;
}

/**
 * Get a single-use Turnstile token for one chat message: the prefetched one
 * if it's still fresh, else the request already running, else a new one.
 * Then starts fetching the token for the following message.
 *
 * Resolves to null when Turnstile is disabled. Rejects with a TurnstileError
 * (user-facing message) if the script is blocked, the challenge fails or it
 * times out, and with an AbortError DOMException if `signal` aborts.
 */
export function getTurnstileToken(signal?: AbortSignal): Promise<string | null> {
  if (!isTurnstileEnabled()) return Promise.resolve(null);
  if (signal?.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'));

  if (hasFreshToken() && ready) {
    const { token } = ready;
    ready = null;
    prefetchToken();
    return Promise.resolve(token);
  }
  ready = null;

  const entry = inflight ?? startRequest();
  entry.claimed = true;
  showChallengeIfWaiting();

  return new Promise<string>((resolve, reject) => {
    const onAbort = () => {
      // Nobody is waiting any more: let the token serve the next message.
      entry.claimed = false;
      hideUnclaimedChallenge();
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    entry.promise.then(
      (token) => {
        signal?.removeEventListener('abort', onAbort);
        resolve(token);
        prefetchToken();
      },
      (error: unknown) => {
        signal?.removeEventListener('abort', onAbort);
        reject(error instanceof Error ? error : new TurnstileError(VERIFICATION_FAILED_MESSAGE));
      },
    );
  });
}

/** Reset and run the widget for one new token, with timeouts. */
function executeWidget(): Promise<string> {
  // Only one token request can be in flight on the single widget.
  pending?.reject(new TurnstileError(VERIFICATION_FAILED_MESSAGE));

  return new Promise<string>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout>;

    const settle = () => {
      clearTimeout(timer);
      if (pending === request) pending = null;
    };

    const request: PendingRequest = {
      resolve: (token) => {
        settle();
        resolve(token);
      },
      reject: (error) => {
        settle();
        reject(error);
      },
      onInteractive: () => {
        // A human now needs time to solve the challenge — don't cut them off.
        clearTimeout(timer);
        timer = setTimeout(onTimeout, INTERACTIVE_TIMEOUT_MS);
      },
    };

    function onTimeout() {
      request.reject(new TurnstileError(TIMEOUT_MESSAGE));
    }

    pending = request;
    timer = setTimeout(onTimeout, TOKEN_TIMEOUT_MS);

    loadScript()
      .then((api) => {
        if (pending !== request) return; // Already timed out

        const current = getWidget(api);
        // Tokens are single-use: clear the previous one before re-executing.
        if (current.executed) api.reset(current.id);
        current.executed = true;
        current.needsInteraction = false;
        api.execute(current.container);
      })
      .catch(() => {
        request.reject(new TurnstileError(LOAD_FAILED_MESSAGE));
      });
  });
}
