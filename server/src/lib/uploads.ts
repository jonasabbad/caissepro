import { mkdir, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { badRequest, HttpError } from './errors.js';
import { prisma } from './prisma.js';

/** Uploaded files live outside the database, under server/uploads/<tenantId>/, and are served at /uploads/. */
export const UPLOAD_DIR = process.env.UPLOAD_DIR
  ? path.resolve(process.env.UPLOAD_DIR)
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../uploads');
export const UPLOAD_PREFIX = '/uploads/';
export const MAX_IMAGE_BYTES = 2 * 1024 * 1024;

const TYPES: Record<string, { ext: string; magic: (b: Buffer) => boolean }> = {
  'image/webp': { ext: 'webp', magic: (b) => b.subarray(0, 4).toString('ascii') === 'RIFF' && b.subarray(8, 12).toString('ascii') === 'WEBP' },
  'image/jpeg': { ext: 'jpg', magic: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  'image/png': { ext: 'png', magic: (b) => b.subarray(1, 4).toString('ascii') === 'PNG' },
};
const PDF = { ext: 'pdf', magic: (b: Buffer) => b.subarray(0, 5).toString('ascii') === '%PDF-' };
export const MAX_FILE_BYTES = 5 * 1024 * 1024;

/** Decodes a `data:image/...;base64,` URL, checks its type against the file signature and stores it for the tenant. */
export async function saveImage(tenantId: string, dataUrl: string): Promise<string> {
  const m = /^data:(image\/[a-z]+);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  const type = m && TYPES[m[1]];
  if (!m || !type) throw badRequest('Format d’image non pris en charge (WebP, JPEG ou PNG)');
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > MAX_IMAGE_BYTES) throw badRequest('Image trop volumineuse (2 Mo maximum)');
  if (!type.magic(buf)) throw badRequest('Fichier image invalide');
  return storeImage(tenantId, buf, m[1]);
}

/** The image type a file really is, from its first bytes (WebP, JPEG or PNG), or null. */
export function sniffImageType(buf: Buffer): string | null {
  for (const [mime, t] of Object.entries(TYPES)) if (buf.length >= 12 && t.magic(buf)) return mime;
  return null;
}

/** Writes image bytes whose type was already checked, within the business's quota, and returns their URL. */
export async function storeImage(tenantId: string, buf: Buffer, mime: string): Promise<string> {
  const type = TYPES[mime];
  if (!type || !type.magic(buf)) throw badRequest('Fichier image invalide');
  await assertQuota(tenantId, buf.length);
  const dir = path.join(UPLOAD_DIR, tenantId);
  await mkdir(dir, { recursive: true });
  const name = `${randomUUID()}.${type.ext}`;
  await writeFile(path.join(dir, name), buf);
  return `${UPLOAD_PREFIX}${tenantId}/${name}`;
}

/** Width and height read from a PNG, JPEG or WebP header, or null when the header cannot be read. */
export function imageSize(buf: Buffer, mime: string): { width: number; height: number } | null {
  try {
    if (mime === 'image/png') return buf.subarray(12, 16).toString('ascii') === 'IHDR' ? { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) } : null;
    if (mime === 'image/webp') {
      const chunk = buf.subarray(12, 16).toString('ascii');
      if (chunk === 'VP8 ') return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
      if (chunk === 'VP8L') {
        const b = buf.readUInt32LE(21);
        return { width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1 };
      }
      if (chunk === 'VP8X') return { width: buf.readUIntLE(24, 3) + 1, height: buf.readUIntLE(27, 3) + 1 };
      return null;
    }
    if (mime === 'image/jpeg') {
      let i = 2;
      while (i + 9 < buf.length) {
        if (buf[i] !== 0xff) return null;
        const marker = buf[i + 1];
        if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
          i += 2;
          continue;
        }
        const len = buf.readUInt16BE(i + 2);
        // Start of frame (baseline, progressive…), not DHT (C4), JPG (C8) or DAC (CC).
        if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) };
        i += 2 + len;
      }
    }
  } catch {
    return null;
  }
  return null;
}

/** Stores an expense receipt: an image (already resized by the browser) or a PDF, up to 5 MB. */
export async function saveAttachment(tenantId: string, dataUrl: string): Promise<string> {
  if (dataUrl.startsWith('data:image/')) return saveImage(tenantId, dataUrl);
  const m = /^data:application\/pdf;base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!m) throw badRequest('Format de fichier non pris en charge (image ou PDF)');
  const buf = Buffer.from(m[1], 'base64');
  if (buf.length > MAX_FILE_BYTES) throw badRequest('Fichier trop volumineux (5 Mo maximum)');
  if (!PDF.magic(buf)) throw badRequest('Fichier PDF invalide');
  await assertQuota(tenantId, buf.length);
  const dir = path.join(UPLOAD_DIR, tenantId);
  await mkdir(dir, { recursive: true });
  const name = `${randomUUID()}.pdf`;
  await writeFile(path.join(dir, name), buf);
  return `${UPLOAD_PREFIX}${tenantId}/${name}`;
}

