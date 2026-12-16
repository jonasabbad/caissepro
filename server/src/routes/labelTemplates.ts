import type { FastifyInstance } from 'fastify';
import { prisma } from '../lib/prisma.js';
import { notFound } from '../lib/errors.js';
import { parseJson, serialize } from '../lib/serialize.js';
import { authed, ok, type Req } from '../lib/route.js';
import { qStr } from '../lib/pagination.js';

export const SOLD_UNITS = '__sold_units__';
/** Products without a category share this template. */
export const NO_CATEGORY = '__products__';

/** Layout defaults of a 50 × 25 mm thermal label (observed on the original). */
const BASE_LAYOUT = {
  width: 50,
  height: 25,
  fontSize: 10,
  showBarcode: true,
  showPrice: true,
  showName: true,
  showSku: false,
  showCategory: false,
  barcodeType: 'code128', // products and devices use barcodes; QR codes are reserved for repair tracking
  orientation: 'landscape',
  // Layout used by previews and printing (millimetres / points).
  paddingX: 2,
  paddingY: 1,
  lineSpacing: 1.1,
  priceSize: 10,
  barcodeHeight: 8,
  textPosition: 'above', // text above or below the barcode
  align: 'start', // start | center
  paper: 'roll', // roll: one label per row of the roll; sheet: A4 sheet of labels
  columns: 1,
  rows: 1, // sheet only
  gapX: 2,
  gapY: 2,
  sheetMarginX: 7,
  sheetMarginY: 10,
};
/** Allowed range or values of each layout setting. */
const LIMITS: Record<string, [number, number] | string[]> = {
  width: [15, 210],
  height: [10, 297],
  fontSize: [5, 20],
  priceSize: [5, 24],
  paddingX: [0, 10],
  paddingY: [0, 10],
  lineSpacing: [0.8, 2],
  barcodeHeight: [3, 40],
  columns: [1, 6],
  rows: [1, 30],
  gapX: [0, 20],
  gapY: [0, 20],
  sheetMarginX: [0, 30],
  sheetMarginY: [0, 30],
  textPosition: ['above', 'below'],
  align: ['start', 'center'],
  paper: ['roll', 'sheet'],
  barcodeType: ['code128', 'ean13'],
  sizeMode: ['shared', 'own'],
  orientation: ['landscape', 'portrait'],
};
const PRODUCT_FLAGS = { includeQr: false, includeName: true, includeImei: false, includePrice: true, includeCondition: false, includeSpecs: false, includeCompany: false, includeBarcode: true };
const UNIT_FLAGS = { includeQr: false, includeName: true, includeImei: true, includePrice: true, includeCondition: true, includeSpecs: true, includeCompany: true, includeBarcode: true };
// Products default to compact 40 × 25 mm stickers, phones to 50 × 25 mm.
const PRODUCT_LAYOUT = { width: 40, height: 25, fontSize: 7.5, priceSize: 10, barcodeHeight: 8 };
const UNIT_LAYOUT = { width: 50, height: 25, fontSize: 8.5, priceSize: 9.5, barcodeHeight: 7 };
const defaults = (categoryId: string) =>
  categoryId === SOLD_UNITS ? { ...BASE_LAYOUT, ...UNIT_LAYOUT, ...UNIT_FLAGS } : { ...BASE_LAYOUT, ...PRODUCT_LAYOUT, ...PRODUCT_FLAGS };

/**
 * A shop has one roll in its label printer: product categories use the label set up for phones, existing categories
 * and those created later alike, unless a category was given a size of its own (`sizeMode: 'own'`).
 */
const PAPER_KEYS = ['width', 'height', 'paddingX', 'paddingY', 'paper', 'columns', 'rows', 'gapX', 'gapY', 'sheetMarginX', 'sheetMarginY'] as const;
const DESIGN_KEYS = ['fontSize', 'priceSize', 'lineSpacing', 'barcodeHeight', 'textPosition', 'align'] as const;
type Config = Record<string, unknown>;
const pick = (c: Config, keys: readonly string[]) => Object.fromEntries(keys.map((k) => [k, c[k]]));
/** Saved before `sizeMode` existed: a size that was never ours was chosen by the shop, and stays. */
const shipped = (c: Config) => c.paper === 'roll' && c.columns === 1 && c.height === 25 && (c.width === 40 || c.width === 50);

