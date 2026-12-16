/**
 * CP-39: the demo set-up (prisma/seed.ts) writes a known account. It runs only on a developer's machine: never with
 * NODE_ENV=production, and only when asked on purpose (--demo, or ALLOW_DEMO_SEED=1). (A "local database only" rule would not
 * help: the live database is also reached at 127.0.0.1.) Returns why it must not run, or null.
 */
export function demoSeedProblem(env: Record<string, string | undefined>, argv: string[] = []): string | null {
  if (env.NODE_ENV === 'production') return 'The demo set-up never runs in production (NODE_ENV=production).';
  if (env.ALLOW_DEMO_SEED !== '1' && !argv.includes('--demo')) return 'The demo set-up creates a demo account: run it with ALLOW_DEMO_SEED=1, on your own computer only.';
  return null;
}
