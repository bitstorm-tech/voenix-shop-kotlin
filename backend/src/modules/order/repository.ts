import { sql, type ExpressionBuilder, type Kysely, type Transaction } from 'kysely'
import type { ArticleType, CatalogVariant } from '@/modules/article'
import type {
  CustomerShipment,
  FulfillmentOrder,
  OrderShippingStatus,
  ProductionOrderEvent,
} from '@/modules/production'
import { read, type Tables } from '@/platform/db/database'
import type { PaymentStatus } from './payment/mollie'
import { isLive } from './payment/repository'
import type { OrderStatus, OrdersTable } from './schema'
import './schema'

/** One postal address as an order stores it; street and house number stay two fields. */
export interface OrderAddress {
  firstName: string
  lastName: string
  street: string
  houseNumber: string
  postalCode: string
  city: string
  country: string
}

/**
 * A placed order as a payment is built from it: the amount, the customer, the two stored
 * addresses, and the cart it came from (which a successful payment start closes), nothing else.
 * Both a placement and the retry read answer this shape, built from the stored columns either way.
 * `billingAddress` is always present: "same address" was resolved into the billing columns at
 * placement.
 */
export interface PayableOrder {
  orderId: number
  cartId: number
  totalCents: number
  email: string
  phone: string | null
  shippingAddress: OrderAddress
  billingAddress: OrderAddress
}

/** A paid order as its invoice prints it; every amount is the stored one, in gross cents. */
export interface InvoiceOrder {
  orderId: number
  /** The `Europe/Berlin` day of `ORDER_PAID`, `YYYY-MM-DD`: the invoice date. */
  paidOn: string
  billingAddress: OrderAddress
  subtotalCents: number
  shippingCostCents: number
  discountCents: number
  totalCents: number
  lines: {
    articleName: string
    variantName: string
    quantity: number
    priceCents: number
    promptPriceCents: number
    vatPercent: number
  }[]
}

/** One line of an order answer, exactly as it was ordered. */
export interface OrderLineView {
  orderItemId: number
  articleId: number
  variantId: number
  articleType: ArticleType
  articleName: string
  variantName: string
  quantity: number
  price: number
  promptPrice: number
  imageId: number | null
}

/**
 * The one representation the history, the detail read, and the token lookup answer. Every amount
 * is stored, never recalculated; `paymentStatus` is `null` when the order has no payment at all
 * (a free order, or one whose payment was never started); `shippingStatus` is `null` before
 * production is requested and `shipments` holds every shipped parcel with its shop-built tracking
 * link.
 */
export interface OrderView {
  orderId: number
  createdAt: string
  status: OrderStatus
  paymentStatus: PaymentStatus | null
  shippingStatus: OrderShippingStatus | null
  shipments: CustomerShipment[]
  subtotal: number
  shippingCost: number
  discountAmount: number
  total: number
  items: OrderLineView[]
}

type OrderRecord = Omit<OrderView, 'paymentStatus' | 'shippingStatus' | 'shipments'>

/** What made the shop ask Mollie about a payment: its webhook, a detail read, the scan, or an admin. */
export type PaymentCause = 'WEBHOOK' | 'REFRESH' | 'RECONCILIATION' | 'ADMIN_RECHECK'

/** An admin's status change by hand, with the reason the admin had to give. */
export interface ManualChange {
  actorType: 'ADMIN'
  actorId: number
  cause: 'MANUAL'
  note: string
}

/** Who paid an order: the shop on a payment Mollie reported, the customer's free checkout, or an admin. */
export type PaidBy =
  | { actorType: 'SYSTEM'; cause: PaymentCause }
  | { actorType: 'CUSTOMER'; cause: 'FREE_ORDER' }
  | ManualChange

/** Who cancelled an order: the payment start Mollie refused, or an admin. */
export type CancelledBy = { actorType: 'SYSTEM'; cause: 'PAYMENT_START_REFUSED' } | ManualChange

