import { http } from './http';

export const EXPENSE_CATEGORIES = ['rent', 'salaries', 'utilities', 'telecom', 'transport', 'supplies', 'marketing', 'maintenance', 'fees', 'taxes', 'other'];
export const EXPENSE_METHODS = ['cash', 'card', 'bank_transfer'];

const clean = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== ''));

export const expensesApi = {
  /** { expenses, meta, totals: { count, amount } } — params: query, category, paymentMethod, dateFrom, dateTo, page, limit. */
  async getAll(p = {}) {
    const { data } = await http.get('/expenses', { params: clean(p) });
    return data.data;
  },
  async getById(id) {
    const { data } = await http.get(`/expenses/${id}`);
    return data.data.expense;
  },
  async create(payload) {
    const { data } = await http.post('/expenses', payload);
    return data.data.expense;
  },
  async update(id, payload) {
    const { data } = await http.put(`/expenses/${id}`, payload);
    return data.data.expense;
  },
  async remove(id) {
    await http.delete(`/expenses/${id}`);
  },
  /** Receipt image (data URL, already compressed) or PDF; returns the stored URL. */
  async uploadReceipt(dataUrl) {
    const { data } = await http.post('/uploads/files', { dataUrl });
    return data.data.url;
  },
  /** CP-31: receipts are not public; they are fetched signed in. */
  async receiptBlob(url) {
    const { data } = await http.get('/expenses/receipt-file', { params: { url }, responseType: 'blob' });
    return data;
  },
  /**
   * Opens a receipt in a new tab. The tab opens at once (a tab opened after waiting for the network is blocked as a
   * popup), then shows the file once it has arrived.
   */
  async openReceipt(url) {
    const tab = window.open('', '_blank');
    try {
      const href = URL.createObjectURL(await expensesApi.receiptBlob(url));
      if (tab) tab.location.href = href;
      else {
        // New tabs blocked: download it instead, without leaving the page (an open form keeps what was typed).
        const a = Object.assign(document.createElement('a'), { href, download: url.split('/').pop() || 'recu' });
        document.body.appendChild(a);
        a.click();
        a.remove();
      }
      setTimeout(() => URL.revokeObjectURL(href), 60_000);
    } catch (e) {
      tab?.close();
      throw e;
    }
  },
};
