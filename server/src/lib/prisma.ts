import { PrismaClient, Prisma } from '@prisma/client';

// PRISMA_LOG_SLOW_MS=200 logs every database query slower than 200 ms (with its duration), to find slow screens.
const slowMs = Number(process.env.PRISMA_LOG_SLOW_MS) || 0;

export const prisma = slowMs
  ? (() => {
      const client = new PrismaClient({ log: [{ emit: 'event', level: 'query' }] });
      client.$on('query', (e) => {
        if (e.duration >= slowMs) console.warn(`[slow query ${e.duration} ms] ${e.query.slice(0, 400)}`);
      });
      return client;
    })()
  : new PrismaClient();
export { Prisma };

export type Tx = Prisma.TransactionClient;

/** The database stopped this transaction because another one touched the same rows: nothing of it was kept. */
export function isWriteConflict(e: unknown) {
  if (!(e instanceof Prisma.PrismaClientKnownRequestError || e instanceof Prisma.PrismaClientUnknownRequestError)) return false;
  // 1020: row changed since it was read (innodb_snapshot_isolation); 1213: deadlock (P2034 in Prisma).
  const { code, meta } = e as { code?: string; meta?: unknown };
  return code === 'P2034' || /Record has changed since last read|Deadlock found|\b(?:1020|1213)\b/.test(`${e.message} ${JSON.stringify(meta ?? '')}`);
}

/**
 * Runs a transaction, again from the start when the database stopped it for a conflict with another one (nothing was
 * kept, so nothing is done twice). `fn` must read everything it needs through `tx`.
 */
export async function transactionWithRetry<T>(fn: (tx: Tx) => Promise<T>, attempts = 4): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await prisma.$transaction(fn);
    } catch (e) {
      if (i >= attempts || !isWriteConflict(e)) throw e;
      await new Promise((r) => setTimeout(r, Math.random() * 40 * i));
    }
  }
}
