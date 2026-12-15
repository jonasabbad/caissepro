import { prisma, transactionWithRetry, type Tx } from './prisma.js';
import { badRequest } from './errors.js';
import { parseJson } from './serialize.js';

/**
 * Default repair fault catalog (pannes signalées), the same for every business at first. Codes are stable keys: the
 * screens translate them (fr, ar, en); a business may rename, disable, archive or reorder them in Settings.
 */
export const DEFAULT_FAULT_CATALOG: { code: string; faults: string[] }[] = [
  { code: 'screen', faults: ['cracked_screen', 'black_screen', 'touch_not_working', 'display_lines', 'screen_flickering', 'dead_pixels'] },
  {
    code: 'battery',
    faults: ['weak_battery', 'battery_draining', 'not_charging', 'charging_port', 'slow_charging', 'wireless_charging', 'overheating', 'swollen_battery'],
  },
  { code: 'power', faults: ['no_power', 'boot_loop', 'random_shutdown', 'system_freezing', 'software_issue', 'update_failure', 'storage_issue'] },
  { code: 'audio_camera', faults: ['microphone', 'speaker', 'earpiece', 'front_camera', 'rear_camera', 'flash'] },
  { code: 'network', faults: ['no_network', 'sim_card', 'wifi', 'bluetooth', 'gps', 'mobile_data'] },
  {
    code: 'hardware',
    faults: ['water_damage', 'motherboard', 'damaged_housing', 'broken_back_glass', 'power_button', 'volume_button', 'vibration', 'face_id', 'touch_id', 'proximity_sensor'],
  },
  { code: 'other', faults: ['data_recovery', 'general_maintenance', 'diagnostic_required', 'unknown_problem', 'custom_problem'] },
];

/**
 * Adds the default catalog to a business that has never had it (existing businesses on first use, new ones too).
 * Rows are keyed by (tenantId, code) and inserted with skipDuplicates: two screens opening at once, or a second call,
 * never add anything twice. A default the business archived stays archived (it is never re-created).
 */
export async function ensureFaultCatalog(tenantId: string) {
  const ready = async (db: Tx | typeof prisma) => (await db.repairFaultCategory.count({ where: { tenantId, code: { not: null } } })) >= DEFAULT_FAULT_CATALOG.length;
  if (await ready(prisma)) return;
  // One business at a time: the business row is locked, then checked again, so two screens opening the catalog for
  // the first time at once add it once (inserting the same keys side by side would make the database deadlock).
  await transactionWithRetry(async (tx) => {
    await tx.$queryRaw`SELECT id FROM \`Tenant\` WHERE id = ${tenantId} FOR UPDATE`;
    if (await ready(tx)) return;
    await tx.repairFaultCategory.createMany({
      data: DEFAULT_FAULT_CATALOG.map((c, i) => ({ tenantId, code: c.code, sortOrder: (i + 1) * 10 })),
      skipDuplicates: true,
    });
    const cats = await tx.repairFaultCategory.findMany({ where: { tenantId, code: { in: DEFAULT_FAULT_CATALOG.map((c) => c.code) } }, select: { id: true, code: true } });
    const idOf = new Map(cats.map((c) => [c.code, c.id]));
    await tx.repairFault.createMany({
      data: DEFAULT_FAULT_CATALOG.flatMap((c) => c.faults.map((code, i) => ({ tenantId, categoryId: idOf.get(c.code)!, code, sortOrder: (i + 1) * 10 }))),
      skipDuplicates: true,
    });
  });
}

/** What a repair keeps of each reported fault: enough to show it even after the catalog changes. */
export interface ReportedFault {
  id: string;
  code: string | null;
  name: string | null;
}

export const reportedFaultsOf = (raw: string | null | undefined) => parseJson<ReportedFault[]>(raw ?? null, []);

/** Checks the chosen faults belong to the business and returns the copy stored on the repair (in the order given). */
export async function snapshotFaults(db: Tx | typeof prisma, tenantId: string, ids: string[], keep: ReportedFault[] = []): Promise<string | null> {
  const unique = [...new Set(ids)];
  if (!unique.length) return null;
  const rows = await db.repairFault.findMany({ where: { tenantId, id: { in: unique } }, select: { id: true, code: true, name: true, archivedAt: true, enabled: true } });
  const byId = new Map(rows.map((r) => [r.id, r]));
  const kept = new Map(keep.map((k) => [k.id, k]));
  const out: ReportedFault[] = [];
  for (const id of unique) {
    const r = byId.get(id);
    // A fault already on the repair stays as it was, even if it was archived or disabled since.
    if (kept.has(id)) out.push(kept.get(id)!);
    else if (r && !r.archivedAt && r.enabled) out.push({ id: r.id, code: r.code, name: r.name });
    else throw badRequest('Panne inconnue ou désactivée');
  }
  return JSON.stringify(out);
}
