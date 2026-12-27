// Signing in to an AI provider: an account is the provider, its key and (for proxies and local servers) a base URL,
// checked by listing the account's models before it's kept. Keys stay in this browser: in localStorage when the user
// asks to stay signed in, otherwise in sessionStorage (gone when the tab closes). OpenRouter also has a real sign-in
// (OAuth with PKCE), which hands back a key for this app without copying one.
import { adapterFor, provider, PROVIDERS, type ProviderId } from '../../agent/llm/providers';
import { LLMError, fetchImpl, type Effort, type ModelInfo } from '../../agent/llm/llm';
import type { SpendingLimits } from './budget';

export interface Account {
  provider: ProviderId;
  key: string;
  /** Empty: the provider's own. */
  baseUrl: string;
  /** Kept in localStorage (else sessionStorage). */
  remember: boolean;
}

export interface AssistantSettings {
  /** The account in use. */
  provider: ProviderId | null;
  /** The model picked for each provider. */
  models: Partial<Record<ProviderId, string>>;
  effort: Effort | 'default';
  /** Ask before deleting objects or scripts. */
  confirmDeletes: boolean;
  /** Spending limits, in dollars (budget.ts). */
  limits: SpendingLimits;
  /** Prices the user gave for models without a known one, per million tokens, by `<provider>/<model>`. */
  prices: Record<string, { input: number; output: number }>;
}

const ACCOUNTS_KEY = 'messier.assistant.accounts';
const SETTINGS_KEY = 'messier.assistant';
const DEFAULT_SETTINGS: AssistantSettings = { provider: null, models: {}, effort: 'default', confirmDeletes: true, limits: { message: 0, month: 0 }, prices: {} };

type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function storage(kind: 'local' | 'session'): Store | null {
  try {
    return kind === 'local' ? localStorage : sessionStorage;
  } catch {
    return null; // storage disabled
  }
}

