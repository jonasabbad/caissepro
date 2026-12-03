import { http } from './http';

/** Refund management: customer returns (sales) and supplier returns (purchases). See server routes/refunds.ts. */
export const refundsApi = {
  async summary(params) {
    return (await http.get('/refunds/summary', { params })).data.data;
  },
  async history(params) {
    return (await http.get('/refunds', { params })).data.data;
  },
  /** Sales a customer can return goods from (receipt number, product, barcode or IMEI). */
  async searchSales(query) {
    return (await http.get('/refunds/sales', { params: { query: query || undefined } })).data.data.sales;
  },
  async customerReturn(payload) {
    return (await http.post('/checkout/return', payload)).data.data.transaction;
  },
  async supplierSources(query) {
    return (await http.get('/supplier-returns/sources', { params: { query: query || undefined } })).data.data.sources;
  },
  async supplierSource({ orderId, invoiceId }) {
    return (await http.get('/supplier-returns/source', { params: { orderId: orderId || undefined, invoiceId: invoiceId || undefined } })).data.data.source;
  },
  async createSupplierReturn(payload) {
    return (await http.post('/supplier-returns', payload)).data.data.supplierReturn;
  },
  async supplierReturn(id) {
    return (await http.get(`/supplier-returns/${id}`)).data.data.supplierReturn;
  },
  async settle(id, payload) {
    return (await http.post(`/supplier-returns/${id}/settle`, payload)).data.data.supplierReturn;
  },
  async cancel(id, reason) {
    return (await http.post(`/supplier-returns/${id}/cancel`, { reason })).data.data.supplierReturn;
  },
};
