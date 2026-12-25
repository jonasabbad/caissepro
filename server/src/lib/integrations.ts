import { createHash, randomBytes } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { prisma, Prisma } from './prisma.js';
import { badRequest, forbidden, HttpError, notFound, unauthorized } from './errors.js';
import { parseJson, serialize } from './serialize.js';
import { FailureLimiter, clientIp } from './rateLimit.js';
import { subscriptionState } from './auth.js';
import { resolveStoreId } from './tenant.js';
import { imageSize, sniffImageType, storeImage } from './uploads.js';
import { createProduct } from '../routes/products.js';
import { ACCESS_PREFIX, MCP_PATH } from './oauth.js';
import { visibleTo } from '../routes/categories.js';

/**
 * AI integrations (ChatGPT actions, MCP clients): a business gives an outside assistant a key that may read its
 * catalog, add products and set their photos — nothing else. No route here deletes a product, changes a price or a
 * stock level of an existing product, or reaches another business. Every call is written to IntegrationAuditLog.
 *
 * Only the businesses named in AI_INTEGRATIONS_TENANTS (slugs or ids, comma separated; "*" = all, for development)
 * see the module; for every other business the admin pages and the API answer 404.
 */

// ─── Scopes ─────────────────────────────────────────────────────────────────
export const SCOPES = [
  'products:read', // list and read products (no purchase price)
  'products:read_cost', // also see purchase prices
  'brands:read',
  'categories:read',
  'products:create', // add new products (no price and no stock unless the two scopes below)
  'products:set_price', // give prices to the products it adds
  'products:set_stock', // give an initial stock to the products it adds
  'images:write', // add or replace a product photo (the old photo is kept)
] as const;
export type Scope = (typeof SCOPES)[number];
export const DEFAULT_SCOPES: Scope[] = ['products:read', 'brands:read', 'categories:read', 'products:create', 'images:write'];
export const cleanScopes = (input: unknown): Scope[] => [...new Set((Array.isArray(input) ? input : []).filter((s): s is Scope => SCOPES.includes(s as Scope)))];

// ─── Which businesses have the module ──────────────────────────────────────
export function aiIntegrationsEnabled(tenant: { id: string; slug: string } | null | undefined) {
  if (!tenant) return false;
  const list = (process.env.AI_INTEGRATIONS_TENANTS ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return list.includes('*') || list.includes(tenant.slug.toLowerCase()) || list.includes(tenant.id.toLowerCase());
}
/** 404 for a business without the module: it does not exist for them. */
export async function assertModule(tenantId: string) {
  const t = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { id: true, slug: true } });
  if (!aiIntegrationsEnabled(t)) throw new HttpError(404, 'Introuvable', 'NOT_FOUND');
}

// ─── Keys ───────────────────────────────────────────────────────────────────
/** Active integrations a business may have at once (keys and sign-ins together). */
export const MAX_ACTIVE_INTEGRATIONS = 10;
export const KEY_PREFIX = 'cpk_';
export const hashKey = (key: string) => createHash('sha256').update(key, 'utf8').digest('hex');
/** A new random key (256 bits), its visible prefix and its hash. The key itself is never stored. */
export function newKey() {
  const key = KEY_PREFIX + randomBytes(32).toString('base64url');
  return { key, prefix: key.slice(0, 12), hash: hashKey(key) };
}

// ─── Limits ─────────────────────────────────────────────────────────────────
const MIN = 60_000;
/** Wrong or revoked keys, per client address: 30 in 15 minutes, then refused. */
export const keyFailures = new FailureLimiter(30, 15 * MIN);
/** Calls per key: 120 a minute. */
export const callLimiter = new FailureLimiter(Number(process.env.AI_INTEGRATIONS_RATE_PER_MIN) || 120, MIN);
/** Products added or photos set, per key: 30 a minute… */
export const writeLimiter = new FailureLimiter(30, MIN);
/** …and 500 a day. */
export const dailyWriteLimiter = new FailureLimiter(500, 24 * 60 * MIN);
function count(limiter: FailureLimiter, key: string) {
  limiter.check(key);
  limiter.fail(key);
}

