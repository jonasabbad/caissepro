import { resourceMetadataUrl } from '../lib/oauth.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ZodError } from 'zod';
import { ok } from '../lib/route.js';
import { HttpError } from '../lib/errors.js';
import { clientIp } from '../lib/rateLimit.js';
import {
  addProduct,
  authenticateIntegration,
  getProduct,
  listBrands,
  listCategories,
  listProducts,
  productImages,
  publicBaseUrl,
  setProductImage,
  writeAudit,
  type IntegrationContext,
  type Scope,
} from '../lib/integrations.js';

/**
 * The API an AI assistant calls with an integration key (lib/integrations.ts), under /api/v1/integration:
 *  - REST: the actions a ChatGPT GPT can use, described by /integration/openapi.json;
 *  - MCP (/integration/mcp): the same actions as MCP tools, over streamable HTTP (JSON answers, no session).
 * Never signed in as a person: none of the app's other routes accept an integration key.
 */
const IMAGE_BODY_LIMIT = 9 * 1024 * 1024;

type Ctx = IntegrationContext;
const ctxOf = (req: FastifyRequest) => req.integration as Ctx;

// ─── MCP tools: the same actions, the same scopes ──────────────────────────
interface Tool {
  name: string;
  title: string;
  description: string;
  scope: Scope;
  inputSchema: Record<string, unknown>;
  readOnly: boolean;
  run: (ctx: Ctx, args: any) => Promise<unknown>;
  entity?: (args: any, result: any) => string | null | undefined;
}
const str = (description: string, extra: Record<string, unknown> = {}) => ({ type: 'string', description, ...extra });
/** The only things an assistant can do, by MCP and by WebMCP (routes/webmcp.ts) alike. */
export const TOOLS: Tool[] = [
  {
    name: 'list_products',
    title: 'List products',
    description: 'Search the store catalog. Returns up to 100 products a page, with brand, category, retail price, stock and photo.',
    scope: 'products:read',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        q: str('Text found in the name, SKU or barcode'),
        brandId: str('Only this brand (id from list_brands)'),
        categoryId: str('Only this category (id from list_categories)'),
        barcode: str('Exact barcode'),
        page: { type: 'integer', minimum: 1, default: 1 },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 25 },
      },
      additionalProperties: false,
    },
    run: (ctx, a) => listProducts(ctx, a),
  },
  {
    name: 'get_product',
    title: 'Get a product',
    description: 'One product by id.',
    scope: 'products:read',
    readOnly: true,
    inputSchema: { type: 'object', properties: { id: str('Product id') }, required: ['id'], additionalProperties: false },
    run: (ctx, a) => getProduct(ctx, a?.id),
    entity: (a) => a?.id,
  },
  {
    name: 'list_brands',
    title: 'List brands',
    description: 'The brands of the store (id and name). Use an id as brandId when creating a product.',
    scope: 'brands:read',
    readOnly: true,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: (ctx) => listBrands(ctx),
  },
  {
    name: 'list_categories',
    title: 'List categories',
    description: 'The product categories of the store (id and name). Use an id as categoryId when creating a product.',
    scope: 'categories:read',
    readOnly: true,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: (ctx) => listCategories(ctx),
  },
  {
    name: 'create_product',
    title: 'Create a product',
    description:
      'Add a new product to the catalog. Prices and initial stock are accepted only if the store allowed them for this integration; otherwise leave them out and the store sets them. Existing products are never changed.',
    scope: 'products:create',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        name: str('Product name, as shown at the till', { maxLength: 200 }),
        description: str('Longer description', { maxLength: 5000 }),
        barcode: str('Barcode (EAN…); generated when left out'),
        sku: str('Internal reference; generated when left out'),
        brandId: str('Brand id from list_brands'),
        categoryId: str('Category id from list_categories'),
        specs: { type: 'object', description: 'Specifications, e.g. {"puissance": "20W", "couleur": "Noir"} (30 at most)', additionalProperties: { type: ['string', 'number', 'boolean'] } },
        warrantyValue: { type: 'integer', minimum: 1, maximum: 3650 },
        warrantyUnit: { type: 'string', enum: ['day', 'month', 'year'] },
        retailPrice: { type: 'number', minimum: 0, description: 'Selling price in MAD (needs products:set_price)' },
        costPrice: { type: 'number', minimum: 0, description: 'Purchase price in MAD (needs products:set_price)' },
        stockQuantity: { type: 'integer', minimum: 0, description: 'Initial stock (needs products:set_stock)' },
      },
      required: ['name'],
      additionalProperties: false,
    },
    run: (ctx, a) => addProduct(ctx, a),
    entity: (_a, r) => r?.product?.id,
  },
  {
    name: 'set_product_image',
    title: 'Add or replace a product photo',
    description:
      'Set the photo of a product from a base64 data URL (WebP, JPEG or PNG, 5 MB at most, 32 to 8000 px a side). The previous photo is kept in the history, never deleted.',
    scope: 'images:write',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: { productId: str('Product id'), dataUrl: str('data:image/png;base64,…') },
      required: ['productId', 'dataUrl'],
      additionalProperties: false,
    },
    run: (ctx, a) => setProductImage(ctx, a?.productId, { dataUrl: a?.dataUrl }),
    entity: (a) => a?.productId,
  },
  {
    name: 'get_product_images',
    title: 'Product photo history',
    description: 'The current photo of a product and the photos it had before.',
    scope: 'products:read',
    readOnly: true,
    inputSchema: { type: 'object', properties: { productId: str('Product id') }, required: ['productId'], additionalProperties: false },
    run: (ctx, a) => productImages(ctx, a?.productId),
    entity: (a) => a?.productId,
  },
];

