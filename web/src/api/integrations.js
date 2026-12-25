import { http } from './http';

/** Settings › AI integrations (owner only): keys for ChatGPT / MCP clients, their permissions and activity log. */
export const integrationsApi = {
  async list() {
    const { data } = await http.get('/integrations');
    return data.data;
  },
  /** Returns { integration, key }: the key is shown this once. */
  async create(payload) {
    const { data } = await http.post('/integrations', payload);
    return data.data;
  },
  async update(id, payload) {
    const { data } = await http.put(`/integrations/${id}`, payload);
    return data.data.integration;
  },
  async rotate(id) {
    const { data } = await http.post(`/integrations/${id}/rotate`);
    return data.data;
  },
  async revoke(id) {
    const { data } = await http.post(`/integrations/${id}/revoke`);
    return data.data.integration;
  },
  // ── Browser tools for ChatGPT (WebMCP), with the owner's session ──
  async webmcpTools() {
    const { data } = await http.get('/webmcp/tools');
    return data.data;
  },
  async webmcpEnable() {
    const { data } = await http.post('/webmcp/enable');
    return data.data;
  },
  async webmcpCall(tool, args, signal) {
    const { data } = await http.post('/webmcp/call', { tool, arguments: args ?? {} }, { signal });
    return data.data.result;
  },
  // ── OAuth consent page (ChatGPT MCP connector asks the owner to approve) ──
  async authorizeInfo(params) {
    const { data } = await http.get('/oauth/authorize/info', { params });
    return data.data;
  },
  /** Returns { redirectUrl }: back to ChatGPT with a one-time code. */
  async approve(params, scopes) {
    const { data } = await http.post('/oauth/authorize', { ...params, scopes });
    return data.data;
  },
  async deny(params) {
    const { data } = await http.post('/oauth/authorize/deny', params);
    return data.data;
  },
  async audit({ integrationId, before, limit = 50 } = {}) {
    const { data } = await http.get('/integrations/audit', { params: { integrationId: integrationId || undefined, before: before || undefined, limit } });
    return data.data.entries;
  },
};
