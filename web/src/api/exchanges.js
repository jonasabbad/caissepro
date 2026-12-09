import { http } from './http';

/** Product exchanges at the till (server routes/exchanges.ts, lib/exchanges.ts). */
export const exchangesApi = {
  /** Paid sales with something left to exchange (receipt number, product, barcode or IMEI). */
  async searchSales(query) {
    return (await http.get('/exchanges/sales', { params: { query: query || undefined } })).data.data.sales;
  },
  async create(payload) {
    return (await http.post('/exchanges', payload)).data.data.exchange;
  },
  async get(id) {
    return (await http.get(`/exchanges/${encodeURIComponent(id)}`)).data.data.exchange;
  },
};
