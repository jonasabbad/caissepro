import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { client, getApp, newTenant } from './helpers.js';
import { prisma } from '../src/lib/prisma.js';
import { DEFAULT_FAULT_CATALOG } from '../src/lib/repairFaults.js';

/** Reported problems (pannes signalées): a fault catalog per business, chosen on the repair, apart from the diagnosis. */
type T = Awaited<ReturnType<typeof newTenant>>;
const catalog = async (t: T, all = false) => (await t.api.get(`/repair-faults${all ? '?all=1' : ''}`)).body.data.categories as any[];
const faultByCode = async (t: T, code: string) => (await catalog(t)).flatMap((c) => c.faults).find((f: any) => f.code === code);
const newRepair = async (t: T, body: Record<string, unknown> = {}) => {
  const customer = (await t.api.post('/customers', { firstName: 'Client', lastName: 'Pannes', phone: '0613000000' })).body.data.customer;
  return t.api.post('/repairs', { customerId: customer.id, deviceDescription: 'iPhone 11', fixedPrice: 300, ...body });
};
async function sellerOf(t: T) {
  const email = `s-${randomUUID().slice(0, 8)}@test.local`;
  await t.api.post('/sellers', { firstName: 'Vend', account: { email, password: 'Vendeur-Pass-01' } });
  const app = await getApp();
  const r = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email, password: 'Vendeur-Pass-01' } });
  return client(app, r.json().data.tokens.accessToken);
}

describe('fault catalog', () => {
  it('every business gets the default catalog once, in order, even when opened twice at the same time', async () => {
    const t = await newTenant();
    await Promise.all([catalog(t), catalog(t), catalog(t)]);
    const cats = await catalog(t);
    expect(cats.map((c) => c.code)).toEqual(DEFAULT_FAULT_CATALOG.map((c) => c.code));
    expect(cats[0].faults.map((f: any) => f.code)).toEqual(DEFAULT_FAULT_CATALOG[0].faults);
    const total = DEFAULT_FAULT_CATALOG.reduce((s, c) => s + c.faults.length, 0);
    expect(total).toBe(48);
    expect(await prisma.repairFault.count({ where: { tenantId: t.tenant.id } })).toBe(total);
    expect(await prisma.repairFaultCategory.count({ where: { tenantId: t.tenant.id } })).toBe(7);
  });

  it('each business has its own catalog', async () => {
    const [a, b] = [await newTenant(), await newTenant()];
    const fa = await faultByCode(a, 'cracked_screen');
    expect((await b.api.patch(`/repair-faults/${fa.id}`, { enabled: false })).status).toBe(404);
    const r = await newRepair(b, { reportedFaultIds: [fa.id] });
    expect(r.status).toBe(400);
  });

  it('a manager renames, disables, archives, moves and reorders; the repair form sees only what is offered', async () => {
    const t = await newTenant();
    const cats = await catalog(t);
    const screen = cats[0];
    const [cracked, black] = screen.faults;
    expect((await t.api.patch(`/repair-faults/${cracked.id}`, { name: 'Vitre cassée' })).body.data.fault.name).toBe('Vitre cassée');
    await t.api.patch(`/repair-faults/${black.id}`, { enabled: false });
    const offered = (await catalog(t))[0].faults.map((f: any) => f.id);
    expect(offered).not.toContain(black.id);
    expect((await catalog(t, true))[0].faults.map((f: any) => f.id)).toContain(black.id);
    // Back to the standard (translated) name.
    expect((await t.api.patch(`/repair-faults/${cracked.id}`, { name: '' })).body.data.fault.name).toBeNull();
    // A new category, a fault in it, then the categories reordered.
    const mine = (await t.api.post('/repair-faults/categories', { name: 'Tablettes' })).body.data.category;
    const f = (await t.api.post('/repair-faults', { categoryId: mine.id, name: 'Écran tablette' })).body.data.fault;
    expect(f.isCustom).toBe(true);
    const order = [mine.id, ...cats.map((c) => c.id)];
    expect((await t.api.put('/repair-faults/order', { categories: order, faults: { [screen.id]: [...screen.faults.map((x: any) => x.id)].reverse() } })).status).toBe(200);
    const after = await catalog(t, true);
    expect(after[0].id).toBe(mine.id);
    expect(after[1].faults[0].code).toBe('dead_pixels');
    // A fault listed under the wrong category is refused.
    expect((await t.api.put('/repair-faults/order', { faults: { [mine.id]: [cracked.id] } })).status).toBe(400);
    // Archiving a category hides it from the form.
    await t.api.patch(`/repair-faults/categories/${mine.id}`, { archived: true });
    expect((await catalog(t)).map((c) => c.id)).not.toContain(mine.id);
    // Defaults are never re-added after the business archived one.
    await t.api.patch(`/repair-faults/${black.id}`, { archived: true });
    await catalog(t);
    expect(await prisma.repairFault.count({ where: { tenantId: t.tenant.id, code: 'black_screen' } })).toBe(1);
  });

  it('a seller reads the catalog and adds a custom fault, but does not arrange it', async () => {
    const t = await newTenant();
    const s = await sellerOf(t);
    const cats = (await s.get('/repair-faults')).body.data.categories;
    expect(cats.length).toBe(7);
    const custom = await s.post('/repair-faults/custom', { name: 'Haut-parleur grésille' });
    expect(custom.status).toBe(201);
    expect(custom.body.data.fault).toMatchObject({ isCustom: true, name: 'Haut-parleur grésille' });
    const other = cats.find((c: any) => c.code === 'other');
    expect(custom.body.data.fault.categoryId).toBe(other.id);
    // The same name again gives the same fault back.
    expect((await s.post('/repair-faults/custom', { name: '  haut-parleur GRÉSILLE ' })).body.data.fault.id).toBe(custom.body.data.fault.id);
    expect((await s.patch(`/repair-faults/${custom.body.data.fault.id}`, { enabled: false })).status).toBe(403);
    expect((await s.post('/repair-faults/categories', { name: 'X' })).status).toBe(403);
  });
});