// ─── Who is calling ─────────────────────────────────────────────────────────
export interface IntegrationContext {
  id: string;
  tenantId: string;
  name: string;
  scopes: Scope[];
  createdById: string;
  readOnly: boolean; // the business's subscription has expired: reads only
  baseUrl: string;
}
declare module 'fastify' {
  interface FastifyRequest {
    integration?: IntegrationContext;
    /** What the audit log records for this call (set by the handler). */
    audit?: { action: string; entityId?: string | null; detail?: unknown; statusCode?: number };
  }
}

/** The key from `Authorization: Bearer cpk_…` or `X-API-Key: cpk_…`. */
function keyOf(req: FastifyRequest) {
  const auth = req.headers.authorization;
  if (auth?.startsWith('Bearer ')) return auth.slice(7).trim();
  const h = req.headers['x-api-key'];
  return typeof h === 'string' ? h.trim() : '';
}

export function publicBaseUrl(req: FastifyRequest) {
  const fixed = process.env.PUBLIC_URL?.replace(/\/+$/, '');
  if (fixed) return fixed;
  const host = String(req.headers['x-forwarded-host'] ?? req.headers.host ?? 'localhost').split(',')[0].trim();
  // The host's proxy ends HTTPS before the app, which then sees plain http: a public name is always https (ChatGPT
  // accepts nothing else, and compares the address exactly). Local addresses keep the protocol of the request.
  const local = /^(localhost|\[|\d+\.\d+\.\d+\.\d+)/i.test(host);
  return `${local ? req.protocol : 'https'}://${host}`;
}

/** Checks the key and sets req.integration; refuses (401/403/404/429) otherwise. */
export async function authenticateIntegration(req: FastifyRequest) {
  const ip = clientIp(req);
  keyFailures.check(`ip:${ip}`);
  const key = keyOf(req);
  const now = new Date();
  let row;
  if (key.startsWith(ACCESS_PREFIX) && key.length >= 40 && key.length <= 80) {
    // An OAuth access token (ChatGPT MCP connector, lib/oauth.ts): valid one hour, for the MCP endpoint only.
    const token = await prisma.oAuthToken.findUnique({ where: { tokenHash: hashKey(key) } });
    if (!token || token.kind !== 'access' || token.revokedAt || token.expiresAt <= now) {
      keyFailures.fail(`ip:${ip}`);
      throw unauthorized(token && token.expiresAt <= now ? 'Jeton d’accès expiré' : 'Jeton d’accès invalide');
    }
    if (req.url.split('?')[0] !== MCP_PATH) throw unauthorized('Ce jeton ne vaut que pour le serveur MCP');
    row = await prisma.integration.findFirst({ where: { id: token.integrationId, tenantId: token.tenantId } });
    if (!row || row.status !== 'active') throw unauthorized('Intégration révoquée');
  } else {
    if (!key.startsWith(KEY_PREFIX) || key.length < 40 || key.length > 80) {
      keyFailures.fail(`ip:${ip}`);
      throw unauthorized('Clé d’intégration manquante ou invalide');
    }
    row = await prisma.integration.findUnique({ where: { keyHash: hashKey(key) } });
    if (!row || row.status !== 'active' || (row.expiresAt && row.expiresAt <= now)) {
      keyFailures.fail(`ip:${ip}`);
      throw unauthorized(row?.status === 'revoked' ? 'Clé d’intégration révoquée' : row ? 'Clé d’intégration expirée' : 'Clé d’intégration invalide');
    }
  }
  await openContext(req, row);
}

/** Sets req.integration for an active integration: module on for the business, subscription, call limit. */
export async function openContext(req: FastifyRequest, row: Prisma.IntegrationGetPayload<object>) {
  const now = new Date();
  const tenant = await prisma.tenant.findUnique({ where: { id: row.tenantId }, select: { id: true, slug: true, status: true, plan: true, subscriptionExpiresAt: true } });
  if (!tenant || !aiIntegrationsEnabled(tenant)) throw new HttpError(404, 'Introuvable', 'NOT_FOUND');
  const state = subscriptionState(tenant);
  req.integration = {
    id: row.id,
    tenantId: row.tenantId,
    name: row.name,
    scopes: cleanScopes(parseJson<string[]>(row.scopes, [])),
    createdById: row.createdById,
    readOnly: state !== 'ok',
    baseUrl: publicBaseUrl(req),
  };
  if (state === 'blocked') throw forbidden('Abonnement suspendu : contactez le support', 'SUBSCRIPTION_BLOCKED');
  count(callLimiter, row.id);
  if (!row.lastUsedAt || now.getTime() - row.lastUsedAt.getTime() > MIN) await prisma.integration.update({ where: { id: row.id }, data: { lastUsedAt: now } });
}

export function requireScope(ctx: IntegrationContext, scope: Scope) {
  if (!ctx.scopes.includes(scope)) throw forbidden(`Cette intégration n’a pas la permission « ${scope} »`, 'SCOPE_REQUIRED');
}
function requireWrite(ctx: IntegrationContext, scope: Scope) {
  requireScope(ctx, scope);
  if (ctx.readOnly) throw forbidden('Abonnement expiré : consultation seule', 'SUBSCRIPTION_EXPIRED');
  count(writeLimiter, ctx.id);
  count(dailyWriteLimiter, ctx.id);
}

// ─── Audit ──────────────────────────────────────────────────────────────────
const outcomeOf = (code: number) => (code < 400 ? 'ok' : [401, 403, 404, 429].includes(code) ? 'denied' : 'error');
const short = (v: unknown) => {
  if (v === undefined || v === null) return null;
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s.length > 1000 ? `${s.slice(0, 1000)}…` : s;
};
export async function writeAudit(entry: {
  tenantId: string;
  integrationId: string;
  action: string;
  statusCode: number;
  method?: string;
  path?: string;
  entityId?: string | null;
  detail?: unknown;
  ip?: string;
  userId?: string;
}) {
  try {
    await prisma.integrationAuditLog.create({
      data: {
        tenantId: entry.tenantId,
        integrationId: entry.integrationId,
        action: entry.action.slice(0, 60),
        method: entry.method ?? null,
        path: entry.path?.slice(0, 200) ?? null,
        statusCode: entry.statusCode,
        outcome: outcomeOf(entry.statusCode),
        entityId: entry.entityId ?? null,
        detail: short(entry.detail),
        ip: entry.ip?.slice(0, 64) ?? null,
        userId: entry.userId ?? null,
      },
    });
  } catch (e) {
    console.error('[integrations] audit write failed', e);
  }
}

// ─── What an integration sees of a product ──────────────────────────────────
type ProductRow = Prisma.ProductGetPayload<{ include: { category: true; brand: { select: { id: true; name: true } } } }>;
const absolute = (ctx: IntegrationContext, url: string | null) => (url && url.startsWith('/') ? `${ctx.baseUrl}${url}` : url);
export function presentProduct(ctx: IntegrationContext, p: ProductRow) {
  const out: Record<string, unknown> = {
    id: p.id,
    name: p.name,
    sku: p.sku,
    barcode: p.barcode,
    description: p.description,
    brand: p.brand ? { id: p.brand.id, name: p.brand.name } : null,
    category: p.category ? { id: p.category.id, name: p.category.name } : null,
    retailPrice: serialize(p.retailPrice),
    stockQuantity: p.stockQuantity,
    status: p.status,
    specs: parseJson<Record<string, unknown> | null>(p.variants, null),
    imageUrl: absolute(ctx, p.imageUrl),
    warranty: p.warrantyValue && p.warrantyUnit ? { value: p.warrantyValue, unit: p.warrantyUnit } : null,
    createdAt: p.createdAt.toISOString(),
    updatedAt: p.updatedAt.toISOString(),
  };
  if (ctx.scopes.includes('products:read_cost')) out.costPrice = serialize(p.costPrice);
  return out;
}
const include = { category: true, brand: { select: { id: true, name: true } } } as const;

// ─── Actions (shared by the REST API and the MCP tools) ─────────────────────
export const listProductsInput = z.object({
  q: z.string().trim().max(100).optional(),
  brandId: z.string().max(40).optional(),
  categoryId: z.string().max(40).optional(),
  barcode: z.string().trim().max(64).optional(),
  includeArchived: z.preprocess((v) => v === true || v === 'true' || v === '1', z.boolean()).optional(),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});
export async function listProducts(ctx: IntegrationContext, raw: unknown) {
  requireScope(ctx, 'products:read');
  const q = listProductsInput.parse(raw ?? {});
  const where: Prisma.ProductWhereInput = {
    tenantId: ctx.tenantId,
    ...(q.includeArchived ? {} : { status: { not: 'archived' } }),
    ...(q.brandId && { brandId: q.brandId }),
    ...(q.categoryId && { categoryId: q.categoryId }),
    ...(q.barcode && { barcode: q.barcode }),
    ...(q.q && { OR: [{ name: { contains: q.q } }, { sku: { contains: q.q } }, { barcode: { contains: q.q } }] }),
  };
  const [rows, total] = await Promise.all([
    prisma.product.findMany({ where, include, orderBy: { name: 'asc' }, skip: (q.page - 1) * q.limit, take: q.limit }),
    prisma.product.count({ where }),
  ]);
  return { products: rows.map((p) => presentProduct(ctx, p)), page: q.page, limit: q.limit, total };
}

export async function getProduct(ctx: IntegrationContext, id: string) {
  requireScope(ctx, 'products:read');
  const p = await prisma.product.findFirst({ where: { id: String(id), tenantId: ctx.tenantId }, include });
  if (!p) throw notFound('Produit', String(id));
  return { product: presentProduct(ctx, p) };
}

export async function listBrands(ctx: IntegrationContext) {
  requireScope(ctx, 'brands:read');
  const rows = await prisma.brand.findMany({ where: { tenantId: ctx.tenantId }, orderBy: { name: 'asc' }, select: { id: true, name: true } });
  return { brands: rows };
}

export async function listCategories(ctx: IntegrationContext) {
  requireScope(ctx, 'categories:read');
  const rows = await visibleTo(ctx.tenantId);
  return { categories: rows.map((c) => ({ id: c.id, name: c.name, builtIn: c.builtIn })) };
}

const specValue = z.union([z.string().max(200), z.number(), z.boolean()]);
export const createProductInput = z
  .object({
    name: z.string().trim().min(1, 'Le nom est obligatoire').max(200),
    description: z.string().max(5000).optional().nullable(),
    barcode: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9\-._]{3,64}$/, 'Code-barres invalide')
      .optional()
      .nullable(),
    sku: z.string().trim().max(64).optional().nullable(),
    categoryId: z.string().max(40).optional().nullable(),
    brandId: z.string().max(40).optional().nullable(),
    specs: z
      .record(z.string().max(60), specValue)
      .refine((r) => Object.keys(r).length <= 30, 'Trop de caractéristiques (30 au plus)')
      .optional()
      .nullable(),
    warrantyValue: z.coerce.number().int().min(1).max(3650).optional().nullable(),
    warrantyUnit: z.enum(['day', 'month', 'year']).optional().nullable(),
    retailPrice: z.coerce.number().min(0).max(10_000_000).optional(),
    costPrice: z.coerce.number().min(0).max(10_000_000).optional(),
    stockQuantity: z.coerce.number().int().min(0).max(100_000).optional(),
  })
  .strict();