function readJSON(store: Store | null, key: string): unknown {
  try {
    const raw = store?.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function writeJSON(store: Store | null, key: string, value: unknown): void {
  try {
    store?.setItem(key, JSON.stringify(value));
  } catch {
    // Full or disabled: the account lasts until reload.
  }
}

const isProvider = (v: unknown): v is ProviderId => PROVIDERS.some((p) => p.id === v);

/** The saved accounts, both kept and session-only ones, by provider (a session account wins). */
export function loadAccounts(): Partial<Record<ProviderId, Account>> {
  const out: Partial<Record<ProviderId, Account>> = {};
  for (const [kind, remember] of [['local', true], ['session', false]] as const) {
    const list = readJSON(storage(kind), ACCOUNTS_KEY);
    if (!Array.isArray(list)) continue;
    for (const a of list) {
      if (!a || typeof a !== 'object' || !isProvider(a.provider) || typeof a.key !== 'string') continue;
      out[a.provider as ProviderId] = { provider: a.provider, key: a.key, baseUrl: typeof a.baseUrl === 'string' ? a.baseUrl : '', remember };
    }
  }
  return out;
}

/** Keeps an account (replacing the provider's earlier one, wherever it was kept). */
export function saveAccount(account: Account): void {
  removeAccount(account.provider);
  const store = storage(account.remember ? 'local' : 'session');
  const list = readJSON(store, ACCOUNTS_KEY);
  const next = (Array.isArray(list) ? list : []).filter((a) => a?.provider !== account.provider);
  next.push({ provider: account.provider, key: account.key, baseUrl: account.baseUrl });
  writeJSON(store, ACCOUNTS_KEY, next);
}

/** Signs out of a provider: its key is forgotten in both places. */
export function removeAccount(id: ProviderId): void {
  for (const kind of ['local', 'session'] as const) {
    const store = storage(kind);
    const list = readJSON(store, ACCOUNTS_KEY);
    if (!Array.isArray(list)) continue;
    const next = list.filter((a) => a?.provider !== id);
    if (next.length) writeJSON(store, ACCOUNTS_KEY, next);
    else
      try {
        store?.removeItem(ACCOUNTS_KEY);
      } catch {
        // Disabled storage.
      }
  }
}

export function loadSettings(): AssistantSettings {
  const raw = readJSON(storage('local'), SETTINGS_KEY);
  const s: AssistantSettings = { ...DEFAULT_SETTINGS, models: {}, limits: { message: 0, month: 0 }, prices: {} };
  if (!raw || typeof raw !== 'object') return s;
  const r = raw as Record<string, unknown>;
  if (isProvider(r.provider)) s.provider = r.provider;
  if (r.models && typeof r.models === 'object') {
    for (const [k, v] of Object.entries(r.models)) if (isProvider(k) && typeof v === 'string') s.models[k] = v;
  }
  if (r.effort === 'low' || r.effort === 'medium' || r.effort === 'high') s.effort = r.effort;
  if (typeof r.confirmDeletes === 'boolean') s.confirmDeletes = r.confirmDeletes;
  const amount = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
  if (r.limits && typeof r.limits === 'object') {
    const l = r.limits as Record<string, unknown>;
    s.limits = { message: amount(l.message), month: amount(l.month) };
  }
  if (r.prices && typeof r.prices === 'object') {
    for (const [k, v] of Object.entries(r.prices as Record<string, Record<string, unknown> | null>)) {
      if (v && typeof v === 'object') s.prices[k] = { input: amount(v.input), output: amount(v.output) };
    }
  }
  return s;
}

export function saveSettings(s: AssistantSettings): void {
  writeJSON(storage('local'), SETTINGS_KEY, s);
}

/** Checks an account by listing its models (fails with an LLMError when the key or URL is wrong). */
export async function verifyAccount(account: Account, signal?: AbortSignal): Promise<ModelInfo[]> {
  const p = provider(account.provider);
  if (p.auth === 'key' && !account.key.trim()) throw new LLMError(`Enter your ${p.label} API key`, 'auth');
  const models = await adapterFor(account.provider, account.key.trim(), account.baseUrl).models(signal);
  if (!models.length) throw new LLMError(`${p.label} lists no models this assistant can use (it needs models that call tools)`, 'other');
  return models;
}

/** A key shown without giving it away: `sk-ant-…3f9a`. */
export function maskKey(key: string): string {
  if (!key) return 'no key';
  return key.length <= 12 ? '…' : `${key.slice(0, Math.min(8, key.indexOf('-', 4) + 1 || 6))}…${key.slice(-4)}`;
}

// ---- OpenRouter sign-in (OAuth with PKCE)

/** The page the sign-in comes back to (public/oauth-callback.html), next to the editor. */
export function callbackURL(): string {
  return new URL(`${import.meta.env.BASE_URL}oauth-callback.html`, location.origin).href;
}

/** OpenRouter only sends people back to https pages, or to localhost on any port. */
export function canUseCallback(url = location.href): boolean {
  const u = new URL(url);
  return u.protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
}

const base64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export function randomToken(bytes = 32): string {
  return base64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

/** S256: base64url(SHA-256(verifier)), no padding. */
export async function codeChallenge(verifier: string): Promise<string> {
  return base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
}

export interface OAuthStart {
  /** The page to open: OpenRouter's consent page. */
  url: string;
  verifier: string;
  state: string;
  /** Whether it sends the user back here; otherwise it shows a code to paste. */
  callback: boolean;
}

/** Starts OpenRouter's sign-in. Its page sits next to the API (https://openrouter.ai/auth for …/api/v1). */
export async function startOpenRouterSignIn(baseUrl = provider('openrouter').baseUrl): Promise<OAuthStart> {
  const verifier = randomToken(32);
  const state = randomToken(16);
  const callback = canUseCallback();
  const params = new URLSearchParams({
    ...(callback ? { callback_url: callbackURL() } : {}),
    code_challenge: await codeChallenge(verifier),
    code_challenge_method: 'S256',
    key_label: 'Messier',
    ...(callback ? { state } : {}),
  });
  const page = new URL('../../auth', `${baseUrl.replace(/\/+$/, '')}/`);
  return { url: `${page.href}?${params}`, verifier, state, callback };
}

/** Trades the code from the sign-in for a key. */
export async function exchangeOpenRouterCode(code: string, verifier: string, baseUrl = provider('openrouter').baseUrl): Promise<string> {
  let res: Response;
  try {
    res = await fetchImpl(`${baseUrl.replace(/\/+$/, '')}/auth/keys`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: code.trim(), code_verifier: verifier, code_challenge_method: 'S256' }),
    });
  } catch (err) {
    throw new LLMError(`Couldn't reach OpenRouter (${(err as Error).message})`, 'network');
  }
  const json = (await res.json().catch(() => ({}))) as { key?: unknown; error?: { message?: string } };
  if (!res.ok || typeof json.key !== 'string') {
    throw new LLMError(`OpenRouter didn't accept the sign-in${json.error?.message ? `: ${json.error.message}` : ` (HTTP ${res.status})`}`, 'auth', res.status);
  }
  return json.key;
}

/** What the callback page reports, through a BroadcastChannel (and a storage event where that's missing). */
export interface OAuthReply {
  code: string | null;
  state: string | null;
  error: string | null;
}

export const OAUTH_CHANNEL = 'messier-oauth';
export const OAUTH_STORAGE_KEY = 'messier.oauth';

/** Waits for the callback page to report back; `cancel` stops waiting. */
export function waitForOAuthReply(state: string, signal: AbortSignal): Promise<OAuthReply> {
  return new Promise((resolve, reject) => {
    const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel(OAUTH_CHANNEL) : null;
    const done = () => {
      channel?.close();
      window.removeEventListener('storage', onStorage);
      signal.removeEventListener('abort', onAbort);
    };
    const accept = (data: unknown) => {
      if (!data || typeof data !== 'object') return;
      const r = data as Record<string, unknown>;
      if (r.type !== 'messier-oauth' || r.state !== state) return;
      done();
      resolve({ code: typeof r.code === 'string' ? r.code : null, state: r.state as string, error: typeof r.error === 'string' ? r.error : null });
    };
    const onStorage = (e: StorageEvent) => {
      if (e.key !== OAUTH_STORAGE_KEY || !e.newValue) return;
      try {
        accept(JSON.parse(e.newValue));
      } catch {
        // Not ours.
      }
    };
    const onAbort = () => {
      done();
      reject(new LLMError('Sign-in cancelled', 'aborted'));
    };
    if (channel) channel.onmessage = (e) => accept(e.data);
    window.addEventListener('storage', onStorage);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