/**
 * One entry of an order's history (`order_events`), the kinds of the history table in the Order
 * package guide. Production writes its two kinds through `recordEvent` of the `ProductionOrders`
 * it is created with; `details` holds bounded values only, never provider text.
 */
export type OrderEvent =
  | ProductionOrderEvent
  | { kind: 'ORDER_PLACED'; actorType: 'CUSTOMER' }
  | { kind: 'PAYMENT_STARTED'; actorType: 'CUSTOMER'; details: { paymentId: number } }
  | {
      kind: 'PAYMENT_STATUS_CHANGED'
      actorType: 'SYSTEM'
      cause: PaymentCause
      /** The admin who asked for an `ADMIN_RECHECK`; `null` for every other cause. */
      actorId: number | null
      details: { paymentId: number; from: PaymentStatus; to: PaymentStatus }
    }
  | {
      kind: 'PAYMENT_REFUNDED'
      actorType: 'SYSTEM'
      cause: PaymentCause
      actorId: number | null
      details: { paymentId: number; amountCents: number; totalRefundedCents: number }
    }
  | {
      kind: 'PAYMENT_CHARGEBACK'
      actorType: 'SYSTEM'
      cause: PaymentCause
      actorId: number | null
      details: { paymentId: number; amountCents: number; totalChargedBackCents: number }
    }
  | ({ kind: 'ORDER_PAID' } & PaidBy)
  | ({ kind: 'ORDER_CANCELLED' } & CancelledBy)

/** The references a reorder builds a new cart line from; no price, no quantity. */
export interface OrderItemReference {
  articleId: number
  variantId: number
  promptId: number | null
  printImageId: number | null
}

/** The whole stored order the two worker reads (production, shipping mail) are built from. */
export interface StoredOrder extends PayableOrder {
  /** The bearer credential behind the permanent link; never log it, never answer it. */
  accessToken: string
  orderDate: string
  subtotalCents: number
  shippingCostCents: number
  discountCents: number
  lines: StoredLine[]
}

export interface StoredLine {
  articleId: number
  variantId: number
  articleName: string
  variantName: string
  supplierArticleNumber: string | null
  quantity: number
  /** What the customer paid for one piece: the variant's price plus the prompt's, in cents. */
  unitPriceCents: number
  printImageId: number | null
  printTemplateWidthMm: number | null
  printTemplateHeightMm: number | null
  documentFormatWidthMm: number | null
  documentFormatHeightMm: number | null
  documentFormatMarginBottomMm: number | null
  spodHotspot: string | null
}

/** One line to place: what was chosen and the prices the customer was quoted in the cart. */
export interface PlaceOrderLine {
  articleId: number
  variantId: number
  quantity: number
  priceCents: number
  promptPriceCents: number
  promptId: number | null
  printImageId: number | null
}

/**
 * Everything one placement needs, already decided and validated by the checkout. The order
 * stores `total = subtotal + shipping - discount`, never a passed-in total; `billingAddress: null`
 * means "same as shipping".
 */
export interface PlaceOrderInput {
  cartId: number
  userId: number | null
  guestToken: string | null
  promotionId: number | null
  shippingAddress: OrderAddress
  billingAddress: OrderAddress | null
  email: string
  phone: string | null
  subtotalCents: number
  shippingCostCents: number
  discountCents: number
  lines: PlaceOrderLine[]
}

export type OrderRepository = ReturnType<typeof createOrderRepository>

const payableColumns = [
  'id',
  'cart_id',
  'total_cents',
  'email',
  'phone',
  'shipping_first_name',
  'shipping_last_name',
  'shipping_street',
  'shipping_house_number',
  'shipping_postal_code',
  'shipping_city',
  'shipping_country',
  'billing_first_name',
  'billing_last_name',
  'billing_street',
  'billing_house_number',
  'billing_postal_code',
  'billing_city',
  'billing_country',
] as const

const recordColumns = [
  'id',
  'created_at',
  'status',
  'subtotal_cents',
  'shipping_cost_cents',
  'discount_cents',
  'total_cents',
] as const