/** Only layout settings and the include/hide/show switches are stored. */
function pickConfig(body: Record<string, unknown> | undefined) {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(body ?? {})) {
    if (/^(include|hide|show)[A-Z]/.test(k) && typeof v === 'boolean') out[k] = v;
    else if (k in BASE_LAYOUT || k in LIMITS) {
      const lim = LIMITS[k];
      if (Array.isArray(lim) && typeof lim[0] === 'number' && typeof v === 'number' && Number.isFinite(v)) out[k] = Math.min(lim[1] as number, Math.max(lim[0] as number, v));
      else if (Array.isArray(lim) && typeof lim[0] === 'string' && typeof v === 'string' && (lim as string[]).includes(v)) out[k] = v;
      else if (!lim && (typeof v === 'number' || typeof v === 'string')) out[k] = v;
    }
  }
  return out;
}

type Row = Awaited<ReturnType<typeof prisma.labelTemplate.findFirstOrThrow>>;
/** The defaults of a name that is not a category, never saved (H-11). */
const virtualDefault = (tenantId: string, categoryId: string): Row => ({
  id: '',
  tenantId,
  categoryId: categoryId.slice(0, 64),
  name: 'Product Template',
  template: JSON.stringify(defaults(categoryId)),
  isDefault: true,
  brand: null,
  deviceType: null,
  createdAt: new Date(0),
  updatedAt: new Date(0),
} as Row);
/**
 * The row with its config both nested under `template` and spread at the top level, as the original returns it.
 * `phones`: the saved phone template, whose label product categories share.
 */
const present = (r: Row, phones?: Row | null) => {
  // Older rows lack newer settings: the defaults fill them, so every screen reads one complete configuration.
  const cfg: Config = { ...defaults(r.categoryId), ...parseJson<Config>(r.template, {}) };
  if (r.categoryId === SOLD_UNITS) delete cfg.sizeMode;
  else {
    const own = cfg.sizeMode === 'own' || (cfg.sizeMode === undefined && !r.isDefault && !shipped(cfg));
    const label: Config | null = phones ? { ...defaults(SOLD_UNITS), ...parseJson<Config>(phones.template, {}) } : null;
    cfg.sizeMode = own ? 'own' : 'shared';
    cfg.sharedLabel = label && pick(label, PAPER_KEYS);
    // A category never touched also takes the text sizes and alignment; one that was designed keeps its design.
    if (label && !own) Object.assign(cfg, pick(label, r.isDefault ? [...PAPER_KEYS, ...DESIGN_KEYS] : PAPER_KEYS));
  }
  const { template: _t, ...rest } = r;
  return serialize({ ...rest, template: cfg, ...cfg });
};

