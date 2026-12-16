// CP-18 (owner decision D4): lists uploaded files that no record points to, per business. Read-only: it deletes
// nothing. Usage: npm run uploads:unused -w server
import '../src/env.js';
import { prisma } from '../src/lib/prisma.js';
import { listUnusedUploads, tenantUploadBytes } from '../src/lib/uploads.js';

const mb = (b: number) => `${(b / 1024 / 1024).toFixed(1)} MB`;
for (const t of await prisma.tenant.findMany({ select: { id: true, name: true }, orderBy: { name: 'asc' } })) {
  const unused = await listUnusedUploads(t.id);
  const total = await tenantUploadBytes(t.id);
  console.log(`${t.name} (${t.id}): ${mb(total)} stored, ${unused.length} unused file(s), ${mb(unused.reduce((s, f) => s + f.bytes, 0))}`);
  for (const f of unused) console.log(`  ${f.url}  ${mb(f.bytes)}`);
}
await prisma.$disconnect();