export function createOrderRepository(db: Kysely<Tables>) {
  return {
    /** The caller's orders, newest first; ties break on the id. */
    history: (userId: number | null, guestToken: string | null) =>
      read(db, async (trx) => {
        const rows = await trx
          .selectFrom('orders')
          .select(recordColumns)
          .where(readable(userId, guestToken))
          .orderBy('created_at', 'desc')
          .orderBy('id', 'desc')
          .execute()
        return withLines(trx, rows)
      }),

    /** One order of the caller; `undefined` for an unknown *and* a foreign id. */
    order: (orderId: number, userId: number | null, guestToken: string | null) =>
      read(db, async (trx) => {
        const rows = await trx
          .selectFrom('orders')
          .select(recordColumns)
          .where('id', '=', orderId)
          .where(readable(userId, guestToken))
          .execute()
        return (await withLines(trx, rows))[0]
      }),

    /** The one order a token opens. The token is the credential, so no ownership rule applies. */
    orderByToken: (token: string) =>
      read(db, async (trx) => {
        const rows = await trx
          .selectFrom('orders')
          .select(recordColumns)
          .where('access_token', '=', token)
          .execute()
        return (await withLines(trx, rows))[0]
      }),

    /**
     * What the invoice of one paid order of the caller is printed from: the billing address, the
     * stored amounts, the lines with their VAT rate, and the day it was paid. `undefined` for an
     * unknown, a foreign, and an unpaid order alike.
     */
    invoice: (
      orderId: number,
      userId: number | null,
      guestToken: string | null,
    ): Promise<InvoiceOrder | undefined> =>
      read(db, async (trx) => {
        const row = await trx
          .selectFrom('orders')
          .select([...payableColumns, 'subtotal_cents', 'shipping_cost_cents', 'discount_cents'])
          .select((eb) =>
            eb
              .selectFrom('order_events')
              .select((events) => events.fn.max('occurred_at').as('paid_at'))
              .whereRef('order_events.order_id', '=', 'orders.id')
              .where('kind', '=', 'ORDER_PAID')
              .as('paid_at'),
          )
          .where('id', '=', orderId)
          .where('status', '=', 'PAID')
          .where(readable(userId, guestToken))
          .executeTakeFirst()
        if (row === undefined) return undefined
        const lines = await trx
          .selectFrom('order_items')
          .select([
            'article_name as articleName',
            'variant_name as variantName',
            'quantity',
            'price_cents as priceCents',
            'prompt_price_cents as promptPriceCents',
            'vat_percent as vatPercent',
          ])
          .where('order_id', '=', orderId)
          .orderBy('position')
          .execute()
        if (row.paid_at === null) throw new Error(`Paid order ${String(orderId)} has no ORDER_PAID`)
        return {
          orderId,
          paidOn: berlinDate(new Date(row.paid_at)),
          billingAddress: toPayableOrder(row).billingAddress,
          subtotalCents: row.subtotal_cents,
          shippingCostCents: row.shipping_cost_cents,
          discountCents: row.discount_cents,
          totalCents: row.total_cents,
          lines,
        }
      }),

    /** One order of the caller with its status, for the retry-payment journey. */
    payable: (orderId: number, userId: number | null, guestToken: string | null) =>
      read(db, (trx) =>
        trx
          .selectFrom('orders')
          .select([...payableColumns, 'status'])
          .where('id', '=', orderId)
          .where(readable(userId, guestToken))
          .executeTakeFirst(),
      ),

    /** The reorder references of one ordered line, or `undefined` when unknown or foreign. */
    orderItem: (
      orderItemId: number,
      userId: number | null,
      guestToken: string | null,
    ): Promise<OrderItemReference | undefined> =>
      read(db, (trx) =>
        trx
          .selectFrom('order_items')
          .innerJoin('orders', 'orders.id', 'order_items.order_id')
          .select([
            'order_items.article_id as articleId',
            'order_items.variant_id as variantId',
            'order_items.prompt_id as promptId',
            'order_items.print_image_id as printImageId',
          ])
          .where('order_items.id', '=', orderItemId)
          .where(readable(userId, guestToken))
          .executeTakeFirst(),
      ),

    /** The id of every print image an ordered line points at, for the image module's orphan list. */
    printImageIds: async (): Promise<number[]> => {
      const rows = await read(db, (trx) =>
        trx
          .selectFrom('order_items')
          .select('print_image_id')
          .distinct()
          .where('print_image_id', 'is not', null)
          .execute(),
      )
      return rows.flatMap((row) => (row.print_image_id === null ? [] : [row.print_image_id]))
    },

    /**
     * The whole stored order without an ownership rule: its callers are the production worker and
     * the shipping mail, never a customer, and no route reaches it. A line carries its print image
     * id only; the file name is the cart module's to answer (see `PrintImageReads`).
     */
    storedOrder: (orderId: number): Promise<StoredOrder | undefined> =>
      read(db, (trx) => storedOrder(trx, orderId)),

    /**
     * One order as the admin timeline shows it, without an ownership rule and never with its
     * access token: the order answer plus the customer's contact data, both addresses, the cart,
     * the promotion, and `updatedAt`; every payment attempt; and the order's history, oldest
     * first. `paymentStatus` is the current payment's, picked as `currentPayments` picks it: the
     * live one, otherwise the last attempt.
     */
    adminOrder: (orderId: number) =>
      read(db, async (trx) => {
        const row = await trx
          .selectFrom('orders')
          .select([
            ...payableColumns,
            'created_at',
            'status',
            'subtotal_cents',
            'shipping_cost_cents',
            'discount_cents',
            'promotion_id',
            'updated_at',
          ])
          .where('id', '=', orderId)
          .executeTakeFirst()
        if (row === undefined) return undefined
        const payments = await trx
          .selectFrom('payments')
          .select([
            'id as paymentId',
            'mollie_payment_id as molliePaymentId',
            'status',
            'amount_cents as amount',
            'created_at as createdAt',
            'updated_at as updatedAt',
          ])
          .where('order_id', '=', orderId)
          .orderBy('id')
          .execute()
        const events = await trx
          .selectFrom('order_events')
          .select([
            'id',
            'occurred_at as occurredAt',
            'kind',
            'actor_type as actorType',
            'actor_id as actorId',
            'cause',
            'details',
            'note',
          ])
          .where('order_id', '=', orderId)
          .orderBy('id')
          .execute()
        const { email, phone, cartId, shippingAddress, billingAddress } = toPayableOrder(row)
        const current = payments.find((payment) => isLive(payment.status)) ?? payments.at(-1)
        return (await withLines(trx, [row])).map((record) => ({
          order: {
            ...record,
            paymentStatus: current?.status ?? null,
            email,
            phone,
            shippingAddress,
            billingAddress,
            cartId,
            promotionId: row.promotion_id,
            updatedAt: row.updated_at.toISOString(),
          },
          payments,
          events,
        }))[0]
      }),

    /**
     * The newest orders for the admin list, `limit` at most, newest first; with `email` only the
     * orders placed with exactly that address, compared case-insensitively.
     */
    adminOrders: ({ email, limit }: { email: string | null; limit: number }) =>
      read(db, (trx) =>
        trx
          .selectFrom('orders')
          .select([
            'id as orderId',
            'created_at as createdAt',
            'status',
            'total_cents as total',
            'email',
          ])
          .$if(email !== null, (query) =>
            query.where((eb) =>
              eb(eb.fn('lower', ['email']), '=', eb.fn('lower', [eb.val(email)])),
            ),
          )
          .orderBy('created_at', 'desc')
          .orderBy('id', 'desc')
          .limit(limit)
          .execute(),
      ),

    /** Exactly the nine fields a supplier may see, for a whole page of orders in one statement. */
    fulfillmentOrders: async (
      orderIds: Iterable<number>,
    ): Promise<Map<number, FulfillmentOrder>> => {
      const wanted = [...orderIds]
      if (wanted.length === 0) return new Map()
      const rows = await read(db, (trx) =>
        trx
          .selectFrom('orders')
          .select([
            'id',
            'created_at',
            'shipping_first_name',
            'shipping_last_name',
            'shipping_street',
            'shipping_house_number',
            'shipping_postal_code',
            'shipping_city',
            'shipping_country',
          ])
          .where('id', 'in', wanted)
          .execute(),
      )
      return new Map(
        rows.map((row) => [
          row.id,
          {
            orderId: row.id,
            orderDate: berlinDate(row.created_at),
            customerFirstName: row.shipping_first_name,
            customerLastName: row.shipping_last_name,
            shippingStreet: row.shipping_street,
            shippingHouseNumber: row.shipping_house_number,
            shippingPostalCode: row.shipping_postal_code,
            shippingCity: row.shipping_city,
            shippingCountry: row.shipping_country,
          },
        ]),
      )
    },

    /** How many paid orders each user in `userIds` has placed; users with none are absent. */
    paidOrderCounts: async (userIds: readonly number[]): Promise<Map<number, number>> => {
      const unique = [...new Set(userIds)]
      if (unique.length === 0) return new Map()
      const rows = await read(db, (trx) =>
        trx
          .selectFrom('orders')
          .select(['user_id', (eb) => eb.fn.countAll<number>().as('count')])
          .where('user_id', 'in', unique)
          .where('status', '=', 'PAID')
          .groupBy('user_id')
          .$narrowType<{ user_id: number }>()
          .execute(),
      )
      return new Map(rows.map((row) => [row.user_id, row.count]))
    },
  }
}

