import { Hono } from 'hono'
import type { Kysely, Transaction } from 'kysely'
import type { ArticleCatalog } from '@/modules/article'
import type { EmailModule } from '@/modules/email'
import type { ImageModule } from '@/modules/image'
import { customerShippingOfOrders, type ProductionOrders } from '@/modules/production'
import type { PromotionCodes } from '@/modules/promotion'
import type { Auth } from '@/platform/auth/auth'
import type { Tables } from '@/platform/db/database'
import type { Settings } from '@/platform/settings'
import { createMolliePayments, type MolliePayments } from './payment/mollie'
import { createPaymentRepository } from './payment/repository'
import { paymentRoutes } from './payment/routes'
import { createPaymentService } from './payment/service'
import { createOrderRepository, recordEvent } from './repository'
import { adminPdfRoutes, orderRoutes } from './routes'
import { createOrderService, type PrintImageReads } from './service'
import { createOrderTransitions } from './transitions'

export type { MolliePayment, MolliePayments } from './payment/mollie'
export type { OrderFinding } from './payment/repository'
export type { StartPaymentOptions, StartPaymentResult } from './payment/service'
export type {
  ManualChange,
  OrderAddress,
  OrderItemReference,
  PayableOrder,
  PlaceOrderInput,
} from './repository'
export type { PayableResult, PlaceOrderResult, PrintImageReads } from './service'
export type { CancelResult, PaidResult } from './transitions'

/**
 * The order module with its payment: the customer's order reads, the mail-link lookup, the Mollie
 * webhook, and the `orders` object the other modules use. It is created *before* production,
 * which receives `orders` as its `ProductionOrders`; the two admin PDF routes need
 * production's generator and are therefore a function the composition root calls afterwards:
 * `app.route('/', order.adminPdfRoutes(production.productionPdfGenerator))`. The paid transition
 * imports `requestProduction`, a plain function, so no instance of production is needed for it.
 * `printImages` is the cart module's `createPrintImageReads(db)`, a plain read the composition root
 * creates before this module (the cart itself is created after it, with `orders`). `mollie`
 * defaults to the Mollie adapter on the global `fetch`; tests hand in a stub.
 */
export function createOrderModule({
  db,
  settings,
  articleCatalog,
  promotionCodes,
  email,
  images,
  printImages,
  guestTokens,
  mollie = createMolliePayments(settings.mollie),
}: {
  db: Kysely<Tables>
  settings: { mollie: Settings['mollie']; frontendBaseUrl: string }
  articleCatalog: Pick<ArticleCatalog, 'find'>
  promotionCodes: Pick<PromotionCodes, 'hasReservation' | 'reserve' | 'redeem' | 'release'>
  email: { outbox: Pick<EmailModule['outbox'], 'enqueue'> }
  images: Pick<ImageModule, 'privateStorage'>
  printImages: PrintImageReads
  guestTokens: Auth['guestTokens']
  mollie?: MolliePayments
}) {
  const repository = createOrderRepository(db)
  const paymentRepository = createPaymentRepository(db)
  /** The permanent page of one order; the token is URL-safe, so nothing needs escaping. */
  const orderUrl = (accessToken: string) => `${settings.frontendBaseUrl}/order/${accessToken}`
  const transitions = createOrderTransitions({ promotionCodes, email, orderUrl })
  const payments = createPaymentService({
    db,
    repository: paymentRepository,
    mollie,
    transitions,
    promotionCodes,
  })
  const service = createOrderService({
    repository,
    articleCatalog,
    images,
    printImages,
    payments,
    shippingOfOrders: (orderIds) => customerShippingOfOrders(db, orderIds),
    orderUrl,
  })

  const productionOrders: ProductionOrders = {
    productionData: service.productionData,
    fulfillmentOrders: repository.fulfillmentOrders,
    shippingNotificationOrder: service.shippingNotificationOrder,
    recordEvent,
  }

  const routes = new Hono()
  routes.route('/', orderRoutes(service, guestTokens))
  routes.route('/', paymentRoutes(payments, settings.mollie.webhookSecret))
  return {
    routes,
    adminPdfRoutes,
    orders: {
      /** Checkout TX1: places the order in `trx`; its confirmation mail waits for the payment. */
      place: service.place,
      /** The retry journey's read: the order a payment is started for again. */
      payable: service.payable,
      /** Checkout TX1 for a free order: the paid transition (and its mail) in `trx`, recorded as the customer's. */
      confirmFree: (trx: Transaction<Tables>, orderId: number) =>
        transitions.markPaid(trx, orderId, { actorType: 'CUSTOMER', cause: 'FREE_ORDER' }),
      /** Gives up a pending order and releases its reservation, in `trx`; `startPayment` calls it itself. */
      cancel: transitions.cancel,
      /** Starts (or re-answers) the payment of an order; its own transaction, outside the caller's. */
      startPayment: payments.startPayment,
      /** The reorder references of one ordered line the caller owns. */
      orderItem: repository.orderItem,
      /** The print images ordered lines point at, which the cart's orphan answer must keep. */
      printImageIds: repository.printImageIds,
      /** The stalled payments, for the operations worker. */
      findings: paymentRepository.findings,
      /**
       * Asks Mollie about every payment under way for over 15 minutes, stopping between payments
       * once `signal` is aborted; the operations worker's first step.
       */
      reconcilePayments: payments.reconcile,
      /**
       * An admin's recheck of one order's payment with Mollie, recorded with the admin's user id;
       * answers the order's `{ status, paymentStatus }` read again afterwards.
       */
      recheckPayment: payments.recheck,
      /**
       * An admin's manual status change (`PENDING` to `PAID`, any other to `CANCELLED`) with the
       * mandatory reason, running every step of the new status; answers `{ status }`.
       */
      changeStatus: payments.changeStatus,
      /**
       * The admin timeline's order: the order with contact data and addresses (never the access
       * token), its payments, and its history; `undefined` for an unknown id.
       */
      adminOrder: repository.adminOrder,
      /** The newest orders for the admin list, optionally of exactly one e-mail address. */
      adminOrders: service.adminOrders,
      /** How many paid orders each user has placed, for admin verification signals. */
      paidOrderCounts: repository.paidOrderCounts,
      /** The three reads and the history write production is created with. */
      ...productionOrders,
    },
  }
}

export type OrderModule = ReturnType<typeof createOrderModule>
export type Orders = OrderModule['orders']
