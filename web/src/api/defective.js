import { http } from './http';

/** Defective / damaged items brought back by customers (returns and exchanges). See server routes/defective.ts. */
export const defectiveApi = {
  async list(params) {
    return (await http.get('/defective-items', { params })).data.data;
  },
  async setDisposition(id, payload) {
    return (await http.post(`/defective-items/${id}/disposition`, payload)).data.data.item;
  },
};
