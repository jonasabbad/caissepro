// Imported first by index.ts: settings come from the host's environment variables (e.g. Hostinger), or from a
// server/.env file when there is one (local development).
// Hosts such as Hostinger write the variables to a .env file at the app root (the folder above server/).
for (const file of ['.env', '../.env']) {
  try {
    process.loadEnvFile(file);
  } catch {
    /* no such file: the environment variables are used as they are */
  }
}

// A value pasted with quotes or spaces around it ("file:/…") would not be recognised as a SQLite path.
if (process.env.DATABASE_URL) process.env.DATABASE_URL = process.env.DATABASE_URL.trim().replace(/^(['"])(.*)\1$/, '$2').trim();

/**
 * CP-38: the session secrets must be set everywhere except in tests; there is no fallback value any more.
 * Production also refuses a short or example value. Elsewhere a weak value only gets a warning, so a developer's
 * own machine keeps starting.
 */
export function secretProblems(env: Record<string, string | undefined>): string[] {
  if (env.NODE_ENV === 'test') return [];
  const out: string[] = [];
  for (const k of ['JWT_SECRET', 'JWT_REFRESH_SECRET']) {
    const v = env[k] ?? '';
    if (!v) out.push(`${k} must be set (a random value of at least 32 characters)`);
    else if (env.NODE_ENV === 'production' && (v.length < 32 || /change-me/i.test(v)))
      out.push(`${k} must be set to a random value of at least 32 characters (not the example value)`);
  }
  return out;
}

/** Weak but accepted outside production: worth a warning at start. */
export function secretWarnings(env: Record<string, string | undefined>): string[] {
  if (env.NODE_ENV === 'test' || env.NODE_ENV === 'production') return [];
  return ['JWT_SECRET', 'JWT_REFRESH_SECRET'].filter((k) => (env[k] ?? '').length > 0 && ((env[k] ?? '').length < 32 || /change-me/i.test(env[k] ?? ''))).map((k) => `${k} is weak: fine on this computer, never on a server`);
}

const problems = secretProblems(process.env);
if (problems.length) {
  for (const p of problems) console.error(p);
  process.exit(1);
}
for (const w of secretWarnings(process.env)) console.warn(w);