/** The live (not cancelled) order of a cart with its status, read inside the caller's transaction. */
export async function liveOrderOfCart(
  trx: Transaction<Tables>,
  cartId: number,
): Promise<{ order: PayableOrder; status: OrderStatus } | undefined> {
  const row = await trx
    .selectFrom('orders')
    .select([...payableColumns, 'status'])
    .where('cart_id', '=', cartId)
    .where('status', '<>', 'CANCELLED')
    .executeTakeFirst()
  return row === undefined ? undefined : { order: toPayableOrder(row), status: row.status }
}

/**
 * Writes the order and its lines in the customer's order (`position`) inside the caller's
 * transaction, snapshotting what `snapshots` says about every line. The caller resolved every line
 * before; a missing snapshot is a bug and throws.
 */
export async function insertOrder(
  trx: Transaction<Tables>,
  input: PlaceOrderInput,
  accessToken: string,
  snapshotOf: (line: PlaceOrderLine) => CatalogVariant,
): Promise<{ orderId: number; createdAt: Date }> {
  const billing = input.billingAddress ?? input.shippingAddress
  const shipping = input.shippingAddress
  const { id, created_at } = await trx
    .insertInto('orders')
    .values({
      cart_id: input.cartId,
      guest_session_token: input.guestToken,
      user_id: input.userId,
      promotion_id: input.promotionId,
      access_token: accessToken,
      status: 'PENDING',
      shipping_first_name: shipping.firstName,
      shipping_last_name: shipping.lastName,
      shipping_street: shipping.street,
      shipping_house_number: shipping.houseNumber,
      shipping_postal_code: shipping.postalCode,
      shipping_city: shipping.city,
      shipping_country: shipping.country,
      billing_first_name: billing.firstName,
      billing_last_name: billing.lastName,
      billing_street: billing.street,
      billing_house_number: billing.houseNumber,
      billing_postal_code: billing.postalCode,
      billing_city: billing.city,
      billing_country: billing.country,
      email: input.email,
      phone: input.phone,
      subtotal_cents: input.subtotalCents,
      shipping_cost_cents: input.shippingCostCents,
      discount_cents: input.discountCents,
      total_cents: input.subtotalCents + input.shippingCostCents - input.discountCents,
    })
    .returning(['id', 'created_at'])
    .executeTakeFirstOrThrow()
  await trx
    .insertInto('order_items')
    .values(
      input.lines.map((line, index) => {
        const snapshot = snapshotOf(line)
        if (snapshot.salesVatPercent === null) throw new Error('A purchasable line has a VAT rate')
        return {
          order_id: id,
          position: index + 1,
          article_id: line.articleId,
          variant_id: line.variantId,
          article_type: snapshot.articleType,
          article_name: snapshot.articleName,
          variant_name: snapshot.variantName,
          supplier_article_number: snapshot.supplierArticleNumber,
          print_template_width_mm: snapshot.printTemplateWidthMm,
          print_template_height_mm: snapshot.printTemplateHeightMm,
          document_format_width_mm: snapshot.documentFormatWidthMm,
          document_format_height_mm: snapshot.documentFormatHeightMm,
          document_format_margin_bottom_mm: snapshot.documentFormatMarginBottomMm,
          spod_hotspot: snapshot.spodHotspot,
          quantity: line.quantity,
          vat_percent: snapshot.salesVatPercent,
          price_cents: line.priceCents,
          prompt_price_cents: line.promptPriceCents,
          prompt_id: line.promptId,
          print_image_id: line.printImageId,
        }
      }),
    )
    .execute()
  return { orderId: id, createdAt: created_at }
}

