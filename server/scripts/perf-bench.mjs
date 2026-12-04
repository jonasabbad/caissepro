/**
 * Times the API calls each main page makes on first open (median of several runs, response size), against a running
 * API. Pair with scripts/perf-seed.ts on a local test database.
 *
 *   BENCH_URL=http://localhost:3001 BENCH_EMAIL=... BENCH_PASSWORD=... node scripts/perf-bench.mjs
 */
const BASE = (process.env.BENCH_URL || 'http://localhost:3001') + '/api/v1';
const RUNS = Number(process.env.BENCH_RUNS || 5);

const today = new Date();
const iso = (d) => d.toISOString().slice(0, 10);
const monthStart = iso(new Date(today.getFullYear(), today.getMonth(), 1));
const yearAgo = iso(new Date(today.getTime() - 365 * 86400_000));
const now = iso(today);

const PAGES = {
  Dashboard: [
    `/dashboard/kpis?startDate=${monthStart}&endDate=${now}`,
    `/dashboard/sales-trend?days=30`,
    `/dashboard/top-products?limit=5&days=30`,
    `/dashboard/low-stock?limit=5`,
    `/dashboard/payment-breakdown?startDate=${monthStart}&endDate=${now}`,
  ],
  POS: ['/employees/sellable', '/customers?query=&page=1&limit=10', '/products?sort=pos&page=1&limit=20', '/products/category-counts', '/phone-seller/sold-units/inventory', '/repairs/counts-by-unit'],
  Products: ['/categories', '/products?query=&sort=createdAt&page=1&limit=20'],
  Inventory: ['/inventory-movements/feed?withUnits=1&page=1&limit=50', '/inventory-movements/products'],
  Phones: ['/phone-seller/catalog/brands', '/phone-seller/sold-units/filter-options', '/phone-seller/sold-units?sold=false&page=1&limit=20'],
  Sales: ['/transactions?query=&startDate=&endDate=&page=1&limit=20'],
  Customers: ['/customers?query=&page=1&limit=20', '/phone-seller/reservation-refunds/pending'],
  Repairs: ['/repairers', '/repairs?page=1&limit=20'],
  'Supplier orders': ['/supplier-orders?page=1&limit=25'],
  Expenses: [`/expenses?dateFrom=${monthStart}&dateTo=${now}&page=1&limit=20`],
  'Finance (P&L, month)': [`/reports/profit-loss?dateFrom=${monthStart}&dateTo=${now}`, `/reports/profit-loss/entries?dateFrom=${monthStart}&dateTo=${now}&page=1&limit=25`],
  'Finance (P&L, year)': [`/reports/profit-loss?dateFrom=${yearAgo}&dateTo=${now}`, `/reports/profit-loss/entries?dateFrom=${yearAgo}&dateTo=${now}&page=1&limit=25`],
  Refunds: [`/refunds/summary?dateFrom=${monthStart}&dateTo=${now}`, `/refunds?dateFrom=${monthStart}&dateTo=${now}&page=1&limit=25`],
  'Reports (month)': [`/reports?type=sales&dateFrom=${monthStart}&dateTo=${now}`],
  'Reports (year)': [`/reports?type=sales&dateFrom=${yearAgo}&dateTo=${now}`],
  Sellers: ['/sellers?limit=200', '/stores'],
};

const login = await fetch(`${BASE}/auth/login`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ email: process.env.BENCH_EMAIL, password: process.env.BENCH_PASSWORD }),
}).then((r) => r.json());
const token = login.data?.tokens?.accessToken;
if (!token) throw new Error('login failed');
const headers = { authorization: `Bearer ${token}` };

async function time(path) {
  const ms = [];
  let bytes = 0;
  let status = 0;
  for (let i = 0; i < RUNS; i++) {
    const t = performance.now();
    const r = await fetch(BASE + path, { headers });
    const body = await r.arrayBuffer();
    ms.push(performance.now() - t);
    bytes = body.byteLength;
    status = r.status;
  }
  ms.sort((a, b) => a - b);
  return { ms: Math.round(ms[Math.floor(ms.length / 2)]), kb: Math.round(bytes / 1024), status };
}

// Detail pages: open the newest record of each kind.
const first = async (path, key) => (await fetch(BASE + path, { headers }).then((r) => r.json())).data?.[key]?.[0]?.id;
const [customerId, saleId, unitId, repairId, productId, orderId] = await Promise.all([
  first('/customers?page=1&limit=1', 'customers'),
  first('/transactions?page=1&limit=1', 'transactions'),
  first('/phone-seller/sold-units?sold=true&page=1&limit=1', 'units'),
  first('/repairs?page=1&limit=1', 'repairs'),
  first('/products?page=1&limit=1', 'products'),
  first('/supplier-orders?page=1&limit=1', 'orders'),
]);
Object.assign(PAGES, {
  'Customer detail': [`/customers/${customerId}`],
  'Sale detail': [`/transactions/${saleId}`],
  'Phone detail': [`/phone-seller/sold-units/${unitId}`, `/repairs/by-unit/${unitId}`],
  'Repair detail': [`/repairs/${repairId}`],
  'Product edit': [`/products/${productId}`],
  'Supplier order detail': [`/supplier-orders/${orderId}`],
  'Sold phones (POS returns)': ['/phone-seller/sold-units/sold?limit=50'],
});

const rows = [];
for (const [page, paths] of Object.entries(PAGES)) {
  const results = await Promise.all(paths.map(time)); // a page fires its calls together
  const slowest = Math.max(...results.map((r) => r.ms));
  const kb = results.reduce((s, r) => s + r.kb, 0);
  rows.push({ page, slowestMs: slowest, totalKB: kb, calls: paths.length });
  for (const [i, r] of results.entries()) rows.push({ page: `   ${paths[i].split('?')[0]}`, slowestMs: r.ms, totalKB: r.kb, calls: r.status });
}
console.table(rows);
