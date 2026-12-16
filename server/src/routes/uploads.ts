import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authed, ok, type Req } from '../lib/route.js';
import { saveAttachment, saveImage } from '../lib/uploads.js';
import { uploadLimit } from '../lib/rateLimit.js';

const imageSchema = z.object({ dataUrl: z.string().min(1) });
/** A 5 MB file as base64 text (4/3 larger) in JSON, with room to spare (CP-37). */
const UPLOAD_BODY_LIMIT = 8 * 1024 * 1024;

export default async function uploadRoutes(app: FastifyInstance) {
  authed(app);

  /** Stores an already-resized image (the browser compresses it first) and returns its URL. */
  app.post('/uploads/images', { bodyLimit: UPLOAD_BODY_LIMIT }, async (req: Req<z.infer<typeof imageSchema>>) => {
    const { dataUrl } = imageSchema.parse(req.body);
    uploadLimit(req.auth.tenantId);
    return ok({ url: await saveImage(req.auth.tenantId, dataUrl) });
  });

  /** Expense receipts: image or PDF. */
  app.post('/uploads/files', { bodyLimit: UPLOAD_BODY_LIMIT }, async (req: Req<z.infer<typeof imageSchema>>) => {
    const { dataUrl } = imageSchema.parse(req.body);
    uploadLimit(req.auth.tenantId);
    return ok({ url: await saveAttachment(req.auth.tenantId, dataUrl) });
  });
}