/**
 * Locks the order row with `SELECT … FOR NO KEY UPDATE` before its status is read, so two writers
 * of one order (a confirmation, a cancellation, a payment start) queue up instead of both deciding
 * from `PENDING`. Not `FOR UPDATE`: an `order_events` insert takes a `KEY SHARE` lock on the order
 * through its foreign key, and a writer that holds the payment row first (the live and the
 * amount-mismatch branches of `applyReported`) would deadlock against a writer that holds the order
 * and wants the payment. No transition changes the order's key, so the weaker lock loses nothing.
 * The lock order of this module is always orders, then payments, then promotions.
 */
export function lockOrder(trx: Transaction<Tables>, orderId: number) {
  return trx
    .selectFrom('orders')
    .select(['status', 'cart_id as cartId', 'user_id as userId', 'promotion_id as promotionId'])
    .where('id', '=', orderId)
    .forNoKeyUpdate()
    .executeTakeFirst()
}

/** The whole stored order, read in the caller's transaction: the paid transition renders the
 * confirmation mail from it, also for a free order placed in that same, uncommitted transaction. */
export async function storedOrder(
  trx: Transaction<Tables>,
  orderId: number,
): Promise<StoredOrder | undefined> {
  const row = await trx
    .selectFrom('orders')
    .select([
      ...payableColumns,
      'access_token',
      'created_at',
      'subtotal_cents',
      'shipping_cost_cents',
      'discount_cents',
    ])
    .where('id', '=', orderId)
    .executeTakeFirst()
  if (row === undefined) return undefined
  const lines = await trx
    .selectFrom('order_items')
    .select([
      'article_id as articleId',
      'variant_id as variantId',
      'article_name as articleName',
      'variant_name as variantName',
      'supplier_article_number as supplierArticleNumber',
      'quantity',
      (eb) => eb('price_cents', '+', eb.ref('prompt_price_cents')).as('unitPriceCents'),
      'print_image_id as printImageId',
      'print_template_width_mm as printTemplateWidthMm',
      'print_template_height_mm as printTemplateHeightMm',
      'document_format_width_mm as documentFormatWidthMm',
      'document_format_height_mm as documentFormatHeightMm',
      'document_format_margin_bottom_mm as documentFormatMarginBottomMm',
      'spod_hotspot as spodHotspot',
    ])
    .where('order_id', '=', orderId)
    .orderBy('position')
    .execute()
  return {
    ...toPayableOrder(row),
    accessToken: row.access_token,
    orderDate: berlinDate(row.created_at),
    subtotalCents: row.subtotal_cents,
    shippingCostCents: row.shipping_cost_cents,
    discountCents: row.discount_cents,
    lines,
  }
}

