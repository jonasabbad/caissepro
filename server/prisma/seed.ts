/**
 * Development seed: reference data, then (only with --demo, never in production: CP-39) a demo business with one
 * store and an admin account admin@caissepro.local whose password is random and shown once.
 */
import { randomBytes } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import bcrypt from 'bcryptjs';
import { seedReferenceData } from '../src/lib/bootstrap.js';
import { demoSeedProblem } from '../src/lib/demoSeed.js';

const prisma = new PrismaClient();

async function main() {
  await seedReferenceData({ refreshNames: true });
  const problem = demoSeedProblem(process.env, process.argv);
  if (problem) {
    console.log(`Reference data loaded. No demo account: ${problem}`);
    return;
  }
  const password = randomBytes(9).toString('base64url');

  const tenant = await prisma.tenant.upsert({
    where: { slug: 'demo' },
    update: {},
    create: {
      name: 'Demo',
      slug: 'demo',
      activityType: 'phone_seller',
      status: 'active',
      subscriptionExpiresAt: null,
    },
  });

  const store =
    (await prisma.store.findFirst({ where: { tenantId: tenant.id, isMain: true } })) ??
    (await prisma.store.create({ data: { tenantId: tenant.id, name: 'Demo Store', code: 'DEMO', isMain: true } }));

  const created = await prisma.user.upsert({
    where: { email: 'admin@caissepro.local' },
    update: {},
    create: {
      tenantId: tenant.id,
      email: 'admin@caissepro.local',
      passwordHash: await bcrypt.hash(password, 10),
      firstName: 'Demo',
      lastName: 'Admin',
      roles: JSON.stringify(['admin']),
      currentStoreId: store.id,
    },
  });

  // The password is shown only when the account is new; an existing demo account keeps its own.
  const isNew = await bcrypt.compare(password, created.passwordHash);
  console.log(isNew ? `Demo account created: admin@caissepro.local / ${password} (shown once, this computer only)` : 'Demo account already exists: its password is unchanged.');
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