export async function addProduct(ctx: IntegrationContext, raw: unknown) {
  const input = createProductInput.parse(raw ?? {});
  requireScope(ctx, 'products:create');
  if ((input.retailPrice !== undefined || input.costPrice !== undefined) && !ctx.scopes.includes('products:set_price'))
    throw forbidden('Cette intégration ne peut pas fixer de prix (permission « products:set_price »)', 'SCOPE_REQUIRED');
  if (input.stockQuantity !== undefined && input.stockQuantity > 0 && !ctx.scopes.includes('products:set_stock'))
    throw forbidden('Cette intégration ne peut pas fixer de stock (permission « products:set_stock »)', 'SCOPE_REQUIRED');
  requireWrite(ctx, 'products:create');
  const storeId = await resolveStoreId(ctx.tenantId, null);
  const created = await prisma.$transaction((tx) =>
    createProduct(tx, ctx.tenantId, storeId, ctx.createdById, {
      name: input.name,
      description: input.description ?? null,
      barcode: input.barcode ?? null,
      sku: input.sku ?? null,
      categoryId: input.categoryId ?? null,
      brandId: input.brandId ?? null,
      variants: input.specs ?? null,
      warrantyValue: input.warrantyValue ?? null,
      warrantyUnit: input.warrantyUnit ?? null,
      costPrice: input.costPrice ?? 0,
      retailPrice: input.retailPrice ?? 0,
      stockQuantity: input.stockQuantity ?? 0,
      isTracked: true,
    } as Parameters<typeof createProduct>[4]),
  );
  const p = await prisma.product.findUniqueOrThrow({ where: { id: created.id }, include });
  return { product: presentProduct(ctx, p) };
}