describe('reported faults on a repair', () => {
  it('are kept with the repair, apart from the diagnosis, and stay as they were when the catalog changes', async () => {
    const t = await newTenant();
    const cracked = await faultByCode(t, 'cracked_screen');
    const port = await faultByCode(t, 'charging_port');
    const custom = (await t.api.post('/repair-faults/custom', { name: 'Bouton home' })).body.data.fault;
    const r = (await newRepair(t, { reportedFaultIds: [cracked.id, custom.id, port.id], diagnosticNotes: 'Nappe à changer' })).body.data.repair;
    expect(r.reportedFaults).toEqual([
      { id: cracked.id, code: 'cracked_screen', name: null },
      { id: custom.id, code: null, name: 'Bouton home' },
      { id: port.id, code: 'charging_port', name: null },
    ]);
    expect(r.diagnosticNotes).toBe('Nappe à changer');
    // Renamed and archived in the catalog: the repair keeps what was reported, and can still be saved with it.
    await t.api.patch(`/repair-faults/${custom.id}`, { name: 'Autre nom', archived: true });
    const same = (await t.api.put(`/repairs/${r.id}`, { reportedFaultIds: [cracked.id, custom.id], notes: 'ok' })).body.data.repair;
    expect(same.reportedFaults).toEqual([
      { id: cracked.id, code: 'cracked_screen', name: null },
      { id: custom.id, code: null, name: 'Bouton home' },
    ]);
    // But an archived or disabled fault cannot be newly chosen.
    const black = await faultByCode(t, 'black_screen');
    await t.api.patch(`/repair-faults/${black.id}`, { enabled: false });
    expect((await t.api.put(`/repairs/${r.id}`, { reportedFaultIds: [black.id] })).status).toBe(400);
    // Other fields sent alone leave the faults alone; an empty list clears them.
    expect((await t.api.put(`/repairs/${r.id}`, { notes: 'x' })).body.data.repair.reportedFaults).toHaveLength(2);
    expect((await t.api.put(`/repairs/${r.id}`, { reportedFaultIds: [] })).body.data.repair.reportedFaults).toEqual([]);
  });

  it('shows on the public tracking page (names only) and comes along when the repair is reopened', async () => {
    const t = await newTenant();
    const cracked = await faultByCode(t, 'cracked_screen');
    const r = (await newRepair(t, { reportedFaultIds: [cracked.id] })).body.data.repair;
    const app = await getApp();
    const pub = (await app.inject({ method: 'GET', url: `/api/v1/public/repairs/${r.trackingToken}` })).json().data.repair;
    expect(pub.reportedFaults).toEqual([{ code: 'cracked_screen', name: null }]);
    await prisma.repair.update({ where: { id: r.id }, data: { status: 'completed' } });
    const again = (await t.api.post(`/repairs/${r.id}/reopen`, {})).body.data.repair;
    expect(again.reportedFaults.map((f: any) => f.code)).toEqual(['cracked_screen']);
  });
});
