/**
 * WebMCP (document.modelContext): offers the catalog tools of this business to the assistant that drives the browser.
 * The list, the permissions and every check are the server's (server/src/routes/webmcp.ts). Tools run in this page
 * with the signed-in session; an assistant receives results only, never a key or a token.
 */
export const modelContext = () => {
  const ctx = typeof document !== 'undefined' ? document.modelContext : undefined;
  return globalThis.isSecureContext && typeof ctx?.registerTool === 'function' ? ctx : null;
};

/**
 * What an assistant gets when a tool fails: the server's reason, nothing of the request. Returned, not thrown: Chrome
 * replaces a thrown message with "Tool execution failed", which would hide the reason.
 */
export const toolError = (e) => ({ ok: false, error: e?.response?.data?.message || 'CaissePro could not complete this action' });

const annotations = (readOnly) => ({ readOnlyHint: readOnly, untrustedContentHint: true });

/**
 * Registers all the tools, or none. `call(name, args, signal)` runs one on the server, `openUpload(product)` shows the
 * photo panel, `onWrite()` refreshes the page after a change. Returns { count, stop }.
 */
export async function registerTools(ctx, tools, { call, openUpload, onWrite }) {
  const controller = new AbortController();
  const list = tools.map((t) => ({
    name: t.name,
    title: t.title,
    description: t.description,
    inputSchema: t.inputSchema,
    annotations: annotations(t.readOnly),
    execute: async (input, options) => {
      if (controller.signal.aborted) return { ok: false, error: 'These tools are no longer available: reload CaissePro' };
      try {
        // Short lists by default: an assistant reads every line.
        const args = t.name === 'list_products' ? { limit: 10, ...input } : input;
        const result = await call(t.name, args, options?.signal);
        if (!t.readOnly) onWrite();
        return result;
      } catch (e) {
        return toolError(e);
      }
    },
  }));
  // WebMCP carries JSON only. A real photo is attached to a file field of the page, like a person would.
  if (tools.some((t) => t.name === 'set_product_image') && tools.some((t) => t.name === 'get_product'))
    list.push({
      name: 'open_image_upload',
      title: 'Open the photo upload panel',
      description:
        'Open a panel in this page with a file field, to add or replace the photo of a product from a file. Attach the file to it, then press the upload button. Use it for photos; set_product_image suits only very small images. The previous photo is kept.',
      inputSchema: { type: 'object', properties: { productId: { type: 'string', description: 'Product id' } }, required: ['productId'], additionalProperties: false },
      annotations: annotations(false),
      execute: async (input, options) => {
        let product;
        try {
          ({ product } = await call('get_product', { id: input?.productId }, options?.signal));
        } catch (e) {
          return toolError(e);
        }
        openUpload(product);
        return { status: 'panel_open', product: { id: product.id, name: product.name }, next: 'Attach the image to the file field, press the upload button, then check with get_product_images.' };
      },
    });
  try {
    for (const tool of list) await ctx.registerTool(tool, { signal: controller.signal });
  } catch (e) {
    controller.abort();
    throw e;
  }
  return { count: list.length, stop: () => controller.abort() };
}