const MCP_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

export function errorInfo(e: unknown): { status: number; message: string } {
  if (e instanceof HttpError) return { status: e.statusCode, message: e.message };
  if (e instanceof ZodError) return { status: 400, message: e.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ') };
  return { status: 500, message: 'Erreur interne' };
}

async function mcp(req: FastifyRequest, reply: FastifyReply) {
  const ctx = ctxOf(req);
  const msg = req.body as { jsonrpc?: string; id?: string | number | null; method?: string; params?: any } | unknown[];
  if (Array.isArray(msg) || !msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    req.audit = { action: 'mcp:invalid' };
    return reply.status(400).send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
  }
  const { id = null, method, params } = msg;
  // Notifications (no id) get no answer.
  if (id === null || id === undefined) {
    req.audit = { action: `mcp:${method}`.slice(0, 60) };
    return reply.status(202).send();
  }
  const answer = (result: unknown) => reply.send({ jsonrpc: '2.0', id, result });
  const fail = (code: number, message: string) => reply.send({ jsonrpc: '2.0', id, error: { code, message } });
  req.audit = { action: `mcp:${method}`.slice(0, 60) };

  if (method === 'initialize') {
    const asked = String(params?.protocolVersion ?? '');
    return answer({
      protocolVersion: MCP_VERSIONS.includes(asked) ? asked : MCP_VERSIONS[0],
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'caissepro', title: 'CaissePro catalog', version: '1.0.0' },
      instructions: 'Read the catalog of this store and add new products with their photos. Products are never deleted and existing prices or stock are never changed.',
    });
  }
  if (method === 'ping') return answer({});
  if (method === 'tools/list') {
    const tools = TOOLS.filter((t) => ctx.scopes.includes(t.scope)).map((t) => ({
      name: t.name,
      title: t.title,
      description: t.description,
      inputSchema: t.inputSchema,
      annotations: { readOnlyHint: t.readOnly, destructiveHint: false, idempotentHint: t.readOnly, openWorldHint: false },
    }));
    return answer({ tools });
  }
  if (method === 'tools/call') {
    const name = String(params?.name ?? '');
    const tool = TOOLS.find((t) => t.name === name);
    if (!tool) return fail(-32602, `Unknown tool: ${name}`);
    const args = params?.arguments ?? {};
    req.audit = { action: `mcp:${tool.name}`, entityId: tool.entity?.(args, null) ?? null };
    try {
      const result = await tool.run(ctx, args);
      req.audit.entityId = tool.entity?.(args, result) ?? req.audit.entityId;
      return answer({ content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result, isError: false });
    } catch (e) {
      const { status, message } = errorInfo(e);
      if (status === 500) req.log.error(e);
      req.audit.statusCode = status;
      req.audit.detail = message;
      return answer({ content: [{ type: 'text', text: message }], isError: true });
    }
  }
  return fail(-32601, `Method not found: ${method}`);
}

