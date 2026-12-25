import { oauthWellKnownRoutes } from './routes/oauth.js';
import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { ZodError } from 'zod';
import { HttpError } from './lib/errors.js';
import { Prisma } from './lib/prisma.js';
import { routes } from './routes/index.js';
import { UPLOAD_DIR, isPrivateUpload } from './lib/uploads.js';
import { hideMoney } from './lib/moneyVisibility.js';
import { CLIENT_HINTS } from './lib/deviceModel.js';
import { mkdirSync } from 'node:fs';

/**
 * H-07: the page may load scripts, styles and data only from its own address. Styles allow inline attributes (Vue
 * and charts set them); images also from https (external product photos), data: and blob: (labels, receipts, PDFs);
 * QZ Tray, the local print bridge, is reached on localhost (its script now ships with the app, CP-33).
 */
export const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data:",
  // QZ Tray tries localhost and localhost.qz.io on ports 8181-8485 (secure and plain).
  "connect-src 'self' wss://localhost:* ws://localhost:* wss://localhost.qz.io:* ws://localhost.qz.io:*",
  "worker-src 'self' blob:",
  "frame-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'self'",
  'report-uri /api/v1/csp-report',
].join('; ');

/** H-08: the browser address `origin` may call the API served at `host`. */
export function allowedOrigin(origin: string, host: string | string[] | undefined, env = process.env) {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  const h = Array.isArray(host) ? host[0] : host;
  if (h && url.host === h.split(',')[0].trim()) return true;
  const listed = (env.ALLOWED_ORIGINS ?? '').split(',').map((s) => s.trim().replace(/\/$/, '')).filter(Boolean);
  if (listed.includes(url.origin)) return true;
  return env.NODE_ENV !== 'production' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1');
}

