// Device → cloud Supabase client for push sync (Cloud Builder plan §6.2).
//
// Runs on the LOCAL device (BYH_PROFILE=local). The operator signs in with
// their cloud account; we keep the refresh token in SQLite (cloud_sync_account)
// and mint a fresh access token per push. RLS on the builder_* tables then
// scopes every upsert to that user — identical enforcement to the cloud editor.
//
// Used by the sync, library and helper routes in the local profile only.

import { createClient } from '@supabase/supabase-js';
import { getAccount, saveAccount, clearAccount } from '@/util/cloudSync/state';

// The device pushes to the same Supabase project the cloud editor uses.
//
// Production defaults are baked in so a stock desktop/Pi install can push with
// no configuration. Both values are PUBLIC: the cloud editor already ships
// them to every browser, and access is enforced by RLS on the signed-in
// user's JWT. (Never put the service-role / secret key here.)
//
// Env still wins, so a dev box can point at a staging project: dedicated
// CLOUD_SYNC_* first, then the NEXT_PUBLIC_* names the cloud build uses.
const DEFAULT_CLOUD_URL = 'https://asigtwbqjpocokmdokmv.supabase.co';
const DEFAULT_CLOUD_PUBLISHABLE_KEY = 'sb_publishable_-MTW6C-GF6Mp_vsDW15LpA_sZad7sak';

export function getCloudConfig() {
  const url =
    process.env.CLOUD_SYNC_SUPABASE_URL ||
    process.env.NEXT_PUBLIC_SUPABASE_URL ||
    DEFAULT_CLOUD_URL;
  const anonKey =
    process.env.CLOUD_SYNC_SUPABASE_ANON_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
    DEFAULT_CLOUD_PUBLISHABLE_KEY;
  return { url, anonKey };
}

export function isConfigured() {
  const { url, anonKey } = getCloudConfig();
  return !!(url && anonKey);
}

function newClient() {
  const { url, anonKey } = getCloudConfig();
  if (!url || !anonKey) {
    const e = new Error(
      'Cloud sync is not configured on this device (set CLOUD_SYNC_SUPABASE_URL and CLOUD_SYNC_SUPABASE_ANON_KEY).',
    );
    e.status = 503;
    throw e;
  }
  return createClient(url, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: (url, options) => fetch(url, {
      ...options, cache: 'no-store',
      ...(String(url).includes('/auth/v1/') && { signal: AbortSignal.timeout(10000) }),
    }) },
  });
}

/**
 * Sign in with email/password and persist the session. Returns { email }.
 */
export async function signIn(email, password) {
  const sb = newClient();
  const { data, error } = await sb.auth.signInWithPassword({ email, password });
  if (error || !data?.session) {
    const e = new Error(error?.message || 'Sign-in failed.');
    e.status = 401;
    throw e;
  }
  const account = remember(data, email);
  return { email: account.email };
}

// Next can bundle each API route separately. Share the in-flight rotation
// across status, push, library imports and helper polling on this device.
const pending = globalThis.byhCloudSync ??= {};

function oncePerSession(key, account, operation) {
  if (pending[key]?.token === account.refresh_token) return pending[key].promise;
  const promise = operation(account).finally(() => {
    if (pending[key]?.promise === promise) delete pending[key];
  });
  pending[key] = { token: account.refresh_token, promise };
  return promise;
}

function remember(data, email) {
  const { access_token, refresh_token, expires_at } = data.session;
  const account = {
    email: data.user?.email || email, url: getCloudConfig().url,
    access_token, refresh_token, expires_at,
  };
  saveAccount(account);
  return account;
}

export function signOut() {
  clearAccount();
}

function authError(status, message) {
  return Object.assign(new Error(message), { status });
}

function requireAccount() {
  const account = getAccount();
  if (!account?.refresh_token || account.url !== getCloudConfig().url) {
    throw authError(401, 'Sign in under Settings → Cloud.');
  }
  return account;
}

function stillCurrent(account) {
  return getAccount()?.refresh_token === account.refresh_token;
}

function rejected(error) {
  return [400, 401, 403].includes(error?.status);
}

function expired(account) {
  // Keep the email for a direct sign-in prompt across restarts. A late
  // rejection must never erase a new login or undo an explicit logout.
  if (stillCurrent(account)) saveAccount({ email: account.email, url: account.url });
  throw authError(401, 'Cloud session expired. Sign in again.');
}

function needsRefresh(account) {
  return !account.access_token || !(account.expires_at > Date.now() / 1000 + 60);
}

async function rotate(account) {
  const sb = newClient();
  const { data, error } = await sb.auth.refreshSession({ refresh_token: account.refresh_token });
  if (!stillCurrent(account)) throw authError(409, 'Cloud account changed. Try again.');
  if (rejected(error)) expired(account);
  if (error || !data?.user?.id || !data.session?.refresh_token || !data.session.access_token) {
    throw authError(503, 'Could not verify your cloud session. Check your connection and retry.');
  }
  // refreshSession also installs the session on this Supabase client for push.
  return { sb, userId: data.user.id, account: remember(data, account.email) };
}

function refresh(account) {
  return oncePerSession('refresh', account, rotate);
}

export async function getAuthedClient() {
  const { sb, userId, account } = await refresh(requireAccount());
  return { sb, userId, email: account.email };
}

async function verify(account) {
  if (!needsRefresh(account)) {
    const { data, error } = await newClient().auth.getUser(account.access_token);
    if (!stillCurrent(account)) return;
    if (!error && data?.user?.id) return;
    if (!rejected(error)) throw authError(503, 'Could not verify your cloud session.');
  }
  await refresh(account);
}

export async function getStatus() {
  const account = getAccount();
  const { url } = getCloudConfig();
  let unavailable = false;
  if (account?.refresh_token && account.url === url) {
    try {
      await oncePerSession('check', account, verify);
    } catch {
      // A timeout, rate limit or service outage says nothing about whether
      // the stored credentials are valid. Keep them for the next check.
      unavailable = stillCurrent(account);
    }
  }
  const current = getAccount();
  const reauth = !!current && (!current.refresh_token || current.url !== url);
  return {
    configured: isConfigured(), email: current?.email || null,
    connected: !!current && !reauth && !unavailable, reauth, unavailable,
  };
}

// Only authenticated organizer/library requests use this path. Retry a
// rejected cached token once, never a timeout or a failed guest password.
export async function withCloudAccess(send) {
  let account = requireAccount();
  const cached = !needsRefresh(account);
  if (!cached) account = (await refresh(account)).account;
  let response = await send(account.access_token);
  if (response.status === 401 && cached && stillCurrent(account)) {
    account = (await refresh(account)).account;
    response = await send(account.access_token);
  }
  if (response.status === 401) expired(account);
  return response;
}