/** A file this tenant uploaded, with one of the given extensions. */
export const isOwnUpload = (tenantId: string, url: string, exts: string[]) =>
  new RegExp(`^${UPLOAD_PREFIX}${tenantId}/[0-9a-f-]+\\.(${exts.join('|')})$`).test(url);

/** Removes a file this tenant uploaded; anything else (external URLs, other tenants' files) is left alone. */
export async function removeUpload(tenantId: string, url: string | null | undefined) {
  if (!url?.startsWith(`${UPLOAD_PREFIX}${tenantId}/`)) return;
  const name = path.basename(url);
  await unlink(path.join(UPLOAD_DIR, tenantId, name)).catch(() => undefined);
}

/** An image URL a product may point to: one of the tenant's own uploads, or an external https image. */
export function isAllowedImageUrl(tenantId: string, url: string) {
  return /^https:\/\/\S+$/.test(url) || new RegExp(`^${UPLOAD_PREFIX}${tenantId}/[0-9a-f-]+\\.(webp|jpg|png)$`).test(url);
}


/** CP-18, owner decision D4: 500 MB of files per business (UPLOAD_QUOTA_BYTES changes it). */
const quotaBytes = () => Number(process.env.UPLOAD_QUOTA_BYTES) || 500 * 1024 * 1024;

/** Bytes this business stores now: the sizes of the files in its folder. */
export async function tenantUploadBytes(tenantId: string) {
  const dir = path.join(UPLOAD_DIR, tenantId);
  const names = await readdir(dir).catch(() => [] as string[]);
  let total = 0;
  for (const n of names) total += (await stat(path.join(dir, n)).catch(() => ({ size: 0 }))).size;
  return total;
}

async function assertQuota(tenantId: string, incoming: number) {
  if ((await tenantUploadBytes(tenantId)) + incoming > quotaBytes())
    throw new HttpError(413, `Espace de fichiers plein (${Math.round(quotaBytes() / 1024 / 1024)} Mo par commerce) : supprimez des photos ou des reçus inutiles`, 'UPLOAD_QUOTA');
}

/**
 * CP-18, D4: files of a business that no record points to (product photo, device photo, expense receipt). Listed for
 * the platform admin (npm run uploads:unused), never deleted automatically.
 */
export async function listUnusedUploads(tenantId: string): Promise<{ url: string; bytes: number }[]> {
  const dir = path.join(UPLOAD_DIR, tenantId);
  const names = (await readdir(dir).catch(() => [] as string[])).sort();
  if (!names.length) return [];
  const prefix = `${UPLOAD_PREFIX}${tenantId}/`;
  const [products, units, expenses, replaced] = await Promise.all([
    prisma.product.findMany({ where: { tenantId, imageUrl: { startsWith: prefix } }, select: { imageUrl: true } }),
    prisma.soldUnit.findMany({ where: { tenantId, imageUrl: { startsWith: prefix } }, select: { imageUrl: true } }),
    prisma.expense.findMany({ where: { tenantId, receiptUrl: { startsWith: prefix } }, select: { receiptUrl: true } }),
    // Replaced product photos are kept on purpose (AI integrations): they are not unused.
    prisma.productImageHistory.findMany({ where: { tenantId, url: { startsWith: prefix } }, select: { url: true } }),
  ]);
  const used = new Set([...products.map((r) => r.imageUrl), ...units.map((r) => r.imageUrl), ...expenses.map((r) => r.receiptUrl), ...replaced.map((r) => r.url)]);
  const out: { url: string; bytes: number }[] = [];
  for (const n of names) {
    const url = `${prefix}${n}`;
    if (!used.has(url)) out.push({ url, bytes: (await stat(path.join(dir, n)).catch(() => ({ size: 0 }))).size });
  }
  return out;
}

/**
 * CP-31: expense receipts are private. A PDF (only receipts are PDFs) or a file an expense points to is not served
 * at its public /uploads/ address; the business opens it signed in (GET /api/v1/expenses/receipt-file).
 * Product and device photos stay public: the till shows them as plain images.
 */
export async function isPrivateUpload(rawUrl: string) {
  let p: string;
  try {
    p = path.posix.normalize(decodeURIComponent(rawUrl.split('?')[0]));
  } catch {
    return true;
  }
  const m = /^\/uploads\/([^/]+)\/([^/]+)$/.exec(p);
  if (!m) return true; // only <business>/<file> is ever served
  if (/\.pdf$/i.test(m[2])) return true;
  return !!(await prisma.expense.findFirst({ where: { tenantId: m[1], receiptUrl: `${UPLOAD_PREFIX}${m[1]}/${m[2]}` }, select: { id: true } }));
}

/** The file of a receipt URL of this business, or null. */
export function receiptFile(tenantId: string, url: string) {
  if (!isOwnUpload(tenantId, url, ['webp', 'jpg', 'png', 'pdf'])) return null;
  return path.join(UPLOAD_DIR, tenantId, path.basename(url));
}
