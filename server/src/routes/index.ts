import type { FastifyInstance } from 'fastify';
import authRoutes from './auth.js';
import referenceRoutes from './reference.js';
import storesRoutes from './stores.js';
import settingsRoutes from './settings.js';
import subscriptionRoutes from './subscriptions.js';
import platformRoutes from './platform.js';
import productRoutes from './products.js';
import inventoryRoutes from './inventory.js';
import catalogRoutes from './catalog.js';
import soldUnitRoutes from './soldUnits.js';
import customerRoutes from './customers.js';
import supplierRoutes from './suppliers.js';
import supplierOrderRoutes from './supplierOrders.js';
import supplierInvoiceRoutes from './supplierInvoices.js';
import scanRoutes from './scan.js';
import scannerRoutes from './scanner.js';
import checkoutRoutes from './checkout.js';
import transactionRoutes from './transactions.js';
import reservationRoutes from './reservations.js';
import employeeRoutes from './employees.js';
import repairRoutes from './repairs.js';
import repairFaultRoutes from './repairFaults.js';
import invoiceRoutes from './invoices.js';
import dashboardRoutes from './dashboard.js';
import reportRoutes from './reports.js';
import userRoutes from './users.js';
import labelTemplateRoutes from './labelTemplates.js';
import uploadRoutes from './uploads.js';
import publicRepairRoutes from './publicRepairs.js';
import expenseRoutes from './expenses.js';
import categoryRoutes from './categories.js';
import brandRoutes from './brands.js';
import refundRoutes from './refunds.js';
import exchangeRoutes from './exchanges.js';
import defectiveRoutes from './defective.js';
import sellerRoutes from './sellers.js';
import integrationRoutes from './integrations.js';
import integrationApiRoutes from './integrationApi.js';
import oauthRoutes from './oauth.js';
import webmcpRoutes from './webmcp.js';

/** Every API module, mounted under /api/v1. Each module registers its own auth hook. */
export async function routes(app: FastifyInstance) {
  app.get('/health', async () => ({ success: true, data: { status: 'ok' } }));
  // H-07: what the report-only policy would have blocked, written to the server log (at most 60 a minute).
  await app.register(async (r) => {
    for (const type of ['application/csp-report', 'application/reports+json'])
      r.addContentTypeParser(type, { parseAs: 'string', bodyLimit: 16 * 1024 }, (_req, body, done) => {
        try {
          done(null, JSON.parse(String(body)));
        } catch {
          done(null, {});
        }
      });
    let windowStart = 0;
    let count = 0;
    r.post('/csp-report', { bodyLimit: 16 * 1024 }, async (req, reply) => {
      const now = Date.now();
      if (now - windowStart > 60_000) (windowStart = now), (count = 0);
      if (++count <= 60) {
        const b: any = req.body ?? {};
        const rep = b['csp-report'] ?? (Array.isArray(b) ? b[0]?.body : b.body) ?? {};
        const pick = (k: string, k2: string) => String(rep[k] ?? rep[k2] ?? '').slice(0, 200);
        req.log.warn({ csp: { directive: pick('violated-directive', 'effectiveDirective'), blocked: pick('blocked-uri', 'blockedURL'), page: pick('document-uri', 'documentURL') } }, 'CSP report');
        console.warn(`[csp] ${pick('violated-directive', 'effectiveDirective')} blocked ${pick('blocked-uri', 'blockedURL')} on ${pick('document-uri', 'documentURL')}`);
      }
      return reply.status(204).send();
    });
  });
  await app.register(authRoutes);
  await app.register(referenceRoutes);
  await app.register(storesRoutes);
  await app.register(settingsRoutes);
  await app.register(subscriptionRoutes);
  await app.register(platformRoutes);
  await app.register(productRoutes);
  await app.register(inventoryRoutes);
  await app.register(catalogRoutes);
  await app.register(soldUnitRoutes);
  await app.register(customerRoutes);
  await app.register(supplierRoutes);
  await app.register(supplierOrderRoutes);
  await app.register(supplierInvoiceRoutes);
  await app.register(scanRoutes);
  await app.register(scannerRoutes);
  await app.register(checkoutRoutes);
  await app.register(transactionRoutes);
  await app.register(reservationRoutes);
  await app.register(employeeRoutes);
  await app.register(repairRoutes);
  await app.register(repairFaultRoutes);
  await app.register(invoiceRoutes);
  await app.register(dashboardRoutes);
  await app.register(reportRoutes);
  await app.register(refundRoutes);
  await app.register(exchangeRoutes);
  await app.register(defectiveRoutes);
  await app.register(sellerRoutes);
  await app.register(userRoutes);
  await app.register(labelTemplateRoutes);
  await app.register(uploadRoutes);
  await app.register(publicRepairRoutes);
  await app.register(expenseRoutes);
  await app.register(categoryRoutes);
  await app.register(brandRoutes);
  // AI integrations (only for the businesses named in AI_INTEGRATIONS_TENANTS, lib/integrations.ts).
  await app.register(integrationRoutes);
  await app.register(integrationApiRoutes);
  await app.register(oauthRoutes);
  await app.register(webmcpRoutes);
}