export async function buildApp(opts: { logger?: boolean; https?: { key: Buffer; cert: Buffer } } = {}): Promise<FastifyInstance> {
  // TRUST_PROXY = number of reverse proxies in front of the API (e.g. 1 on Hostinger), so req.ip is the client's
  // address (used by the sign-in brute-force limits) without trusting addresses a client could make up.
  const proxyHops = Number(process.env.TRUST_PROXY) || 0;
  const app = Fastify({
    logger: opts.logger ?? false,
    // CP-37: 1 MB is plenty for every form; uploads and the product import set a larger limit on their own route.
    bodyLimit: 1024 * 1024,
    // Fastify accepts a hop count here (it trusts the n nearest proxies); its type definitions omit numbers.
    ...(proxyHops > 0 ? { trustProxy: proxyHops as unknown as boolean } : {}),
    ...(opts.https ? { https: opts.https } : {}),
  }) as unknown as FastifyInstance;

  // Clients may POST action endpoints (submit, lock…) with a JSON content type and no body; treat that as {}.
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    const text = typeof body === 'string' ? body : body.toString();
    if (!text.trim()) return done(null, {});
    try {
      done(null, JSON.parse(text));
    } catch {
      const err = new Error('Invalid JSON body') as Error & { statusCode: number };
      err.statusCode = 400;
      done(err, undefined);
    }
  });

  // H-08, owner decision D6: a browser may call the API only from the app's own address (same host as the request),
  // from addresses listed in ALLOWED_ORIGINS (comma-separated), or from localhost outside production.
  await app.register(cors, {
    delegator: (req, cb) => {
      const origin = req.headers.origin;
      cb(null, { origin: !!origin && allowedOrigin(origin, req.headers['x-forwarded-host'] ?? req.headers.host), credentials: true, exposedHeaders: ['x-cash-drawer', 'content-disposition'] });
    },
  });

  // Basic hardening headers on every response (API, uploads, the SPA). Uploaded files are served with their own
  // type only (no sniffing an image into HTML), and pages cannot be framed by another site (clickjacking).
  app.addHook('onSend', async (_req, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'SAMEORIGIN');
    reply.header('Referrer-Policy', 'strict-origin-when-cross-origin');
    // Chromium browsers (Chrome, Edge, Samsung Internet) then send the phone's model and Android version with each
    // request: the Authorized phones list names them (lib/deviceModel.ts). Safari sends none.
    reply.header('Accept-CH', CLIENT_HINTS);
    // H-07: report-only first; browsers report what the policy would block to /api/v1/csp-report (server log).
    reply.header('Content-Security-Policy-Report-Only', CSP);
  });

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof HttpError) {
      const retryAfter = (err as HttpError & { retryAfter?: number }).retryAfter;
      if (retryAfter) reply.header('Retry-After', String(retryAfter));
      return reply.status(err.statusCode).send(err.toJSON());
    }
    if (err instanceof ZodError) {
      const errors: Record<string, string> = {};
      for (const issue of err.issues) errors[issue.path.join('.') || '_'] = issue.message;
      const first = err.issues[0];
      return reply.status(400).send({
        success: false,
        message: first ? `${first.path.join('.')}: ${first.message}` : 'Données invalides',
        error: 'Bad Request',
        statusCode: 400,
        errors,
      });
    }
    // CP-25: the database refused a second device in stock with the same IMEI (key SoldUnit_tenantId_activeImei_key),
    // e.g. a sale cancelled or a return undone while the same phone was bought back meanwhile.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002' && String((err.meta as any)?.target ?? '').includes('activeImei')) {
      return reply.status(409).send({ success: false, message: 'Un appareil avec le même IMEI est déjà en stock', error: 'Conflict', statusCode: 409 });
    }
    // CP-37: a request over the size limit.
    if ((err as any).code === 'FST_ERR_CTP_BODY_TOO_LARGE')
      return reply.status(413).send({ success: false, message: 'Requête trop volumineuse', error: 'Payload Too Large', statusCode: 413 });
    const status = (err as any).statusCode ?? 500;
    if (status >= 500) app.log.error(err);
    return reply.status(status).send({
      success: false,
      message: status >= 500 ? 'Internal server error' : (err as Error).message,
      error: status >= 500 ? 'Internal Server Error' : 'Error',
      statusCode: status,
    });
  });

  // Costs and profit only for accounts allowed to see them (lib/moneyVisibility.ts), on every API answer.
  app.addHook('preSerialization', hideMoney);

  await app.register(routes, { prefix: '/api/v1' });
  // OAuth discovery for AI integrations by sign-in (ChatGPT MCP connectors): /.well-known/… at the site root.
  await app.register(oauthWellKnownRoutes);

  // Uploaded product images. File names are random UUIDs, so they can be cached forever.
  // CP-31: receipts are refused here (they open signed in); anything but /uploads/<business>/<file> too.
  mkdirSync(UPLOAD_DIR, { recursive: true });
  await app.register(async (scope) => {
    scope.addHook('onRequest', async (req, reply) => {
      if (await isPrivateUpload(req.url)) return reply.status(404).send({ success: false, message: 'Not found', error: 'Not Found', statusCode: 404 });
    });
    await scope.register(fastifyStatic, {
      root: UPLOAD_DIR,
      prefix: '/uploads/',
      decorateReply: false,
      index: false,
      list: false,
      dotfiles: 'deny',
      maxAge: '365d',
      immutable: true,
    });
  });

  // Serve the built SPA in production (web/dist), with history-API fallback.
  const webDist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../web/dist');
  if (existsSync(webDist)) {
    // Built files under /assets/ have a content hash in their name: browsers keep them for a year without asking
    // again. Everything else (index.html, manifest, service worker, icons) is checked on each visit, so a new
    // version shows up at once.
    await app.register(fastifyStatic, {
      root: webDist,
      wildcard: false,
      cacheControl: false,
      // @fastify/static 10+ hands the Fastify reply here (it used to be the raw response).
      setHeaders: (reply, filePath) => {
        reply.header('Cache-Control', /[\\/]assets[\\/]/.test(filePath) ? 'public, max-age=31536000, immutable' : 'no-cache');
      },
    });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/api/') || req.url.startsWith('/uploads/')) {
        return reply.status(404).send({ success: false, message: `Cannot ${req.method} ${req.url}`, error: 'Not Found', statusCode: 404 });
      }
      // CaissePro Mobile (the phone app) has its own page: its manifest and iPhone tags are in it from the start.
      if (/^\/scanner(\/|\?|#|$)/.test(req.url) && existsSync(path.join(webDist, 'scanner.html'))) {
        // The phone app's page asks for the hints on its very first load (the browser retries once with them).
        reply.header('Critical-CH', CLIENT_HINTS);
        return reply.sendFile('scanner.html');
      }
      return reply.sendFile('index.html');
    });
  }

  return app;
}
