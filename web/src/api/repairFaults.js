import { http } from './http';

/** Repair fault catalog (pannes signalées) of the business: categories, each with its faults in order. */
export const repairFaultsApi = {
  /** What the repair form offers; `all` (Settings) also returns disabled and archived entries. */
  async catalog(all = false) {
    const { data } = await http.get('/repair-faults', { params: all ? { all: 1 } : {} });
    return data.data.categories;
  },
  /** A fault typed on the repair form: kept in the catalog (custom), the same name gives the same fault back. */
  async addCustom(name, categoryId) {
    const { data } = await http.post('/repair-faults/custom', { name, categoryId: categoryId || undefined });
    return data.data.fault;
  },
  async addCategory(name) {
    const { data } = await http.post('/repair-faults/categories', { name });
    return data.data.category;
  },
  async updateCategory(id, patch) {
    const { data } = await http.patch(`/repair-faults/categories/${id}`, patch);
    return data.data.category;
  },
  async addFault(categoryId, name) {
    const { data } = await http.post('/repair-faults', { categoryId, name });
    return data.data.fault;
  },
  async updateFault(id, patch) {
    const { data } = await http.patch(`/repair-faults/${id}`, patch);
    return data.data.fault;
  },
  /** { categories: [ids in order], faults: { [categoryId]: [ids in order] } } */
  async reorder(order) {
    await http.put('/repair-faults/order', order);
  },
};