// ─── Photos ─────────────────────────────────────────────────────────────────
export const MAX_INTEGRATION_IMAGE_BYTES = 5 * 1024 * 1024;
const MIN_SIDE = 32;
const MAX_SIDE = 8000;
export const setImageInput = z
  .object({
    dataUrl: z.string().max(8 * 1024 * 1024).optional(),
    imageUrl: z.string().url().max(2000).optional(),
    // What a ChatGPT action receives for a file of the conversation (download_link expires after a few minutes).
    openaiFileIdRefs: z
      .array(z.union([z.string(), z.object({ name: z.string().optional(), id: z.string().optional(), mime_type: z.string().optional(), download_link: z.string().url() })]))
      .max(1)
      .optional(),
  })
  .strict();

/** Hosts an image may be downloaded from: ChatGPT's file links by default (AI_INTEGRATIONS_IMAGE_HOSTS overrides). */
function allowedHosts() {
  return (process.env.AI_INTEGRATIONS_IMAGE_HOSTS ?? 'oaiusercontent.com')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
}
export function isAllowedImageHost(raw: string) {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443')) return false;
  const host = u.hostname.toLowerCase();
  if (/^[\d.]+$/.test(host) || host.includes(':')) return false; // no IP addresses
  return allowedHosts().some((h) => host === h || host.endsWith(`.${h}`));
}