/** Appends one event to the order's history, inside the transaction of the transition it describes. */
export async function recordEvent(
  trx: Transaction<Tables>,
  orderId: number,
  event: OrderEvent,
): Promise<void> {
  await trx
    .insertInto('order_events')
    .values({
      order_id: orderId,
      kind: event.kind,
      actor_type: event.actorType,
      actor_id: 'actorId' in event ? event.actorId : null,
      cause: 'cause' in event ? event.cause : null,
      details: 'details' in event ? JSON.stringify(event.details) : null,
      note: 'note' in event ? event.note : null,
    })
    .execute()
}

export async function setOrderStatus(
  trx: Transaction<Tables>,
  orderId: number,
  status: OrderStatus,
): Promise<void> {
  await trx
    .updateTable('orders')
    .set({ status, updated_at: sql<Date>`now()` })
    .where('id', '=', orderId)
    .execute()
}

/**
 * "This order is the caller's": the signed-in customer it belongs to, or the guest token it was
 * placed with while it has no user. The `user_id IS NULL` half keeps the guest cookie a signed-in
 * checkout left behind from opening the account's order. No identity at all matches nothing.
 */
function readable(userId: number | null, guestToken: string | null) {
  return (eb: ExpressionBuilder<Tables, 'orders'>) => {
    const branches = []
    if (userId !== null) branches.push(eb('orders.user_id', '=', userId))
    if (guestToken !== null) {
      branches.push(
        eb.and([
          eb('orders.user_id', 'is', null),
          eb('orders.guest_session_token', '=', guestToken),
        ]),
      )
    }
    return eb.or(branches)
  }
}

