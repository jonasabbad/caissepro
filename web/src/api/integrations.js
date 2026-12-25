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
  async audit({ integrationId, before, limit = 50 } = {}) {
    const { data } = await http.get('/integrations/audit', { params: { integrationId: integrationId || undefined, before: before || undefined, limit } });
    return data.data.entries;
  },
};