async function download(url: string): Promise<Buffer> {
  if (!isAllowedImageHost(url)) throw badRequest('Adresse d’image non autorisée (seuls les fichiers de ChatGPT sont acceptés)');
  let res: Response;
  try {
    res = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(15_000) });
  } catch {
    throw badRequest('Image impossible à télécharger');
  }
  if (!res.ok || !res.body) throw badRequest(`Image impossible à télécharger (${res.status})`);
  const declared = Number(res.headers.get('content-length') || 0);
  if (declared > MAX_INTEGRATION_IMAGE_BYTES) throw badRequest('Image trop volumineuse (5 Mo maximum)');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > MAX_INTEGRATION_IMAGE_BYTES) throw badRequest('Image trop volumineuse (5 Mo maximum)');
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

/** Checks image bytes: a real WebP, JPEG or PNG (by its content, not its name), 5 MB at most, 32 to 8000 px a side. */
export function checkImage(buf: Buffer, declared?: string | null) {
  if (!buf.length) throw badRequest('Image vide');
  if (buf.length > MAX_INTEGRATION_IMAGE_BYTES) throw badRequest('Image trop volumineuse (5 Mo maximum)');
  const mime = sniffImageType(buf);
  if (!mime) throw badRequest('Format d’image non pris en charge (WebP, JPEG ou PNG)');
  if (declared && declared !== mime && !(declared === 'image/jpg' && mime === 'image/jpeg')) throw badRequest('Le type déclaré ne correspond pas au contenu de l’image');
  const size = imageSize(buf, mime);
  if (!size) throw badRequest('Fichier image invalide');
  if (size.width < MIN_SIDE || size.height < MIN_SIDE || size.width > MAX_SIDE || size.height > MAX_SIDE)
    throw badRequest(`Dimensions d’image refusées (${size.width}×${size.height} : entre ${MIN_SIDE} et ${MAX_SIDE} px par côté)`);
  return { mime, ...size };
}