// ─── OpenAPI description (for a ChatGPT GPT's "Actions") ────────────────────
function openApi(baseUrl: string) {
  const err = { description: 'Error', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } };
  const okJson = (schema: Record<string, unknown>) => ({ description: 'OK', content: { 'application/json': { schema: { type: 'object', properties: { success: { type: 'boolean' }, data: schema } } } } });
  const idParam = { name: 'id', in: 'path', required: true, schema: { type: 'string' } };
  const productList = { type: 'object', properties: { products: { type: 'array', items: { $ref: '#/components/schemas/Product' } }, page: { type: 'integer' }, limit: { type: 'integer' }, total: { type: 'integer' } } };
  const createSchema = TOOLS.find((t) => t.name === 'create_product')!.inputSchema;
  return {
    openapi: '3.1.0',
    info: { title: 'CaissePro catalog', version: '1.0.0', description: 'Read the store catalog, add new products and set their photos. Products cannot be deleted; existing prices and stock cannot be changed.' },
    servers: [{ url: `${baseUrl}/api/v1/integration` }],
    components: {
      securitySchemes: { apiKey: { type: 'http', scheme: 'bearer' } },
      schemas: {
        Error: { type: 'object', properties: { success: { type: 'boolean' }, message: { type: 'string' }, error: { type: 'string' }, statusCode: { type: 'integer' } } },
        Product: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            name: { type: 'string' },
            sku: { type: 'string' },
            barcode: { type: ['string', 'null'] },
            description: { type: ['string', 'null'] },
            brand: { type: ['object', 'null'], properties: { id: { type: 'string' }, name: { type: 'string' } } },
            category: { type: ['object', 'null'], properties: { id: { type: 'string' }, name: { type: 'string' } } },
            retailPrice: { type: 'string' },
            stockQuantity: { type: 'integer' },
            status: { type: 'string' },
            specs: { type: ['object', 'null'] },
            imageUrl: { type: ['string', 'null'] },
          },
        },
      },
    },
    security: [{ apiKey: [] }],
    paths: {
      '/me': { get: { operationId: 'whoAmI', summary: 'This integration: its name and permissions', responses: { 200: okJson({ type: 'object' }), 401: err } } },
      '/products': {
        get: {
          operationId: 'listProducts',
          summary: 'Search products',
          parameters: ['q', 'brandId', 'categoryId', 'barcode'].map((n) => ({ name: n, in: 'query', required: false, schema: { type: 'string' } })).concat([
            { name: 'page', in: 'query', required: false, schema: { type: 'integer', minimum: 1 } } as any,
            { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 100 } } as any,
          ]),
          responses: { 200: okJson(productList), 401: err, 403: err, 429: err },
        },
        post: {
          operationId: 'createProduct',
          summary: 'Add a new product (prices and stock only if allowed)',
          requestBody: { required: true, content: { 'application/json': { schema: createSchema } } },
          responses: { 200: okJson({ type: 'object', properties: { product: { $ref: '#/components/schemas/Product' } } }), 400: err, 403: err, 409: err, 429: err },
        },
      },
      '/products/{id}': { get: { operationId: 'getProduct', summary: 'One product', parameters: [idParam], responses: { 200: okJson({ type: 'object' }), 404: err } } },
      '/products/{id}/images': { get: { operationId: 'getProductImages', summary: 'Current and previous photos', parameters: [idParam], responses: { 200: okJson({ type: 'object' }), 404: err } } },
      '/products/{id}/image': {
        post: {
          operationId: 'setProductImage',
          summary: 'Add or replace the photo (the previous one is kept). Send the image file the user attached in the conversation.',
          parameters: [idParam],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    openaiFileIdRefs: { type: 'array', items: { type: 'string' }, description: 'The image file from the conversation (one)' },
                    dataUrl: { type: 'string', description: 'Or the image as data:image/…;base64,…' },
                  },
                },
              },
            },
          },
          responses: { 200: okJson({ type: 'object' }), 400: err, 403: err, 404: err, 429: err },
        },
      },
      '/brands': { get: { operationId: 'listBrands', summary: 'Brands of the store', responses: { 200: okJson({ type: 'object' }) } } },
      '/categories': { get: { operationId: 'listCategories', summary: 'Categories of the store', responses: { 200: okJson({ type: 'object' }) } } },
    },
  };
}

