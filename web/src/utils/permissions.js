/**
 * Seller permissions in the browser: which page belongs to which module, and whether the signed-in account may use
 * it. The server checks every request on its own (server lib/permissions.ts); this only hides what would be refused.
 */
export const PERMISSION_MODULES = ['dashboard', 'pos', 'products', 'inventory', 'phones', 'sales', 'customers', 'repairs', 'supplierOrders', 'expenses', 'finance', 'reports', 'refunds', 'settings', 'bank', 'sellers'];
export const PERMISSION_ACTIONS = ['view', 'create', 'edit', 'delete'];

const isOwner = (user) => (user?.roles || []).some((r) => r === 'admin' || r === 'super_admin');

/** May this account do `action` in `module`? The owner always may; an account without permissions keeps its role's. */
export function can(user, module, action = 'view') {
  if (!user) return false;
  if (isOwner(user) || !user.permissions) return true;
  return !!user.permissions[module]?.[action];
}

// Page path prefix → module (most specific first).
const PAGE_MODULES = [
  ['/app/dashboard', 'dashboard'],
  ['/app/pos', 'pos'],
  ['/app/cash-drawer', 'pos'],
  ['/app/products', 'products'],
  ['/app/categories', 'products'],
  ['/app/brands', 'products'],
  ['/app/sold-units', 'phones'],
  ['/app/inventory-movements', 'inventory'],
  ['/app/customers', 'customers'],
  ['/app/suppliers', 'supplierOrders'],
  ['/app/supplier-orders', 'supplierOrders'],
  ['/app/supplier-invoices', 'supplierOrders'],
  ['/app/transactions', 'sales'],
  ['/app/invoices', 'sales'],
  ['/app/debts', 'sales'],
  ['/app/repairs', 'repairs'],
  ['/app/expenses', 'expenses'],
  ['/app/profit-loss', 'finance'],
  ['/app/refunds', 'refunds'],
  ['/app/defective-items', 'refunds'],
  ['/app/reports', 'reports'],
  ['/app/employees', 'sellers'],
  ['/app/users', 'sellers'],
];

/** The module and action a page needs: its list = view, a "new" page = create, an edit page = edit. */
export function pagePermission(path) {
  if (path === '/app/exchanges' || path.startsWith('/app/exchanges/')) return { module: 'refunds', action: 'create' };
  const hit = PAGE_MODULES.find(([prefix]) => path === prefix || path.startsWith(`${prefix}/`));
  if (!hit) return null;
  const action = /\/new$|\/form$|\/receive$/.test(path) ? 'create' : /\/edit$/.test(path) || path === '/app/categories' ? 'edit' : 'view';
  return { module: hit[1], action };
}

export const NAV_MODULES = {
  dashboard: 'dashboard',
  pos: 'pos',
  cashDrawer: 'pos',
  products: 'products',
  soldUnits: 'phones',
  categories: 'products',
  brands: 'products',
  inventoryMovements: 'inventory',
  customers: 'customers',
  suppliers: 'supplierOrders',
  supplierOrders: 'supplierOrders',
  supplierInvoices: 'supplierOrders',
  transactions: 'sales',
  invoices: 'sales',
  debts: 'sales',
  repairs: 'repairs',
  expenses: 'expenses',
  profitLoss: 'finance',
  refunds: 'refunds',
  defectiveItems: 'refunds',
  reports: 'reports',
  employees: 'sellers',
};

/** Where to send an account that opened a page it may not use: the first page it may. */
export function firstAllowedPage(user) {
  for (const [path, module] of PAGE_MODULES) if (can(user, module, 'view')) return path;
  return '/app/settings'; // own profile and password, always available
}

/**
 * May this account see costs, purchase prices, profit and margins? Like the server (lib/moneyVisibility.ts): only with
 * the finance permission, and never while the account is locked for a seller. Hides what the server leaves out.
 */
export function seesMoney(user) {
  if (!user || user.sellerMode) return false;
  return can(user, 'finance', 'view');
}

/** The owner of the account (only the owner changes the bank details). */
export const isAccountOwner = (user) => isOwner(user);

/**
 * May this account see the bank details in the settings? The owner, and the managers given "bank details" (never by
 * default), as the server decides (server lib/permissions.ts canSeeBank). Invoices print them for everyone who prints.
 */
export function seesBank(user) {
  if (!user || user.sellerMode) return false;
  if (isOwner(user)) return true;
  return (user.roles || []).includes('manager') && !!user.permissions?.bank?.view;
}

/** A manager (or the owner) on their own account, not locked for a seller: as the server's actsAsManager. */
export const actsAsManager = (user) => !!user && !user.sellerMode && (user.roles || []).some((r) => r === 'admin' || r === 'manager');
