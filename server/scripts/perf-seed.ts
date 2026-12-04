/**
 * Performance dataset: fills the demo business with a realistic volume (thousands of products, devices, customers,
 * sales, stock and cash movements) so list pages and reports can be timed as a busy shop would see them.
 *
 * Only ever runs against a LOCAL TEST database (same guard as the test suite: 127.0.0.1/localhost, name containing
 * "test"). The test suite empties that database on its next run.
 *
 *   DATABASE_URL=<local test url> npx tsx prisma/seed.ts
 *   DATABASE_URL=<local test url> npx tsx scripts/perf-seed.ts
 */
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { assertLocalTestDatabaseUrl } from '../test/db-guard.js';

const url = assertLocalTestDatabaseUrl(process.env.DATABASE_URL);
const prisma = new PrismaClient({ datasourceUrl: url });

const N = {
  products: 5000,
  units: 4000,
  customers: 3000,
  suppliers: 60,
  sales: 25000,
  repairs: 2000,
  expenses: 1500,
  supplierOrders: 600,
};
const DAY = 86400_000;
const rnd = (n: number) => Math.floor(Math.random() * n);
const pick = <T>(a: T[]) => a[rnd(a.length)];
const ago = (maxDays: number) => new Date(Date.now() - Math.random() * maxDays * DAY);

async function inChunks<T>(rows: T[], size: number, write: (chunk: T[]) => Promise<unknown>) {
  for (let i = 0; i < rows.length; i += size) await write(rows.slice(i, i + size));
}

