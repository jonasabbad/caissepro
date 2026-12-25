import { afterEach, describe, expect, it, vi } from 'vitest';
import { modelContext, registerTools } from './register';

/** A stand-in for document.modelContext, as documented by Chrome: registerTool(tool, { signal }). */
function fakeContext(failOn) {
  const tools = new Map();
  return {
    tools,
    registerTool: vi.fn(async (tool, { signal }) => {
      if (tool.name === failOn) throw new Error('refused');
      tools.set(tool.name, tool);
      signal.addEventListener('abort', () => tools.delete(tool.name));
    }),
  };
}
const TOOLS = ['list_products', 'get_product', 'create_product', 'set_product_image'].map((name) => ({ name, title: name, description: name, inputSchema: { type: 'object' }, readOnly: /^(list|get)/.test(name) }));
const deps = (call = vi.fn(async () => ({ ok: 1 }))) => ({ call, openUpload: vi.fn(), onWrite: vi.fn() });

afterEach(() => vi.unstubAllGlobals());

describe('WebMCP registration', () => {
  it('needs a secure page and a browser that has the feature', () => {
    const ctx = fakeContext();
    vi.stubGlobal('document', {});
    vi.stubGlobal('isSecureContext', true);
    expect(modelContext()).toBeNull();
    vi.stubGlobal('document', { modelContext: ctx });
    expect(modelContext()).toBe(ctx);
    vi.stubGlobal('isSecureContext', false);
    expect(modelContext()).toBeNull();
  });

  it('registers the server list plus the photo panel, says which only read, and removes them all', async () => {
    const ctx = fakeContext();
    const r = await registerTools(ctx, TOOLS, deps());
    expect([...ctx.tools.keys()]).toEqual([...TOOLS.map((t) => t.name), 'open_image_upload']);
    expect(r.count).toBe(5);
    expect(ctx.tools.get('list_products').annotations.readOnlyHint).toBe(true);
    expect(ctx.tools.get('create_product').annotations.readOnlyHint).toBe(false);
    r.stop();
    expect(ctx.tools.size).toBe(0);
  });

  it('registers all or none', async () => {
    const ctx = fakeContext('create_product');
    await expect(registerTools(ctx, TOOLS, deps())).rejects.toThrow('refused');
    expect(ctx.tools.size).toBe(0);
  });

  it('runs a tool on the server, refreshes the page after a write only, and refuses once stopped', async () => {
    const ctx = fakeContext();
    const d = deps();
    const r = await registerTools(ctx, TOOLS, d);
    const list = ctx.tools.get('list_products');
    await list.execute({ q: 'usb' });
    expect(d.call).toHaveBeenLastCalledWith('list_products', { limit: 10, q: 'usb' }, undefined);
    expect(d.onWrite).not.toHaveBeenCalled();
    await ctx.tools.get('create_product').execute({ name: 'A' });
    expect(d.onWrite).toHaveBeenCalledOnce();
    r.stop();
    expect((await list.execute({})).error).toContain('no longer available');
    expect(d.call).toHaveBeenCalledTimes(2);
  });

  it("gives the assistant the server's reason only, never the request with its token", async () => {
    const ctx = fakeContext();
    const err = Object.assign(new Error('Request failed'), { config: { headers: { Authorization: 'Bearer secret' } }, response: { data: { message: 'Permission refusée' } } });
    await registerTools(ctx, TOOLS, deps(vi.fn().mockRejectedValue(err)));
    const refused = { ok: false, error: 'Permission refusée' };
    expect(await ctx.tools.get('list_products').execute({})).toEqual(refused);
    expect(await ctx.tools.get('open_image_upload').execute({ productId: 'x' })).toEqual(refused);
  });

  it('opens the photo panel only for a product the server returns', async () => {
    const ctx = fakeContext();
    const d = deps(vi.fn(async () => ({ product: { id: 'p1', name: 'Coque' } })));
    await registerTools(ctx, TOOLS, d);
    expect((await ctx.tools.get('open_image_upload').execute({ productId: 'p1' })).status).toBe('panel_open');
    expect(d.openUpload).toHaveBeenCalledWith({ id: 'p1', name: 'Coque' });
  });
});