export async function setProductImage(ctx: IntegrationContext, productId: string, raw: unknown) {
  const input = setImageInput.parse(raw ?? {});
  const sources = [input.dataUrl, input.imageUrl, input.openaiFileIdRefs?.length ? 'ref' : undefined].filter(Boolean);
  if (sources.length !== 1) throw badRequest('Donnez une seule image : dataUrl, imageUrl ou openaiFileIdRefs');
  requireScope(ctx, 'images:write');
  const product = await prisma.product.findFirst({ where: { id: String(productId), tenantId: ctx.tenantId } });
  if (!product) throw notFound('Produit', String(productId));
  requireWrite(ctx, 'images:write');

  let buf: Buffer;
  let declared: string | null = null;
  if (input.dataUrl) {
    const m = /^data:(image\/[a-z]+);base64,([A-Za-z0-9+/=\s]+)$/.exec(input.dataUrl);
    if (!m) throw badRequest('dataUrl invalide (data:image/…;base64,…)');
    declared = m[1];
    buf = Buffer.from(m[2].replace(/\s+/g, ''), 'base64');
  } else if (input.imageUrl) {
    buf = await download(input.imageUrl);
  } else {
    const ref = input.openaiFileIdRefs![0];
    if (typeof ref === 'string') throw badRequest('Lien de fichier ChatGPT manquant');
    declared = ref.mime_type ?? null;
    buf = await download(ref.download_link);
  }
  const info = checkImage(buf, declared);
  const url = await storeImage(ctx.tenantId, buf, info.mime);
  // The previous photo is kept (file and history row): replacing never deletes an image.
  await prisma.$transaction(async (tx) => {
    if (product.imageUrl) await tx.productImageHistory.create({ data: { tenantId: ctx.tenantId, productId: product.id, url: product.imageUrl, replacedBy: `integration:${ctx.id}` } });
    await tx.product.update({ where: { id: product.id }, data: { imageUrl: url } });
  });
  const p = await prisma.product.findUniqueOrThrow({ where: { id: product.id }, include });
  return { product: presentProduct(ctx, p), image: { url: absolute(ctx, url), width: info.width, height: info.height, bytes: buf.length }, previousImageKept: !!product.imageUrl };
}

export async function productImages(ctx: IntegrationContext, productId: string) {
  requireScope(ctx, 'products:read');
  const product = await prisma.product.findFirst({ where: { id: String(productId), tenantId: ctx.tenantId }, select: { id: true, imageUrl: true } });
  if (!product) throw notFound('Produit', String(productId));
  const history = await prisma.productImageHistory.findMany({ where: { tenantId: ctx.tenantId, productId: product.id }, orderBy: { createdAt: 'desc' } });
  return { current: absolute(ctx, product.imageUrl), previous: history.map((h) => ({ url: absolute(ctx, h.url), replacedAt: h.createdAt.toISOString() })) };
}