/** The order records with their lines, one statement for all lines. */
async function withLines(
  trx: Transaction<Tables>,
  rows: {
    id: number
    created_at: Date
    status: OrderStatus
    subtotal_cents: number
    shipping_cost_cents: number
    discount_cents: number
    total_cents: number
  }[],
): Promise<OrderRecord[]> {
  if (rows.length === 0) return []
  const lines = await trx
    .selectFrom('order_items')
    .select([
      'order_id',
      'id as orderItemId',
      'article_id as articleId',
      'variant_id as variantId',
      'article_type as articleType',
      'article_name as articleName',
      'variant_name as variantName',
      'quantity',
      'price_cents as price',
      'prompt_price_cents as promptPrice',
      'print_image_id as imageId',
    ])
    .where(
      'order_id',
      'in',
      rows.map((row) => row.id),
    )
    .orderBy('position')
    .execute()
  const linesOf = new Map<number, OrderLineView[]>()
  for (const { order_id, ...line } of lines) {
    linesOf.set(order_id, [...(linesOf.get(order_id) ?? []), line])
  }
  return rows.map((row) => ({
    orderId: row.id,
    createdAt: row.created_at.toISOString(),
    status: row.status,
    subtotal: row.subtotal_cents,
    shippingCost: row.shipping_cost_cents,
    discountAmount: row.discount_cents,
    total: row.total_cents,
    items: linesOf.get(row.id) ?? [],
  }))
}

type PayableRow = { id: number } & Pick<OrdersTable, Exclude<(typeof payableColumns)[number], 'id'>>

export function toPayableOrder(row: PayableRow): PayableOrder {
  return {
    orderId: row.id,
    cartId: row.cart_id,
    totalCents: row.total_cents,
    email: row.email,
    phone: row.phone,
    shippingAddress: {
      firstName: row.shipping_first_name,
      lastName: row.shipping_last_name,
      street: row.shipping_street,
      houseNumber: row.shipping_house_number,
      postalCode: row.shipping_postal_code,
      city: row.shipping_city,
      country: row.shipping_country,
    },
    billingAddress: {
      firstName: row.billing_first_name,
      lastName: row.billing_last_name,
      street: row.billing_street,
      houseNumber: row.billing_house_number,
      postalCode: row.billing_postal_code,
      city: row.billing_city,
      country: row.billing_country,
    },
  }
}

const BERLIN_DATE = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/Berlin',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})

/**
 * The `Europe/Berlin` calendar day of an instant, `YYYY-MM-DD`: an order placed at 00:30 Berlin
 * time belongs to that Berlin day. Production, the supplier pages, and the mail all take the date
 * from here, so they can never name different days.
 */
export function berlinDate(instant: Date): string {
  return BERLIN_DATE.format(instant)
}
