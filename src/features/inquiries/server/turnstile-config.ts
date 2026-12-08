import "server-only";

// Read on each request. NEXT_PUBLIC_ remains supported for existing hosts, but
// the client never imports this helper or relies on build-time substitution.
export function readTurnstileSiteKey(env: NodeJS.ProcessEnv = process.env): string | null {
  return env.TURNSTILE_SITE_KEY?.trim() || env.NEXT_PUBLIC_TURNSTILE_SITE_KEY?.trim() || null;
}
