import type { FastifyRequest } from 'fastify';
import { forbidden } from './errors.js';
import { parseJson } from './serialize.js';
import type { Role } from './auth.js';

/**
 * Seller permissions. Each team account can be limited, module by module, to viewing, creating, editing and/or
 * deleting. They only ever narrow what the account's role allows (the role is the ceiling: a cashier never gets the
 * expenses or the profit & loss, whatever is ticked). The owner (admin) always has everything and is the only one who
 * manages accounts and permissions. An account whose permissions were never set keeps everything its role allows,
 * as before this existed.
 *
 * Enforced on the server for every API request (`checkPermission`, called once the user is authenticated), from the
 * route and the HTTP method: GET = view, POST = create (POST on an existing record = edit), PUT/PATCH = edit,
 * DELETE (and cancelling / voiding) = delete.
 */

export const MODULES = [
  'dashboard',
  'pos',
  'products',
  'inventory',
  'phones',
  'sales',
  'customers',
  'repairs',
  'supplierOrders',
  'expenses',
  'finance',
  'reports',
  'refunds',
  'settings',
  'bank',
  'sellers',
] as const;
export type Module = (typeof MODULES)[number];
export const ACTIONS = ['view', 'create', 'edit', 'delete'] as const;
export type Action = (typeof ACTIONS)[number];
export type Permissions = Partial<Record<Module, Partial<Record<Action, boolean>>>>;

/** The actions that mean something for each module. */
export const MODULE_ACTIONS: Record<Module, Action[]> = {
  dashboard: ['view'],
  pos: ['view', 'create'],
  products: ['view', 'create', 'edit', 'delete'],
  inventory: ['view', 'create', 'edit'],
  phones: ['view', 'create', 'edit', 'delete'],
  sales: ['view', 'create', 'edit', 'delete'],
  customers: ['view', 'create', 'edit', 'delete'],
  repairs: ['view', 'create', 'edit', 'delete'],
  supplierOrders: ['view', 'create', 'edit', 'delete'],
  expenses: ['view', 'create', 'edit', 'delete'],
  finance: ['view'],
  reports: ['view'],
  refunds: ['view', 'create', 'edit', 'delete'],
  settings: ['view', 'edit'],
  // The shop's bank details in the settings (they are printed on invoices for whoever prints them).
  bank: ['view'],
  sellers: ['view', 'create', 'edit', 'delete'],
};

const all = (): Permissions => Object.fromEntries(MODULES.map((m) => [m, Object.fromEntries(MODULE_ACTIONS[m].map((a) => [a, true]))]));

/**
 * What a role can do at most. Mirrors the manager-only checks of the routes: a cashier cannot see expenses, the
 * profit & loss or the refunds page, cancel a sale, delete a supplier order, change the settings or manage sellers.
 */
export function roleCeiling(roles: Role[]): Permissions {
  const p = all();
  if (roles.includes('admin') || roles.includes('super_admin') || roles.includes('manager')) return p;
  p.expenses = {};
  p.finance = {};
  p.refunds = { create: true }; // returns at the till; the refunds page and supplier returns are for managers
  p.sales = { view: true, create: true, edit: true }; // cancelling a sale is for managers
  p.supplierOrders = { view: true, create: true, edit: true };
  p.settings = { view: true };
  p.bank = {}; // bank settings: the owner and the managers he chooses
  p.sellers = { view: true };
  return p;
}

/** A sensible start for a new seller account: sell, look up stock and customers, take repairs; no money figures. */
export const SELLER_PRESET: Permissions = {
  dashboard: {}, // it shows revenue and profit
  pos: { view: true, create: true },
  products: { view: true },
  inventory: {},
  phones: { view: true },
  sales: { view: true },
  customers: { view: true, create: true, edit: true },
  repairs: { view: true, create: true, edit: true },
  supplierOrders: {},
  expenses: {},
  finance: {},
  reports: {},
  refunds: { create: true },
  settings: { view: true },
  bank: {},
  sellers: {},
};

export const isOwner = (roles: Role[]) => roles.includes('admin') || roles.includes('super_admin');

/** Keeps only known modules / actions, as booleans. */
export function cleanPermissions(input: unknown): Permissions {
  const out: Permissions = {};
  const src = (input && typeof input === 'object' ? input : {}) as Record<string, Record<string, unknown>>;
  for (const m of MODULES) {
    out[m] = {};
    for (const a of MODULE_ACTIONS[m]) out[m]![a] = src[m]?.[a] === true;
  }
  return out;
}

