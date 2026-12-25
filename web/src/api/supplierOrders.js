import { http } from './http';

function mapOrder(o) {
  return {
    id: o.id,
    orderNumber: o.orderNumber,
    supplierId: o.supplierId,
    supplierName: o.supplier?.name || o.supplierName || '',
    supplierPhone: o.supplier?.phone || '',
    status: o.status,
    items: (o.items || []).map((i) => ({
      id: i.id,
      productId: i.productId,
      productName: i.productName,
      sku: i.sku || null,
      barcode: i.product?.barcode || null,
      specs: i.product?.variants || null,
      itemType: i.itemType,
      quantity: i.quantityOrdered ?? i.quantity,
      receivedQuantity: i.quantityReceived ?? i.receivedQuantity ?? 0,
      unitCost: Number(i.unitCost),
      // The price ordered at, when the supplier invoiced another one on reception.
      orderedUnitCost: i.orderedUnitCost != null ? Number(i.orderedUnitCost) : null,
      total: Number(i.totalCost ?? i.total ?? 0),
      deviceType: i.deviceType,
      brand: i.brand,
      deviceModel: i.deviceModel,
      defaultSalePrice: i.defaultSalePrice ? Number(i.defaultSalePrice) : undefined,
      unitDetails: i.unitDetails ?? null,
    })),
    payments: (o.payments || []).map((p) => ({
      id: p.id,
      amount: Number(p.amount),
      note: p.note,
      userName: p.user ? `${p.user.firstName} ${p.user.lastName}` : p.userName,
      createdAt: p.createdAt,
      method: p.method || 'cash',
      voided: !!p.voided,
    })),
    subtotal: Number(o.totalAmount || 0),
    totalAmount: Number(o.totalAmount || 0),
    amountPaid: Number(o.amountPaid || 0),
    amountRemaining: Number(o.amountRemaining || 0),
    // unpaid | partial | paid; 'invoice' once the order's invoice is confirmed (its payments are recorded there).
    paymentStatus: o.paymentStatus || 'unpaid',
    paidOn: o.paidOn || 'order',
    notes: o.notes,
    expectedDate: o.expectedDate,
    receivedDate: o.receivedAt || o.receivedDate,
    orderedAt: o.orderedAt || o.createdAt,
    // Closed with missing items: what did not come is no longer expected nor owed.
    closedAt: o.closedAt || null,
    createdAt: o.createdAt,
    invoice: o.invoice || null,
    // null when the order can be deleted; otherwise why not: received | paid | invoiced
    deleteBlockedBy: o.deleteBlockedBy ?? null,
  };
}

export const supplierOrdersApi = {
  async getAll(params = {}) {
    const { data } = await http.get('/supplier-orders', { params });
    return (data.data.orders || []).map(mapOrder);
  },
  /** One page of orders, with the totals over all of them and the open orders (for "Receive all"). */
  async getPage(params = {}) {
    const { data } = await http.get('/supplier-orders', { params });
    const d = data.data;
    return { orders: (d.orders || []).map(mapOrder), openOrders: (d.openOrders || []).map(mapOrder), summary: d.summary, meta: d.meta };
  },
  async getById(id) {
    const { data } = await http.get(`/supplier-orders/${id}`);
    return mapOrder(data.data.order);
  },
  async create(payload) {
    const { data } = await http.post('/supplier-orders', payload);
    return mapOrder(data.data.order);
  },
  async update(id, payload) {
    const { data } = await http.put(`/supplier-orders/${id}`, payload);
    return mapOrder(data.data.order);
  },
  /**
   * items: [{ itemId, quantityReceived, unitCost?, expectedReceived }]. `allowExtra`: more than ordered, confirmed by
   * the user; `close`: nothing more is expected, the order is closed with what came.
   */
  async receive(id, items, paymentAmount, { allowExtra, close } = {}) {
    const { data } = await http.post(`/supplier-orders/${id}/receive`, { items, paymentAmount, allowExtra, close });
    return mapOrder(data.data.order);
  },
  /** Closes the order with what was delivered so far. */
  async close(id) {
    const { data } = await http.post(`/supplier-orders/${id}/close`);
    return mapOrder(data.data.order);
  },
  /** Receives everything still open on these orders; returns { received: [orderNumber], skipped: [{ orderNumber, reason }] }. */
  async receiveAll(orderIds) {
    const { data } = await http.post('/supplier-orders/receive-all', { orderIds });
    return data.data;
  },
  /** `requestId`: one per payment form, so a repeated submit is recorded once. */
  async addPayment(id, amount, requestId) {
    const { data } = await http.post(`/supplier-orders/${id}/payment`, { amount, requestId });
    return mapOrder(data.data.order);
  },
  async submit(id) {
    const { data } = await http.post(`/supplier-orders/${id}/submit`);
    return mapOrder(data.data.order);
  },
  async updateItemUnits(id, itemId, units) {
    await http.patch(`/supplier-orders/${id}/items/${itemId}/units`, { units });
  },
  async remove(id) {
    await http.delete(`/supplier-orders/${id}`);
  },
  /** paidMoney, for an order already paid: 'cash_back' (back into the drawer) or 'supplier_credit' (kept by the supplier). */
  async cancel(id, paidMoney) {
    await http.post(`/supplier-orders/${id}/cancel`, paidMoney ? { paidMoney } : {});
  },
  async convertItemUnits(id, itemId, unitIndexes) {
    const { data } = await http.post(`/supplier-orders/${id}/items/${itemId}/convert-units`, { unitIndexes });
    return data.data;
  },
  async convertAllUnits(id) {
    const { data } = await http.post(`/supplier-orders/${id}/convert-all-units`);
    return data.data;
  },
};
