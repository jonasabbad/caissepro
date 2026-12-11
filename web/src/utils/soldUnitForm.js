import { watch } from 'vue';

/** The edit form's fields for a stored device (phone, tablet, computer, watch). */
export function unitToForm(u) {
  return {
    device: { brand: u.brand, model: u.model, storage: u.storage || '', ram: u.ram || '', color: u.color || '', condition: u.condition },
    details: {
      imei: u.imei || '',
      serialNumber: u.serialNumber || '',
      batteryHealth: u.batteryHealth ?? 100,
      chargeCycles: u.chargeCycles ?? undefined,
      purchasePrice: Number(u.purchasePrice),
      salePrice: Number(u.salePrice),
      hasWarranty: u.hasWarranty,
      warrantyDays: u.warrantyDays,
      notes: u.notes || '',
      supplierId: u.supplierId || '',
      imageUrl: u.imageUrl || '',
      // Devices added before the source was recorded: read from what they hold (as the server does).
      purchaseSource: u.purchaseSource || (u.supplierOrderId || u.supplierId ? 'supplier' : Number(u.purchasePrice) > 0 || u.tradeInAt ? 'other' : 'unknown'),
      supplierOrderId: u.supplierOrderId || '',
      purchaseNote: u.purchaseNote || '',
      purchasedAt: u.purchasedAt ? String(u.purchasedAt).slice(0, 10) : '',
    },
    lockedOrderId: u.supplierOrderId || null,
  };
}

/**
 * Calls fill(data) once, with the first data the source holds, including data that is already there when the page
 * opens: on a second visit the query answers from its cache at once, and a background reload with the same answer
 * keeps the same object, so a watcher that only waits for a change would never fill the form.
 */
export function fillOnceLoaded(source, fill) {
  let loaded = false;
  return watch(
    source,
    (d) => {
      if (!d || loaded) return;
      loaded = true;
      fill(d);
    },
    { immediate: true },
  );
}