export default async function integrationApiRoutes(app: FastifyInstance) {
  // The description is public (no data in it): ChatGPT imports it from its address.
  app.get('/integration/openapi.json', async (req) => openApi(publicBaseUrl(req)));

  await app.register(async (api) => {
    api.addHook('preHandler', async (req, reply) => {
      try {
        await authenticateIntegration(req);
      } catch (e) {
        // RFC 9728: tells an MCP client (ChatGPT) where to find how to sign in.
        if (e instanceof HttpError && e.statusCode === 401)
          reply.header('WWW-Authenticate', `Bearer realm="caissepro", resource_metadata="${resourceMetadataUrl(req)}"${req.headers.authorization ? ', error="invalid_token"' : ''}`);
        throw e;
      }
    });
    // Every call of a known integration is recorded, allowed or refused.
    api.addHook('onResponse', async (req, reply) => {
      const ctx = req.integration;
      if (!ctx) return;
      const a = req.audit;
      await writeAudit({
        tenantId: ctx.tenantId,
        integrationId: ctx.id,
        action: a?.action ?? `${req.method} ${req.routeOptions?.url ?? req.url}`.replace('/api/v1/integration', ''),
        method: req.method,
        path: req.url.split('?')[0],
        statusCode: a?.statusCode ?? reply.statusCode,
        entityId: a?.entityId ?? (req.params as any)?.id ?? null,
        detail: a?.detail,
        ip: clientIp(req),
      });
    });
    api.addHook('onError', async (req, _reply, error) => {
      if (req.integration) req.audit = { ...(req.audit ?? { action: `${req.method} ${req.routeOptions?.url ?? ''}`.replace('/api/v1/integration', '') }), detail: errorInfo(error).message };
    });

    api.get('/integration/me', async (req) => {
      const ctx = ctxOf(req);
      req.audit = { action: 'me' };
      return ok({ integration: { id: ctx.id, name: ctx.name, scopes: ctx.scopes, readOnly: ctx.readOnly } });
    });
    api.get('/integration/products', async (req) => {
      req.audit = { action: 'products.list' };
      return ok(await listProducts(ctxOf(req), req.query));
    });
    api.get('/integration/products/:id', async (req) => {
      req.audit = { action: 'products.get' };
      return ok(await getProduct(ctxOf(req), (req.params as { id: string }).id));
    });
    api.get('/integration/products/:id/images', async (req) => {
      req.audit = { action: 'products.images' };
      return ok(await productImages(ctxOf(req), (req.params as { id: string }).id));
    });
    api.post('/integration/products', async (req) => {
      req.audit = { action: 'products.create' };
      const r = await addProduct(ctxOf(req), req.body);
      req.audit.entityId = r.product.id as string;
      req.audit.detail = { name: r.product.name, barcode: r.product.barcode };
      return ok(r);
    });
    api.post('/integration/products/:id/image', { bodyLimit: IMAGE_BODY_LIMIT }, async (req) => {
      req.audit = { action: 'products.image' };
      const r = await setProductImage(ctxOf(req), (req.params as { id: string }).id, req.body);
      req.audit.detail = { url: r.image.url, bytes: r.image.bytes, previousImageKept: r.previousImageKept };
      return ok(r);
    });
    api.get('/integration/brands', async (req) => {
      req.audit = { action: 'brands.list' };
      return ok(await listBrands(ctxOf(req)));
    });
    api.get('/integration/categories', async (req) => {
      req.audit = { action: 'categories.list' };
      return ok(await listCategories(ctxOf(req)));
    });

    api.post('/integration/mcp', { bodyLimit: IMAGE_BODY_LIMIT }, mcp);
    // No server-to-client stream: the answers come with each POST.
    api.get('/integration/mcp', async (req, reply) => {
      req.audit = { action: 'mcp:get' };
      return reply.status(405).header('Allow', 'POST').send({ success: false, message: 'Use POST' });
    });
  });
}
