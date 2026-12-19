// Device → cloud Supabase client for push sync (Cloud Builder plan §6.2).
//
// Runs on the LOCAL device (BYH_PROFILE=local). The operator signs in with
// their cloud account; we keep the refresh token in SQLite (cloud_sync_account)
// and mint a fresh access token per push. RLS on the builder_* tables then
// scopes every upsert to that user — identical enforcement to the cloud editor.
//
// Only imported by /api/sync/* routes, which are gated to the local profile.

import { createClient } from '@supabase/supabase-js';
import { getAccount, saveAccount, clearAccount } from './state';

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
  const { url } = getCloudConfig();
  saveAccount({
    email: data.user?.email || email,
    url,
    refresh_token: data.session.refresh_token,
    access_token: data.session.access_token,
    expires_at: data.session.expires_at,
  });
  return { email: data.user?.email || email };
}

export function signOut() {
  clearAccount();
}

export function getStatus() {
  const acct = getAccount();
  return {
    configured: isConfigured(),
    connected: !!acct?.refresh_token,
    email: acct?.email || null,
  };
}

/**
 * Return an authenticated client (and the user's id/email) by refreshing the
 * stored session. refreshSession both validates and rotates the refresh token,
 * so this transparently handles expiry. Throws { status: 401 } when there is no
 * stored session or the refresh is rejected (e.g. password changed / revoked).
 */
export async function getAuthedClient() {
  const acct = getAccount();
  if (!acct?.refresh_token) {
    const e = new Error('Not connected to the cloud. Sign in first.');
    e.status = 401;
    throw e;
  }
  const sb = newClient();
  const { data, error } = await sb.auth.refreshSession({
    refresh_token: acct.refresh_token,
  });
  if (error || !data?.session) {
    const e = new Error('Cloud session expired. Sign in again.');
    e.status = 401;
    throw e;
  }
  // Do not restore a signed-out or replaced account after a slow refresh.
  if (getAccount()?.refresh_token !== acct.refresh_token) {
    throw Object.assign(new Error("Cloud session changed. Try again."), { status: 401 });
  }
  const { url } = getCloudConfig();
  saveAccount({
    email: data.user?.email || acct.email,
    url,
    refresh_token: data.session.refresh_token,
    access_token: data.session.access_token,
    expires_at: data.session.expires_at,
  });
  await sb.auth.setSession({
    access_token: data.session.access_token,
    refresh_token: data.session.refresh_token,
  });
  return { sb, userId: data.user?.id, email: data.user?.email || acct.email };
}

// Library requests are verified by the gateway. Reuse the current access
// token and coalesce concurrent refreshes during multi-item imports.
let pendingRefresh;
export async function libraryAccessToken() {
  const account = getAccount();
  if (!account?.refresh_token || account.url !== getCloudConfig().url) {
    throw Object.assign(new Error("Sign in under Settings → Cloud."), { status: 401 });
  }
  if (account.access_token && account.expires_at > Date.now() / 1000 + 60) return account.access_token;
  pendingRefresh ??= getAuthedClient().finally(() => { pendingRefresh = null; });
  await pendingRefresh;
  const next = getAccount();
  if (!next?.access_token || next.email !== account.email) {
    throw Object.assign(new Error("Sign in under Settings → Cloud."), { status: 401 });
  }
  return next.access_token;
}