/**
 * Modules an account whose permissions were never set does not get, although its role allows them: they must be
 * ticked on the account. Supplier orders spend the shop's money, bank details are the owner's to share (the owner's
 * decisions of 2026-12-11).
 */
const NOT_BY_DEFAULT: Module[] = ['supplierOrders', 'bank'];

/** The access an account really has: its permissions within its role's ceiling (everything for the owner). */
export function effectivePermissions(user: { roles: Role[]; permissions: string | null }): Permissions {
  const ceiling = roleCeiling(user.roles);
  if (isOwner(user.roles)) return ceiling;
  const chosen = user.permissions ? cleanPermissions(parseJson(user.permissions, {})) : null;
  const out: Permissions = {};
  for (const m of MODULES) {
    out[m] = {};
    for (const a of MODULE_ACTIONS[m]) out[m]![a] = !!ceiling[m]?.[a] && (chosen ? !!chosen[m]?.[a] : !NOT_BY_DEFAULT.includes(m));
  }
  return out;
}

/**
 * May this account see costs, purchase prices, profit and margins? Only with the finance permission (managers and
 * the owner, unless it was removed from them), and never while locked for a seller at the till.
 */
export function canSeeFinance(user: { roles: Role[]; permissions: string | null; sellerMode?: boolean }) {
  if (user.sellerMode) return false;
  return can(effectivePermissions(user), 'finance', 'view');
}

export const can = (p: Permissions, m: Module, a: Action) => !!p[m]?.[a];

/**
 * May this account read the shop's bank details in the settings? The owner, and the managers the owner gave
 * "bank details" (never by default), never while locked for a seller. Only the owner changes them. Invoices print
 * them for whoever prints invoices, through their own route.
 */
export function canSeeBank(user: { roles: Role[]; permissions: string | null; sellerMode?: boolean }) {
  if (user.sellerMode) return false;
  if (isOwner(user.roles)) return true;
  return user.roles.includes('manager') && can(effectivePermissions(user), 'bank', 'view');
}

/** Routes that every signed-in account needs whatever its permissions (session, own profile, reference data…). */
// `public`: pages opened without an account (a customer following a repair), never signed in.
// `integration`: the AI integrations API, reached only with an integration key and its scopes (lib/integrations.ts),
// never with an account's session. `oauth`: sign-in for AI integrations; its consent calls check the owner themselves.
const OPEN = new Set(['auth', 'public', 'reference', 'subscriptions', 'uploads', 'tenant', 'scanner', 'scan', 'tac', 'health', 'csp-report', 'paper-orders', 'stores', 'catalog', 'accessory-catalog', 'integration', 'oauth']);

const MODULE_OF: Record<string, Module> = {
  dashboard: 'dashboard',
  checkout: 'pos',
  reservations: 'pos',
  products: 'products',
  categories: 'products',
  brands: 'products',
  'label-templates': 'products',
  inventory: 'inventory',
  'inventory-movements': 'inventory',
  'phone-seller': 'phones',
  transactions: 'sales',
  invoices: 'sales',
  customers: 'customers',
  repairs: 'repairs',
  repairers: 'repairs',
  // The fault catalog of the repair form; arranging it in Settings is also limited to managers (routes/repairFaults.ts).
  'repair-faults': 'repairs',
  suppliers: 'supplierOrders',
  'supplier-orders': 'supplierOrders',
  'supplier-invoices': 'supplierOrders',
  expenses: 'expenses',
  reports: 'reports',
  refunds: 'refunds',
  'supplier-returns': 'refunds',
  'defective-items': 'refunds',
  settings: 'settings',
  // AI integrations: also refused to everyone but the owner in routes/integrations.ts.
  integrations: 'settings',
  webmcp: 'settings',
  employees: 'sellers',
  users: 'sellers',
  sellers: 'sellers',
};

/**
 * The module and action an API route needs, null when it is open to every signed-in account on purpose, or
 * 'unknown' for an address of no known group: refused to every account but the owner's.
 */