async function main() {
  const [{ name }] = await prisma.$queryRawUnsafe<{ name: string }[]>('SELECT DATABASE() AS name');
  if (!/test/i.test(name ?? '')) throw new Error(`Refusing to fill "${name}": not a test database`);

  const tenant = await prisma.tenant.findUniqueOrThrow({ where: { slug: 'demo' } });
  const tenantId = tenant.id;
  const store = await prisma.store.findFirstOrThrow({ where: { tenantId, isMain: true } });
  const storeId = store.id;
  const admin = await prisma.user.findFirstOrThrow({ where: { tenantId } });
  if ((await prisma.product.count({ where: { tenantId } })) > 100) {
    console.log('Already filled.');
    return;
  }
  const categories = await prisma.category.findMany({ where: { OR: [{ tenantId: null, activityType: tenant.activityType }, { tenantId }] } });

  // Sellers
  const employees = Array.from({ length: 8 }, (_, i) => ({ id: randomUUID(), tenantId, storeId, firstName: `Vendeur${i + 1}`, lastName: 'Perf' }));
  await prisma.employee.createMany({ data: employees });

  // Products
  const products = Array.from({ length: N.products }, (_, i) => {
    const cost = 10 + rnd(500);
    const stock = rnd(60);
    return {
      id: randomUUID(),
      tenantId,
      storeId,
      categoryId: categories.length ? pick(categories).id : null,
      sku: `SKU-${String(i).padStart(6, '0')}`,
      barcode: `61${String(100000000 + i)}`,
      name: `${pick(['Coque', 'Chargeur', 'Câble', 'Écouteurs', 'Verre trempé', 'Batterie', 'Support', 'Carte SD'])} ${pick(['iPhone', 'Samsung', 'Xiaomi', 'Oppo', 'Huawei'])} ${i}`,
      costPrice: cost,
      retailPrice: Math.round(cost * 1.6),
      stockQuantity: stock,
      minStockLevel: 5,
      status: stock === 0 ? 'out_of_stock' : stock < 5 ? 'low_stock' : 'available',
      createdAt: ago(400),
    };
  });
  await inChunks(products, 1000, (c) => prisma.product.createMany({ data: c }));

  // Customers and suppliers
  const customers = Array.from({ length: N.customers }, (_, i) => ({
    id: randomUUID(),
    tenantId,
    firstName: `Client${i}`,
    lastName: pick(['Alaoui', 'Benali', 'Chraibi', 'Idrissi', 'Tazi', 'Fassi']),
    phone: `06${String(10000000 + i)}`,
    createdAt: ago(400),
  }));
  await inChunks(customers, 1000, (c) => prisma.customer.createMany({ data: c }));
  const suppliers = Array.from({ length: N.suppliers }, (_, i) => ({ id: randomUUID(), tenantId, name: `Fournisseur ${i}` }));
  await prisma.supplier.createMany({ data: suppliers });

  // Supplier orders (received)
  const orders = Array.from({ length: N.supplierOrders }, (_, i) => {
    const total = 1000 + rnd(30000);
    return {
      id: randomUUID(),
      tenantId,
      storeId,
      supplierId: pick(suppliers).id,
      orderNumber: `PO-PERF-${i}`,
      status: 'received',
      totalAmount: total,
      amountPaid: total,
      amountRemaining: 0,
      orderedAt: ago(400),
      receivedAt: ago(400),
      createdBy: admin.id,
    };
  });
  await inChunks(orders, 500, (c) => prisma.supplierOrder.createMany({ data: c }));
  const orderItems = orders.flatMap((o) =>
    Array.from({ length: 1 + rnd(5) }, () => {
      const p = pick(products);
      const q = 1 + rnd(20);
      return { id: randomUUID(), supplierOrderId: o.id, productId: p.id, productName: p.name, sku: p.sku, quantityOrdered: q, quantityReceived: q, unitCost: p.costPrice, totalCost: q * p.costPrice };
    }),
  );
  await inChunks(orderItems, 1000, (c) => prisma.supplierOrderItem.createMany({ data: c }));

  // Devices (half sold later)
  const units = Array.from({ length: N.units }, (_, i) => {
    const buy = 800 + rnd(9000);
    return {
      id: randomUUID(),
      ref: `P${String(i).padStart(7, '0')}`,
      tenantId,
      storeId,
      supplierId: pick(suppliers).id,
      purchaseSource: 'supplier',
      brand: pick(['Apple', 'Samsung', 'Xiaomi', 'Oppo']),
      model: pick(['iPhone 13', 'iPhone 14', 'Galaxy S23', 'Redmi Note 12', 'Reno 8']),
      imei: `35${String(1000000000000 + i)}`,
      storage: pick(['64GB', '128GB', '256GB']),
      condition: pick(['new', 'grade_a', 'grade_b']),
      purchasePrice: buy,
      salePrice: Math.round(buy * 1.2),
      createdAt: ago(400),
      createdBy: admin.id,
    };
  });
  await inChunks(units, 1000, (c) => prisma.soldUnit.createMany({ data: c }));

  // Sales: 1–3 product lines; some sell a device; a few on credit.
  const sales: any[] = [];
  const items: any[] = [];
  const payments: any[] = [];
  const caisse: any[] = [];
  const movements: any[] = [];
  const soldUnitUpdates: { id: string; transactionId: string; customerId: string | null; soldAt: Date }[] = [];
  let unitCursor = 0;
  for (let i = 0; i < N.sales; i++) {
    const id = randomUUID();
    const createdAt = ago(365);
    const customerId = Math.random() < 0.5 ? pick(customers).id : null;
    let total = 0;
    let cost = 0;
    for (let l = 0, lines = 1 + rnd(3); l < lines; l++) {
      const p = pick(products);
      const q = 1 + rnd(3);
      total += q * p.retailPrice;
      cost += q * p.costPrice;
      items.push({ id: randomUUID(), transactionId: id, productId: p.id, productName: p.name, sku: p.sku, quantity: q, unitPrice: p.retailPrice, costPrice: p.costPrice, totalPrice: q * p.retailPrice, profit: q * (p.retailPrice - p.costPrice) });
      movements.push({ id: randomUUID(), tenantId, productId: p.id, storeId, type: 'sale', quantity: -q, previousQuantity: p.stockQuantity + q, newQuantity: p.stockQuantity, reference: `T-PERF-${i}`, createdBy: admin.id, createdAt });
    }
    if (i % 12 === 0 && unitCursor < N.units / 2) {
      const u = units[unitCursor++];
      total += u.salePrice;
      cost += u.purchasePrice;
      items.push({ id: randomUUID(), transactionId: id, soldUnitId: u.id, productName: `${u.brand} ${u.model}`, sku: u.ref, quantity: 1, unitPrice: u.salePrice, costPrice: u.purchasePrice, totalPrice: u.salePrice, profit: u.salePrice - u.purchasePrice });
      soldUnitUpdates.push({ id: u.id, transactionId: id, customerId, soldAt: createdAt });
    }
    const credit = customerId && i % 25 === 0;
    const paid = credit ? Math.round(total / 2) : total;
    sales.push({
      id,
      tenantId,
      storeId,
      cashierId: admin.id,
      employeeId: pick(employees).id,
      customerId,
      transactionNumber: `T-PERF-${i}`,
      type: 'sale',
      status: credit ? 'partial' : 'completed',
      subtotal: total,
      totalAmount: total,
      amountPaid: paid,
      amountRemaining: total - paid,
      totalCost: cost,
      totalProfit: total - cost,
      createdAt,
      updatedAt: createdAt,
    });
    payments.push({ id: randomUUID(), transactionId: id, method: i % 4 === 0 ? 'card' : 'cash', amount: paid, receivedAt: createdAt });
    if (i % 4 !== 0) caisse.push({ id: randomUUID(), tenantId, storeId, type: 'sale', amount: paid, balanceBefore: 0, balanceAfter: paid, transactionId: id, transactionNumber: `T-PERF-${i}`, createdBy: admin.id, createdAt });
  }
  await inChunks(sales, 1000, (c) => prisma.transaction.createMany({ data: c }));
  await inChunks(items, 2000, (c) => prisma.transactionItem.createMany({ data: c }));
  await inChunks(payments, 2000, (c) => prisma.payment.createMany({ data: c }));
  await inChunks(caisse, 2000, (c) => prisma.caisseMovement.createMany({ data: c }));
  await inChunks(movements, 2000, (c) => prisma.inventoryMovement.createMany({ data: c }));
  for (const u of soldUnitUpdates) await prisma.soldUnit.update({ where: { id: u.id }, data: { transactionId: u.transactionId, customerId: u.customerId, soldAt: u.soldAt } });

  // Repairs and expenses
  const repairs = Array.from({ length: N.repairs }, (_, i) => ({
    id: randomUUID(),
    tenantId,
    storeId,
    repairNumber: `R-PERF-${i}`,
    customerId: pick(customers).id,
    deviceDescription: `${pick(['Écran', 'Batterie', 'Connecteur'])} ${pick(['iPhone 11', 'Galaxy A52', 'Redmi 9'])}`,
    fixedPrice: 200 + rnd(800),
    status: pick(['pending', 'in_progress', 'completed', 'delivered']),
    receivedAt: ago(365),
    createdBy: admin.id,
  }));
  await inChunks(repairs, 1000, (c) => prisma.repair.createMany({ data: c }));
  const expenses = Array.from({ length: N.expenses }, (_, i) => ({
    id: randomUUID(),
    tenantId,
    storeId,
    title: `Dépense ${i}`,
    category: pick(['rent', 'salaries', 'utilities', 'telecom', 'transport', 'supplies']),
    amount: 50 + rnd(3000),
    date: ago(365),
    paymentMethod: pick(['cash', 'card', 'bank_transfer']),
    createdBy: admin.id,
  }));
  await inChunks(expenses, 1000, (c) => prisma.expense.createMany({ data: c }));

  console.log(`Filled: ${N.products} products, ${N.units} devices, ${N.customers} customers, ${N.sales} sales (${items.length} lines), ${N.repairs} repairs, ${N.expenses} expenses, ${N.supplierOrders} supplier orders.`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