export default async function labelTemplateRoutes(app: FastifyInstance) {
  authed(app);

  const findBase = (tenantId: string, categoryId: string) => prisma.labelTemplate.findFirst({ where: { tenantId, categoryId, brand: null, deviceType: null } });
  /** The phone template once the shop saved it; before that, products keep their own defaults. */
  const savedPhones = (tenantId: string) => prisma.labelTemplate.findFirst({ where: { tenantId, categoryId: SOLD_UNITS, brand: null, deviceType: null, isDefault: false } });
  /** Lazily creates the default template of a category (the original does the same on first read). */
  async function getOrCreate(tenantId: string, categoryId: string) {
    const existing = await findBase(tenantId, categoryId);
    if (existing) return existing;
    return prisma.labelTemplate.create({
      data: {
        tenantId,
        categoryId,
        name: categoryId === SOLD_UNITS ? 'Sold Units Template' : 'Product Template',
        template: JSON.stringify(defaults(categoryId)),
        isDefault: true,
      },
    });
  }

  app.get('/label-templates', async (req) => {
    const rows = await prisma.labelTemplate.findMany({ where: { tenantId: req.auth.tenantId, categoryId: { not: SOLD_UNITS }, isDefault: false }, orderBy: { createdAt: 'asc' } });
    const phones = await savedPhones(req.auth.tenantId);
    return ok({ templates: rows.map((r) => present(r, phones)) });
  });

  // ── Device labels: one default plus optional variants per brand and/or device type ──
  app.get('/label-templates/sold-units/variants', async (req) => {
    const rows = await prisma.labelTemplate.findMany({
      where: { tenantId: req.auth.tenantId, categoryId: SOLD_UNITS, OR: [{ brand: { not: null } }, { deviceType: { not: null } }] },
      orderBy: [{ brand: 'asc' }, { deviceType: 'asc' }],
    });
    return ok({ variants: rows.map((r) => present(r)) });
  });

  /** Most specific match wins: brand + type, then brand, then type, then the default. */
  app.get('/label-templates/sold-units/resolve', async (req: Req<unknown, Record<string, string>>) => {
    const brand = qStr(req.query.brand);
    const deviceType = qStr(req.query.deviceType);
    const variants = await prisma.labelTemplate.findMany({ where: { tenantId: req.auth.tenantId, categoryId: SOLD_UNITS } });
    const pick =
      (brand && deviceType && variants.find((v) => v.brand === brand && v.deviceType === deviceType)) ||
      (brand && variants.find((v) => v.brand === brand && !v.deviceType)) ||
      (deviceType && variants.find((v) => !v.brand && v.deviceType === deviceType)) ||
      (await getOrCreate(req.auth.tenantId, SOLD_UNITS));
    return ok({ template: present(pick) });
  });

  app.put('/label-templates/sold-units/variants', async (req: Req<Record<string, unknown>>) => {
    const brand = qStr(req.body?.brand as string) ?? null;
    const deviceType = qStr(req.body?.deviceType as string) ?? null;
    const base = await getOrCreate(req.auth.tenantId, SOLD_UNITS);
    const config = { ...parseJson<Record<string, unknown>>(base.template, {}), ...pickConfig(req.body) };
    const existing = await prisma.labelTemplate.findFirst({ where: { tenantId: req.auth.tenantId, categoryId: SOLD_UNITS, brand, deviceType } });
    const row = existing
      ? await prisma.labelTemplate.update({ where: { id: existing.id }, data: { template: JSON.stringify(config) } })
      : await prisma.labelTemplate.create({
          data: { tenantId: req.auth.tenantId, categoryId: SOLD_UNITS, brand, deviceType, name: [brand, deviceType].filter(Boolean).join(' · ') || 'Sold Units Template', template: JSON.stringify(config) },
        });
    return ok({ template: present(row) });
  });

  app.delete('/label-templates/sold-units/variants/:id', async (req: Req<unknown, unknown, { id: string }>) => {
    const row = await prisma.labelTemplate.findFirst({ where: { id: req.params.id, tenantId: req.auth.tenantId, categoryId: SOLD_UNITS, isDefault: false } });
    if (!row) throw notFound('Label template', req.params.id);
    await prisma.labelTemplate.delete({ where: { id: row.id } });
    return ok({ deleted: true });
  });

  // ── Per category (and the device default under "__sold_units__") ──
  /**
   * H-11: a template belongs to the phone label, to products without a category, or to a category this business can
   * use (its own or a built-in one). Any other name is read as the defaults, without creating a row, and not saved.
   */
  async function isKnownKey(tenantId: string, key: string) {
    if (key === SOLD_UNITS || key === NO_CATEGORY) return true;
    if (key.length > 64) return false;
    return !!(await prisma.category.findFirst({ where: { id: key, OR: [{ tenantId }, { tenantId: null }] }, select: { id: true } }));
  }
  async function getForWrite(tenantId: string, key: string) {
    if (!(await isKnownKey(tenantId, key))) throw notFound('Category', key.slice(0, 64));
    return getOrCreate(tenantId, key);
  }

  app.get('/label-templates/:categoryId', async (req: Req<unknown, unknown, { categoryId: string }>) => {
    const { tenantId } = req.auth;
    const key = req.params.categoryId;
    const row = (await isKnownKey(tenantId, key))
      ? await getOrCreate(tenantId, key)
      : ((await findBase(tenantId, key.slice(0, 191))) ?? virtualDefault(tenantId, key));
    return ok({ template: present(row, await savedPhones(tenantId)) });
  });

  app.put('/label-templates/:categoryId', async (req: Req<Record<string, unknown>, unknown, { categoryId: string }>) => {
    const row = await getForWrite(req.auth.tenantId, req.params.categoryId);
    const config = { ...parseJson<Record<string, unknown>>(row.template, {}), ...pickConfig(req.body) };
    const updated = await prisma.labelTemplate.update({ where: { id: row.id }, data: { template: JSON.stringify(config), isDefault: false } });
    return ok({ template: present(updated, await savedPhones(req.auth.tenantId)) });
  });

  app.post('/label-templates/:categoryId/reset', async (req: Req<unknown, unknown, { categoryId: string }>) => {
    const row = await getForWrite(req.auth.tenantId, req.params.categoryId);
    const updated = await prisma.labelTemplate.update({ where: { id: row.id }, data: { template: JSON.stringify(defaults(req.params.categoryId)), isDefault: true } });
    return ok({ template: present(updated, await savedPhones(req.auth.tenantId)) });
  });
}