export function routePermission(method: string, url: string): { module: Module; action: Action } | null | 'unknown' {
  const path = url.replace(/^\/api\/v1/, '').split('?')[0];
  const parts = path.split('/').filter(Boolean);
  const head = parts[0] ?? '';
  if (OPEN.has(head)) return null;
  // Exchanges are returns at the till followed by a sale: whoever may take returns at the till may exchange.
  if (head === 'exchanges') return { module: 'refunds', action: 'create' };
  let module = MODULE_OF[head];
  if (!module) return 'unknown';
  if (head === 'reports' && parts[1] === 'profit-loss') module = 'finance';
  if (head === 'checkout' && parts[1] === 'return') return { module: 'refunds', action: 'create' };
  // Money given back on a repair is a refund, like a return at the till; reopening a repair opens a new one.
  if (head === 'repairs' && parts[2] === 'refunds' && method.toUpperCase() === 'POST') return { module: 'refunds', action: 'create' };
  if (head === 'repairs' && parts[2] === 'reopen' && method.toUpperCase() === 'POST') return { module: 'repairs', action: 'create' };
  if (head === 'checkout') return { module: 'pos', action: method === 'GET' ? 'view' : 'create' };
  // Correcting stock by hand is an inventory action, not a product edit.
  if (head === 'products' && parts[2] === 'adjust-stock') return { module: 'inventory', action: 'edit' };
  if (head === 'reservations') return { module: 'pos', action: method === 'GET' ? 'view' : 'create' };
  const m = method.toUpperCase();
  // The list of sellers a sale can be credited to, read by every till.
  if (head === 'employees' && m === 'GET' && parts[1] === 'sellable') return null;
  // Everyone reads the business settings (receipts, taxes…) and manages their own profile and password.
  if (head === 'settings' && (m === 'GET' || parts[1] === 'profile' || parts[1] === 'change-password')) return null;
  if (m === 'GET' || m === 'HEAD') return { module, action: 'view' };
  if (m === 'DELETE') return { module, action: 'delete' };
  if (m === 'PUT' || m === 'PATCH') return { module, action: 'edit' };
  // POST: on an existing record it changes it (receive, pay, settle…); cancelling or voiding removes its effect.
  const last = parts.at(-1) ?? '';
  if (['cancel', 'void'].includes(last)) return { module, action: 'delete' };
  return { module, action: parts.some((p) => p.startsWith(':')) ? 'edit' : 'create' };
}

/**
 * Reads the products, phones and customers that the till needs are allowed to whoever may use the till, even when
 * those pages are hidden from them; everything else needs the module's own permission.
 */
const TILL_READS: Module[] = ['products', 'phones', 'customers'];

/** An action a module does not list (a module with no "delete", say) is judged by the closest one it has. */
function normalize(module: Module, action: Action): Action {
  const list = MODULE_ACTIONS[module];
  if (list.includes(action)) return action;
  return list.includes('edit') ? 'edit' : list.includes('create') ? 'create' : 'view';
}

/**
 * A locked account ("Verrouiller", seller mode) is handed to a seller at the till: until it is unlocked with the
 * password it may only sell — the till, products, phones, customers, sales and repairs (no deleting or cancelling),
 * returns at the till — whatever its role, the owner's included. Mirrors the screens the web app allows when locked.
 */
const SELLER_MODE_MODULES: Module[] = ['pos', 'products', 'phones', 'customers', 'sales', 'repairs'];

function checkSellerMode(found: { module: Module; action: Action } | null, method: string, url: string) {
  if (!found) return;
  if (found.module === 'inventory') throw forbidden('Compte verrouillé en mode vendeur', 'SELLER_MODE');
  if (found.module === 'refunds' && found.action === 'create') return; // returns at the till
  // Adding a phone to stock picks its supplier (the supplier list, and that supplier's open orders).
  if (method === 'GET' && /^(\/api\/v1)?\/suppliers(\/|$|\?)/.test(url)) return;
  if (SELLER_MODE_MODULES.includes(found.module) && found.action !== 'delete') return;
  throw forbidden('Compte verrouillé en mode vendeur', 'SELLER_MODE');
}

export function checkPermission(req: FastifyRequest, user: { roles: Role[]; permissions: string | null; sellerMode?: boolean }) {
  const url = req.routeOptions?.url ?? req.url;
  const route = routePermission(req.method, url);
  if (route === 'unknown') {
    if (isOwner(user.roles) && !user.sellerMode) return;
    throw forbidden('Vous n’avez pas l’autorisation pour cette action', 'PERMISSION');
  }
  const found = route;
  if (user.sellerMode) checkSellerMode(found, req.method.toUpperCase(), url);
  if (isOwner(user.roles)) return;
  if (!found) return;
  const need = { module: found.module, action: normalize(found.module, found.action) };
  const p = effectivePermissions(user);
  if (can(p, need.module, need.action)) return;
  if (need.action === 'view' && TILL_READS.includes(need.module) && can(p, 'pos', 'create')) return;
  // Adding a phone to stock picks its supplier from the list (not the suppliers' accounts or orders).
  if (req.method.toUpperCase() === 'GET' && /^(\/api\/v1)?\/suppliers$/.test(url) && can(p, 'phones', 'create')) return;
  throw forbidden('Vous n’avez pas l’autorisation pour cette action', 'PERMISSION');
}
