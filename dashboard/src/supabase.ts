/** Singleton Supabase client + dashboard-level config read from Vite env vars. */
import { PostgrestClient } from '@supabase/postgrest-js';
import { RealtimeClient, type RealtimeChannel } from '@supabase/realtime-js';

const url = import.meta.env.VITE_SUPABASE_URL;
const anonKey = import.meta.env.VITE_SUPABASE_ANON_KEY;

/**
 * The dashboard reads a live Supabase backend only when VITE_GUARDIAN_LIVE is
 * "true" and both Supabase variables are set. Otherwise `supabase` is null and
 * the app renders the recorded run in `data/recorded-run.json`. The hosted
 * build reads all three from the committed `.env.production`.
 */
export const LIVE_BACKEND = import.meta.env.VITE_GUARDIAN_LIVE === 'true' && !!url && !!anonKey;

/**
 * Only the two parts of supabase-js the dashboard uses (PostgREST reads and
 * Realtime), so visitors do not download auth, storage and functions. URLs,
 * headers and the Realtime access token mirror what supabase-js sends.
 */
function createReadClient() {
  const base = url.endsWith('/') ? url : `${url}/`;
  const rest = new PostgrestClient(new URL('rest/v1', base).href, {
    schema: 'public',
    headers: { apikey: anonKey, Authorization: `Bearer ${anonKey}` },
  });
  const realtime = new RealtimeClient(new URL('realtime/v1', base).href.replace(/^http/, 'ws'), {
    params: { apikey: anonKey },
    accessToken: () => Promise.resolve(anonKey),
  });
  return {
    from: (table: string) => rest.from(table),
    channel: (name: string) => realtime.channel(name),
    removeChannel: (channel: RealtimeChannel) => realtime.removeChannel(channel),
  };
}

export const supabase = LIVE_BACKEND ? createReadClient() : null;

/**
 * The monitored vault address, surfaced in the header and used to scope the
 * Supabase queries. Pinned to the committed demo vault (source of truth:
 * demo/addresses.json) rather than a Vercel env var, so the hosted dashboard
 * tracks redeploys via a normal git push to main — no Vercel env change needed.
 * Self-hosting a different vault: change this constant.
 */
export const VAULT_ADDRESS = '0xfF9D77D1EC64C212D0552aEf587fa12125f803AF';
