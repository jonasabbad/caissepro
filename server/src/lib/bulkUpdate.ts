import { Prisma, type Tx } from './prisma.js';

/**
 * Gives each row its own values in a few statements instead of one per row. A column a row does not mention keeps its
 * value. Prisma's own update has no such form, so `updatedAt` (when the table has one) is the caller's to give.
 * Table and column names come from the code, never from a request.
 */
export async function bulkUpdate(tx: Tx, table: 'Product' | 'SupplierOrderItem', rows: { id: string; set: Record<string, unknown> }[]) {
  for (let i = 0; i < rows.length; i += 50) {
    const part = rows.slice(i, i + 50);
    const columns = [...new Set(part.flatMap((r) => Object.keys(r.set)))].map((name) => {
      const column = Prisma.raw(`\`${name}\``);
      const cases = part.filter((r) => r.set[name] !== undefined).map((r) => Prisma.sql`WHEN ${r.id} THEN ${r.set[name]}`);
      return Prisma.sql`${column} = CASE id ${Prisma.join(cases, ' ')} ELSE ${column} END`;
    });
    await tx.$executeRaw`UPDATE ${Prisma.raw(`\`${table}\``)} SET ${Prisma.join(columns)} WHERE id IN (${Prisma.join(part.map((r) => r.id))})`;
  }
}
