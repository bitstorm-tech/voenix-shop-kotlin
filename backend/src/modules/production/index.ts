import { Hono } from 'hono'
import type { Kysely } from 'kysely'
import type { ArticleCatalog, SpodCatalogSync, SpodStock } from '@/modules/article'
import type { EmailModule } from '@/modules/email'
import type { SupplierModule } from '@/modules/supplier'
import type { SupplierAccounts } from '@/platform/auth/auth'
import type { Tables } from '@/platform/db/database'
import { createSecretBox } from '@/platform/secret-box'
import type { Settings } from '@/platform/settings'
import { cancelProduction, requestProduction } from './delivery/requests'
import { createProductionWorker } from './delivery/worker'
import { productionFindings } from './findings'
import { createFulfillmentRepository } from './fulfillment/repository'
import { fulfillmentRoutes } from './fulfillment/routes'
import { createFulfillmentService } from './fulfillment/service'
import { createOrderLoader, type ProductionOrders } from './orders'
import { createArtifactStore } from './pdf/artifact-store'
import { createProductionPdfGenerator } from './pdf/generator'
import { createDestinationRepository } from './repository'
import { destinationRoutes } from './routes'
import { createDestinationService } from './service'
import { createSpodOrderRepository } from './spod/repository'
import { spodSimulationRoutes } from './spod/simulation'
import { createSpodStockSync, type StockClient } from './spod/stock'
import type { SubmissionClient } from './spod/submitter'
import { createSpodWebhooks, SPOD_WEBHOOK_PATH, type WebhookClient } from './spod/webhooks'
import {
  type CustomerShipment,
  customerShippingOfOrders,
  type OrderCustomerShipping,
  type OrderShippingStatus,
  productionOfOrder,
  shippingStatusesOfOrders,
  unshippedOrderCount,
} from './timeline'

export type { CustomerShipment, OrderCustomerShipping, OrderShippingStatus }
export type { ProductionFinding } from './findings'
export type {
  FulfillmentOrder,
  ProductionData,
  ProductionLine,
  ProductionOrderEvent,
  ProductionOrders,
  ShippingNotificationOrder,
} from './orders'
export type {
  ProductionPdfDocument,
  ProductionPdfGenerator,
  ProductionPdfResult,
} from './pdf/generator'
export type { ProductionPdfError } from './pdf/renderer'
export { cancelProduction, customerShippingOfOrders, requestProduction }

/**
 * The production module: destinations, the durable pipeline (split, PDF generation, SFTP delivery,
 * SPOD submission), fulfillment, and the partner's webhook. It reads paid orders through
 * `orders`, the order module's implementation of the read contracts declared here, so the edge runs
 * one way, `order → production` (#248). The composition root mounts `routes`, calls
 * `worker.start()` once and `worker.stop()` at shutdown, hands `requestProduction` to the paid
 * transition and `productionPdfGenerator` to the admin order downloads, and `findings` (the stalled
 * rows of the pipeline), `ofOrder` (one order's production state), and `releaseSpodJob` (the
 * admin's release of a quarantined SPOD job) to the operations module. Its worker also reads the
 * partner's stock into the article module every 15 minutes, and `refreshSpodStock` reads it once
 * more for the checkout.
 *
 * It refuses to start when a SPOD destination exists while `settings.spod` is missing: a channel
 * whose shipments arrive by webhook could not report one, and the worker must not submit a paid
 * order during a startup that is about to fail. It also creates the artifact root, so an unusable
 * root fails the startup instead of the first generation.
 */
export async function createProductionModule({
  db,
  settings,
  email,
  suppliers,
  articleCatalog,
  spodCatalogSync,
  spodStock,
  spod,
  accounts,
  orders,
  alertEmails,
}: {
  db: Kysely<Tables>
  settings: Settings['production']
  email: Pick<EmailModule, 'outbox'>
  suppliers: Pick<SupplierModule, 'find' | 'ids'>
  articleCatalog: Pick<ArticleCatalog, 'find'>
  spodCatalogSync: Pick<SpodCatalogSync, 'start' | 'state'>
  spodStock: Pick<SpodStock, 'record' | 'keysOf'>
  spod: SubmissionClient & WebhookClient & StockClient
  accounts: SupplierAccounts
  orders: ProductionOrders
  /** The operations addresses the SPOD ops alert goes to, empty when none is set. */
  alertEmails: readonly string[]
}) {
  const secrets = createSecretBox(settings.secretsKey)
  const destinations = createDestinationRepository(db, secrets)
  if (settings.spod === null && (await destinations.hasSpodDestination())) {
    throw new Error(
      'A print-on-demand destination exists, so production.spod.webhookSecret and ' +
        'operations.alertEmails are required',
    )
  }
  const artifacts = await createArtifactStore(settings.artifactRoot)
  const loadOrder = createOrderLoader(orders, articleCatalog)
  const spodOrders = createSpodOrderRepository({
    db,
    outbox: email.outbox,
    orders,
    alertEmails,
    secrets,
  })
  const worker = createProductionWorker({
    db,
    loadOrder,
    artifacts,
    outbox: email.outbox,
    orders,
    spodOrders,
    spod,
    secrets,
  })

  const stockSync = createSpodStockSync({ destinations, spod, stock: spodStock })

  const fulfillment = createFulfillmentService({
    repository: createFulfillmentRepository(db, email.outbox, orders),
    orders,
    suppliers,
    artifacts,
    spodOrders,
  })

  const routes = new Hono()
  routes.route(
    '/',
    destinationRoutes(
      createDestinationService(
        destinations,
        settings.spod === null
          ? null
          : createSpodWebhooks(
              spod,
              `${settings.spod.webhookBaseUrl}${SPOD_WEBHOOK_PATH}${encodeURIComponent(settings.spod.webhookSecret)}`,
            ),
        spodCatalogSync,
      ),
    ),
  )
  routes.route('/', fulfillmentRoutes(fulfillment, accounts, settings.spod?.webhookSecret ?? null))
  routes.route('/', spodSimulationRoutes(db, secrets, spod))
  return {
    routes,
    productionPdfGenerator: createProductionPdfGenerator(loadOrder),
    requestProduction,
    findings: async (now: Date) => productionFindings(db, now, await suppliers.ids()),
    /** The production section of one order's admin timeline: request, jobs, deliveries, SPOD. */
    ofOrder: (orderId: number) => productionOfOrder(db, orderId),
    /** The shipping status per order across its production jobs, for the admin order list. */
    shippingStatuses: (orderIds: readonly number[]) => shippingStatusesOfOrders(db, orderIds),
    /** How many paid orders still have something to ship (the admin menu's order badge). */
    unshippedOrderCount: () => unshippedOrderCount(db),
    /**
     * An admin's release of a quarantined SPOD job after looking at the partner's backoffice;
     * answers the job's admin view (SPOD fulfillment, "Reconciling a quarantined job").
     */
    releaseSpodJob: fulfillment.releaseSpodJob,
    /** Reads the partner's stock of a cart's SPOD lines right before its checkout. */
    refreshSpodStock: stockSync.refresh,
    worker: {
      start: () => {
        worker.start()
        stockSync.start()
      },
      stop: async () => {
        await Promise.all([worker.stop(), stockSync.stop()])
      },
    },
  }
}

export type ProductionModule = Awaited<ReturnType<typeof createProductionModule>>
