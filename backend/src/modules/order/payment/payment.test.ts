import { beforeEach, describe, expect, test } from 'bun:test'
import { sql } from 'kysely'
import { write } from '@/platform/db/database'
import { stubMollie } from '@/test-fixtures'
import { count, testDatabase } from '@test-support/database'
import { guestCookie, jsonOf, testApp } from '@test-support/http'
import {
  orderEvents,
  orderModuleFor,
  placedOrder,
  placeInput,
  reserve,
  resetOrders,
  seedCart,
  seedPromotion,
  WEBHOOK_SECRET,
} from '../test-fixtures'

const database = testDatabase()

/** The module on a fresh Mollie stub, with one placed order of 44.70 € and a reserved coupon. */
async function placed() {
  const stub = stubMollie()
  const module = await orderModuleFor(database.db, stub.mollie)
  const cartId = await seedCart(database.db)
  const promotionId = await seedPromotion(database.db)
  await reserve(database.db, promotionId, cartId)
  const result = await write(database.db, (trx) =>
    module.orders.place(trx, placeInput(cartId, { promotionId, discountCents: 398 })),
  )
  if (result.kind !== 'placed') throw new Error('The test order was not placed')
  return { ...stub, module, order: result.order, app: testApp(module.routes) }
}

const payments = () =>
  database.db
    .selectFrom('payments')
    .select(['order_id', 'mollie_payment_id', 'status', 'amount_cents', 'checkout_url'])
    .orderBy('id')
    .execute()

const orderStatus = async () =>
  (await database.db.selectFrom('orders').select('status').executeTakeFirstOrThrow()).status

const webhook = (app: ReturnType<typeof testApp>, id: string | null, secret = WEBHOOK_SECRET) =>
  app.request(`/api/payments/webhook/${secret}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: id === null ? '' : new URLSearchParams({ id }).toString(),
  })

beforeEach(() => resetOrders(database.db))

describe('orders.startPayment', () => {
  test('creates and stores one payment, and a repeat answers it without a provider call', async () => {
    const { module, order, calls } = await placed()
    const started = await module.orders.startPayment(order)
    expect(started).toEqual({
      kind: 'started',
      checkoutUrl: 'https://mollie.test/checkout/tr_1_1',
    })
    expect(await module.orders.startPayment(order)).toEqual(started)
    expect(calls.create).toBe(1)
    expect(await payments()).toEqual([
      {
        order_id: 1,
        mollie_payment_id: 'tr_1_1',
        status: 'OPEN',
        amount_cents: 4072,
        checkout_url: 'https://mollie.test/checkout/tr_1_1',
      },
    ])
  })

  test('concurrent starts of one order queue on the order lock: one payment, one URL', async () => {
    const { module, order, calls } = await placed()
    const results = await Promise.all([
      module.orders.startPayment(order),
      module.orders.startPayment(order),
      module.orders.startPayment(order),
    ])
    expect(
      new Set(results.map((result) => (result.kind === 'started' ? result.checkoutUrl : null)))
        .size,
    ).toBe(1)
    expect(calls.create).toBe(1)
    expect(calls.cancel).toEqual([])
    expect(await count(database.db, 'payments')).toBe(1)
  })

  test('a terminal payment frees the slot and reservation, and a retry re-reserves before Mollie', async () => {
    const { module, order, report, app } = await placed()
    await module.orders.startPayment(order)
    report('tr_1_1', { status: 'EXPIRED' })
    expect((await webhook(app, 'tr_1_1')).status).toBe(200)
    expect(await count(database.db, 'promotion_reservations')).toBe(0)
    expect(await module.orders.startPayment(order, { cancelOnFailure: false })).toEqual({
      kind: 'started',
      checkoutUrl: 'https://mollie.test/checkout/tr_1_2',
    })
    expect((await payments()).map((payment) => payment.status)).toEqual(['EXPIRED', 'OPEN'])
    expect(await count(database.db, 'promotion_reservations')).toBe(1)
  })

  test('a retry whose promotion can no longer be reserved stops before Mollie', async () => {
    const { module, order, report, app, calls } = await placed()
    await module.orders.startPayment(order)
    report('tr_1_1', { status: 'EXPIRED' })
    expect((await webhook(app, 'tr_1_1')).status).toBe(200)
    await database.db
      .updateTable('promotions')
      .set({ ends_at: new Date('2020-01-01T00:00:00Z') })
      .execute()

    expect(await module.orders.startPayment(order, { cancelOnFailure: false })).toEqual({
      kind: 'promotionRejected',
      rejection: { kind: 'expired' },
    })
    expect(calls.create).toBe(1)
    expect(await orderStatus()).toBe('PENDING')
    expect(await count(database.db, 'promotion_reservations')).toBe(0)
  })

  test('a provider refusal cancels the order and releases its reservation when cancelOnFailure is true', async () => {
    const { module, order, state } = await placed()
    state.refuse = true
    expect(await module.orders.startPayment(order, { cancelOnFailure: true })).toEqual({
      kind: 'notStarted',
    })
    expect(await orderStatus()).toBe('CANCELLED')
    expect(await count(database.db, 'promotion_reservations')).toBe(0)
    expect(await count(database.db, 'payments')).toBe(0)
  })

  test('a provider refusal on retry keeps the order PENDING and releases a freshly acquired reservation', async () => {
    const { module, order, report, app, state } = await placed()
    await module.orders.startPayment(order)
    report('tr_1_1', { status: 'EXPIRED' })
    expect((await webhook(app, 'tr_1_1')).status).toBe(200)
    expect(await count(database.db, 'promotion_reservations')).toBe(0)

    state.refuse = true
    expect(await module.orders.startPayment(order, { cancelOnFailure: false })).toEqual({
      kind: 'notStarted',
    })
    expect(await orderStatus()).toBe('PENDING')
    expect(await count(database.db, 'promotion_reservations')).toBe(0)
    expect(
      (await orderEvents(database.db)).filter((event) => event.kind === 'ORDER_CANCELLED'),
    ).toEqual([])

    state.refuse = false
    expect(await module.orders.startPayment(order, { cancelOnFailure: false })).toEqual({
      kind: 'started',
      checkoutUrl: 'https://mollie.test/checkout/tr_1_3',
    })
    expect(await count(database.db, 'promotion_reservations')).toBe(1)
  })

  test('a refusal cancels the order under the lock a concurrent start waits on: no payment for a cancelled order', async () => {
    const { module, order, calls, mollie } = await placed()
    // Mollie refuses the first start and would accept the second. The first holds the order lock
    // through the refusal and the cancellation, so the second finds the order CANCELLED and starts
    // nothing; were the cancellation a transaction of its own, the second would create a live
    // payment and the first would then cancel the order the customer is about to pay.
    const create = mollie.create.bind(mollie)
    mollie.create = (payable, key) =>
      calls.create === 0 ? create(payable, key).then(() => null) : create(payable, key)

    const results = await Promise.all([
      module.orders.startPayment(order),
      module.orders.startPayment(order),
    ])

    expect(results).toEqual([{ kind: 'notStarted' }, { kind: 'notStarted' }])
    expect(calls.create).toBe(1)
    expect(await orderStatus()).toBe('CANCELLED')
    expect(await count(database.db, 'payments')).toBe(0)
    expect(await count(database.db, 'promotion_reservations')).toBe(0)
  })

  test('an order that is no longer pending gets no payment', async () => {
    const { module, order, calls } = await placed()
    await write(database.db, (trx) => module.orders.confirmFree(trx, order.orderId))
    expect(await module.orders.startPayment(order)).toEqual({ kind: 'notStarted' })
    expect(calls.create).toBe(0)
  })
})

describe('POST /api/payments/webhook/{secret}', () => {
  test('a paid payment pays the order once, however often Mollie delivers it', async () => {
    const { module, order, report, app } = await placed()
    await module.orders.startPayment(order)
    report('tr_1_1', { status: 'PAID' })

    const deliveries = await Promise.all([webhook(app, 'tr_1_1'), webhook(app, 'tr_1_1')])
    const again = await webhook(app, 'tr_1_1')

    expect(deliveries.map((response) => response.status)).toEqual([200, 200])
    expect(again.status).toBe(200)
    expect(await again.text()).toBe('')
    expect(await orderStatus()).toBe('PAID')
    expect((await payments())[0]?.status).toBe('PAID')
    expect(await count(database.db, 'promotion_redemptions')).toBe(1)
    expect(await count(database.db, 'production_requests')).toBe(1)
  })

  test('PAID and the paid transition commit together: a failed transition leaves the payment under way', async () => {
    const { module, order, report, app } = await placed()
    await module.orders.startPayment(order)
    report('tr_1_1', { status: 'PAID' })
    await sql`CREATE FUNCTION refuse_request() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN RAISE EXCEPTION 'production refused'; END $$`.execute(database.db)
    await sql`CREATE TRIGGER refuse_request BEFORE INSERT ON production_requests
      FOR EACH ROW EXECUTE FUNCTION refuse_request()`.execute(database.db)
    try {
      expect((await webhook(app, 'tr_1_1')).status).toBe(500)
    } finally {
      await sql`DROP TRIGGER refuse_request ON production_requests`.execute(database.db)
      await sql`DROP FUNCTION refuse_request()`.execute(database.db)
    }
    // Neither the payment nor the order moved, so the redelivery is not skipped as already PAID.
    expect((await payments())[0]?.status).toBe('OPEN')
    expect(await orderStatus()).toBe('PENDING')
    expect(await count(database.db, 'promotion_redemptions')).toBe(0)

    expect((await webhook(app, 'tr_1_1')).status).toBe(200)
    expect((await payments())[0]?.status).toBe('PAID')
    expect(await orderStatus()).toBe('PAID')
    expect(await count(database.db, 'production_requests')).toBe(1)
  })

  test('a stale answer never takes a paid payment back: OPEN after PAID leaves PAID', async () => {
    const { module, order, report, app } = await placed()
    await module.orders.startPayment(order)
    report('tr_1_1', { status: 'PAID' })
    expect((await webhook(app, 'tr_1_1')).status).toBe(200)

    report('tr_1_1', { status: 'OPEN' })
    expect((await webhook(app, 'tr_1_1')).status).toBe(200)

    expect((await payments())[0]?.status).toBe('PAID')
    expect(await orderStatus()).toBe('PAID')
    expect(await count(database.db, 'production_requests')).toBe(1)
  })

  test('a paid amount other than the one asked for does not pay the order', async () => {
    const { module, order, report, app } = await placed()
    await module.orders.startPayment(order)
    report('tr_1_1', { status: 'PAID', amountCents: 100 })
    expect((await webhook(app, 'tr_1_1')).status).toBe(200)
    expect(await orderStatus()).toBe('PENDING')
    expect(await count(database.db, 'production_requests')).toBe(0)
  })

  test.each(['FAILED', 'CANCELED'] as const)(
    'a %s payment keeps the order pending, releases the reservation, and sends no mail',
    async (status) => {
      const { module, order, report, app } = await placed()
      await module.orders.startPayment(order)
      report('tr_1_1', { status })
      expect((await webhook(app, 'tr_1_1')).status).toBe(200)
      expect(await orderStatus()).toBe('PENDING')
      expect((await payments())[0]?.status).toBe(status)
      expect(await count(database.db, 'promotion_reservations')).toBe(0)
      expect(await count(database.db, 'email_jobs')).toBe(0)
    },
  )

  test('the documented refusals: wrong secret, missing id, provider silent, unknown payment', async () => {
    const { app, calls, report, module, order } = await placed()
    const forbidden = await webhook(app, 'tr_1_1', 'wrong-secret-0123456789')
    expect(forbidden.status).toBe(403)
    expect(await jsonOf(forbidden)).toEqual({ message: 'Forbidden', errors: {} })
    expect(calls.find).toBe(0)

    const missing = await webhook(app, null)
    expect(missing.status).toBe(400)
    expect(await jsonOf(missing)).toEqual({ message: 'Missing payment id', errors: {} })

    expect((await webhook(app, 'tr_unknown_to_mollie')).status).toBe(502)

    await module.orders.startPayment(order)
    await database.db.deleteFrom('payments').execute()
    report('tr_1_1', { status: 'PAID' })
    expect((await webhook(app, 'tr_1_1')).status).toBe(200)
    expect(await orderStatus()).toBe('PENDING')
  })

  test('records refund and chargeback webhooks on an already-PAID payment idempotently and exposes chargeback findings', async () => {
    const { module, order, report, app } = await placed()
    await module.orders.startPayment(order)
    report('tr_1_1', { status: 'PAID' })
    expect((await webhook(app, 'tr_1_1')).status).toBe(200)

    // First partial refund delivered concurrently + repeated → recorded once.
    report('tr_1_1', { status: 'PAID', refundedAmountCents: 1000 })
    const concurrentRefunds = await Promise.all([webhook(app, 'tr_1_1'), webhook(app, 'tr_1_1')])
    expect(concurrentRefunds.map((response) => response.status)).toEqual([200, 200])
    expect((await webhook(app, 'tr_1_1')).status).toBe(200)

    // Second partial refund increases cumulative refunded total → records the delta only.
    report('tr_1_1', { status: 'PAID', refundedAmountCents: 2500 })
    expect((await webhook(app, 'tr_1_1')).status).toBe(200)

    // Chargeback webhook delivered twice → recorded once and reported as PAYMENT_CHARGEBACK finding.
    report('tr_1_1', { status: 'PAID', refundedAmountCents: 2500, chargedBackAmountCents: 4072 })
    expect((await webhook(app, 'tr_1_1')).status).toBe(200)
    expect((await webhook(app, 'tr_1_1')).status).toBe(200)

    const stored = await database.db
      .selectFrom('payments')
      .select(['status', 'refunded_amount_cents', 'charged_back_amount_cents'])
      .executeTakeFirstOrThrow()
    expect(stored).toEqual({
      status: 'PAID',
      refunded_amount_cents: 2500,
      charged_back_amount_cents: 4072,
    })

    const events = (await orderEvents(database.db))
      .filter((event) => event.kind === 'PAYMENT_REFUNDED' || event.kind === 'PAYMENT_CHARGEBACK')
      .map(({ kind, actorType, cause, details }) => [kind, actorType, cause, details])
    expect(events).toEqual([
      [
        'PAYMENT_REFUNDED',
        'SYSTEM',
        'WEBHOOK',
        { paymentId: 1, amountCents: 1000, totalRefundedCents: 1000 },
      ],
      [
        'PAYMENT_REFUNDED',
        'SYSTEM',
        'WEBHOOK',
        { paymentId: 1, amountCents: 1500, totalRefundedCents: 2500 },
      ],
      [
        'PAYMENT_CHARGEBACK',
        'SYSTEM',
        'WEBHOOK',
        { paymentId: 1, amountCents: 4072, totalChargedBackCents: 4072 },
      ],
    ])

    const findings = await module.orders.findings(new Date())
    expect(findings).toMatchObject([
      {
        kind: 'PAYMENT_CHARGEBACK',
        subject: { type: 'PAYMENT', id: 1 },
        orderId: order.orderId,
      },
    ])
  })
})

describe('the payment status of an order answer', () => {
  test('the detail read refreshes a running payment and repairs a missed webhook', async () => {
    const { module, order, report, app, calls } = await placed()
    await module.orders.startPayment(order)
    const headers = { Cookie: await guestCookie('guest-a') }

    const history = await app.request('/api/orders', { headers })
    expect(((await jsonOf(history)) as { paymentStatus: string }[])[0]?.paymentStatus).toBe('OPEN')

    report('tr_1_1', { status: 'PAID' })
    expect(calls.find).toBe(0)
    const listed = await app.request('/api/orders', { headers })
    expect(((await jsonOf(listed)) as { paymentStatus: string }[])[0]?.paymentStatus).toBe('OPEN')
    expect(calls.find).toBe(0)

    const detail = (await jsonOf(await app.request('/api/orders/1', { headers }))) as {
      status: string
      paymentStatus: string
    }
    expect(detail).toMatchObject({ status: 'PAID', paymentStatus: 'PAID' })
    expect(calls.find).toBe(1)
    expect(await count(database.db, 'production_requests')).toBe(1)

    await app.request('/api/orders/1', { headers })
    expect(calls.find).toBe(1)
  })

  test('a provider that cannot answer leaves the stored status', async () => {
    const { module, order, app, calls } = await placed()
    await module.orders.startPayment(order)
    await database.db.updateTable('payments').set({ mollie_payment_id: 'tr_gone' }).execute()
    const detail = (await jsonOf(
      await app.request('/api/orders/1', { headers: { Cookie: await guestCookie('guest-a') } }),
    )) as { status: string; paymentStatus: string }
    expect(detail).toMatchObject({ status: 'PENDING', paymentStatus: 'OPEN' })
    expect(calls.find).toBe(1)
  })
})

describe('orders.reconcilePayments', () => {
  const NOW = new Date('2026-10-16T12:00:00.000Z')
  const minutesAgo = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000)

  /**
   * `ages.length` orders with one started payment each (`tr_1_1`, `tr_2_2`, ...), the first with
   * the reserved coupon of `placed`, payment `n` created `ages[n - 1]` minutes before `NOW`.
   * `asked` lists the Mollie ids in the order the stub was asked about them.
   */
  async function started(ages: number[]) {
    const first = await placed()
    const orders = [first.order]
    while (orders.length < ages.length) {
      const cartId = await seedCart(database.db)
      orders.push(
        placedOrder(
          await write(database.db, (trx) => first.module.orders.place(trx, placeInput(cartId))),
        ),
      )
    }
    for (const [index, order] of orders.entries()) {
      await first.module.orders.startPayment(order)
      await database.db
        .updateTable('payments')
        .set({ created_at: minutesAgo(ages[index] ?? 0) })
        .where('order_id', '=', order.orderId)
        .execute()
    }
    const asked: string[] = []
    const find = first.mollie.find.bind(first.mollie)
    first.mollie.find = (id) => {
      asked.push(id)
      return find(id)
    }
    return { ...first, asked }
  }

  const statuses = async () =>
    database.db
      .selectFrom('orders')
      .innerJoin('payments', 'payments.order_id', 'orders.id')
      .select(['orders.status as order', 'payments.status as payment'])
      .orderBy('orders.id')
      .execute()

  test('asks Mollie once about every payment under way for over 15 minutes, in id order', async () => {
    const { module, asked } = await started([16, 15, 600, 120, 14])
    // Payment 3 is authorized and older than payment 1; payment 4 has ended.
    await database.db
      .updateTable('payments')
      .set({ status: 'AUTHORIZED' })
      .where('id', '=', 3)
      .execute()
    await database.db
      .updateTable('payments')
      .set({ status: 'EXPIRED' })
      .where('id', '=', 4)
      .execute()

    await module.orders.reconcilePayments(NOW)
    expect(asked).toEqual(['tr_1_1', 'tr_3_3'])

    await module.orders.reconcilePayments(NOW)
    expect(asked).toEqual(['tr_1_1', 'tr_3_3', 'tr_1_1', 'tr_3_3'])
  })

  test('a paid answer pays the order the way the webhook does', async () => {
    const { module, report } = await started([30])
    report('tr_1_1', { status: 'PAID' })

    await module.orders.reconcilePayments(NOW)

    expect(await statuses()).toEqual([{ order: 'PAID', payment: 'PAID' }])
    expect(await count(database.db, 'production_requests')).toBe(1)
    expect(await count(database.db, 'promotion_redemptions')).toBe(1)
    expect(await count(database.db, 'promotion_reservations')).toBe(0)
  })

  test.each(['EXPIRED', 'FAILED', 'CANCELED'] as const)(
    '%s ends the payment, releases the reservation, and leaves the order pending',
    async (status) => {
      const { module, report } = await started([30])
      report('tr_1_1', { status })

      await module.orders.reconcilePayments(NOW)

      expect(await statuses()).toEqual([{ order: 'PENDING', payment: status }])
      expect(await count(database.db, 'promotion_reservations')).toBe(0)
      expect(await count(database.db, 'production_requests')).toBe(0)
    },
  )

  test('a payment Mollie cannot answer about does not stop the others', async () => {
    const { module, report, asked } = await started([30, 30, 30])
    report('tr_1_1', { status: 'PAID' })
    report('tr_3_3', { status: 'EXPIRED' })
    await database.db
      .updateTable('payments')
      .set({ mollie_payment_id: 'tr_gone' })
      .where('id', '=', 2)
      .execute()

    await module.orders.reconcilePayments(NOW)

    expect(asked).toEqual(['tr_1_1', 'tr_gone', 'tr_3_3'])
    expect(await statuses()).toEqual([
      { order: 'PAID', payment: 'PAID' },
      { order: 'PENDING', payment: 'OPEN' },
      { order: 'PENDING', payment: 'EXPIRED' },
    ])
  })

  test('a paid transition that fails does not stop the others', async () => {
    const { module, report } = await started([30, 30])
    report('tr_1_1', { status: 'PAID' })
    report('tr_2_2', { status: 'EXPIRED' })
    await sql`CREATE FUNCTION refuse_request() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN RAISE EXCEPTION 'production refused'; END $$`.execute(database.db)
    await sql`CREATE TRIGGER refuse_request BEFORE INSERT ON production_requests
      FOR EACH ROW EXECUTE FUNCTION refuse_request()`.execute(database.db)
    try {
      await module.orders.reconcilePayments(NOW)
    } finally {
      await sql`DROP TRIGGER refuse_request ON production_requests`.execute(database.db)
      await sql`DROP FUNCTION refuse_request()`.execute(database.db)
    }

    expect(await statuses()).toEqual([
      { order: 'PENDING', payment: 'OPEN' },
      { order: 'PENDING', payment: 'EXPIRED' },
    ])
    // The events live in the transition's transaction: the rolled-back order recorded none.
    expect(
      (await orderEvents(database.db))
        .filter((event) => event.orderId === 1)
        .map((event) => event.kind),
    ).toEqual(['ORDER_PLACED', 'PAYMENT_STARTED'])
  })

  test('a release that fails leaves the payment under way, and the next scan ends it', async () => {
    const { module, report } = await started([30])
    report('tr_1_1', { status: 'EXPIRED' })
    await sql`CREATE FUNCTION refuse_release() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN RAISE EXCEPTION 'release refused'; END $$`.execute(database.db)
    await sql`CREATE TRIGGER refuse_release BEFORE DELETE ON promotion_reservations
      FOR EACH ROW EXECUTE FUNCTION refuse_release()`.execute(database.db)
    try {
      await module.orders.reconcilePayments(NOW)
    } finally {
      await sql`DROP TRIGGER refuse_release ON promotion_reservations`.execute(database.db)
      await sql`DROP FUNCTION refuse_release()`.execute(database.db)
    }
    expect(await statuses()).toEqual([{ order: 'PENDING', payment: 'OPEN' }])
    expect(await count(database.db, 'promotion_reservations')).toBe(1)

    await module.orders.reconcilePayments(NOW)

    expect(await statuses()).toEqual([{ order: 'PENDING', payment: 'EXPIRED' }])
    expect(await count(database.db, 'promotion_reservations')).toBe(0)
  })

  test('an aborted signal stops between payments', async () => {
    const { module, mollie, asked } = await started([30, 30, 30])
    const controller = new AbortController()
    const find = mollie.find.bind(mollie)
    mollie.find = (id) => {
      controller.abort()
      return find(id)
    }

    await module.orders.reconcilePayments(NOW, controller.signal)

    expect(asked).toEqual(['tr_1_1'])
  })
})

describe('the order history of a payment', () => {
  /** The events of order 1 after its placement, as `[kind, actorType, cause, details]`. */
  const history = async () =>
    (await orderEvents(database.db))
      .filter((event) => event.kind !== 'ORDER_PLACED')
      .map(({ kind, actorType, cause, details }) => [kind, actorType, cause, details])

  test('a start and a webhook record each change once, however often they repeat', async () => {
    const { module, order, report, app } = await placed()
    await module.orders.startPayment(order)
    await module.orders.startPayment(order)
    report('tr_1_1', { status: 'PAID' })
    await Promise.all([webhook(app, 'tr_1_1'), webhook(app, 'tr_1_1')])
    await webhook(app, 'tr_1_1')

    expect(await history()).toEqual([
      ['PAYMENT_STARTED', 'CUSTOMER', null, { paymentId: 1 }],
      ['ORDER_PAID', 'SYSTEM', 'WEBHOOK', null],
      ['PAYMENT_STATUS_CHANGED', 'SYSTEM', 'WEBHOOK', { paymentId: 1, from: 'OPEN', to: 'PAID' }],
    ])
  })

  test('a refused start records the cancellation and no payment', async () => {
    const { module, order, state } = await placed()
    state.refuse = true
    await module.orders.startPayment(order)
    expect(await history()).toEqual([['ORDER_CANCELLED', 'SYSTEM', 'PAYMENT_START_REFUSED', null]])
  })

  test('a paid amount other than the one asked for records the payment, not the order', async () => {
    const { module, order, report, app } = await placed()
    await module.orders.startPayment(order)
    report('tr_1_1', { status: 'PAID', amountCents: 100 })
    await webhook(app, 'tr_1_1')
    await webhook(app, 'tr_1_1')
    expect(await history()).toEqual([
      ['PAYMENT_STARTED', 'CUSTOMER', null, { paymentId: 1 }],
      ['PAYMENT_STATUS_CHANGED', 'SYSTEM', 'WEBHOOK', { paymentId: 1, from: 'OPEN', to: 'PAID' }],
    ])
  })

  test('the detail refresh records its changes as REFRESH, an unchanged status as nothing', async () => {
    const { module, order, report, app } = await placed()
    await module.orders.startPayment(order)
    const headers = { Cookie: await guestCookie('guest-a') }
    await app.request('/api/orders/1', { headers })
    report('tr_1_1', { status: 'PAID' })
    await app.request('/api/orders/1', { headers })

    expect(await history()).toEqual([
      ['PAYMENT_STARTED', 'CUSTOMER', null, { paymentId: 1 }],
      ['ORDER_PAID', 'SYSTEM', 'REFRESH', null],
      ['PAYMENT_STATUS_CHANGED', 'SYSTEM', 'REFRESH', { paymentId: 1, from: 'OPEN', to: 'PAID' }],
    ])
  })

  test('the reconciliation records its changes as RECONCILIATION', async () => {
    const { module, order, report } = await placed()
    await module.orders.startPayment(order)
    report('tr_1_1', { status: 'EXPIRED' })
    const later = new Date(Date.now() + 60 * 60_000)
    await module.orders.reconcilePayments(later)
    await module.orders.reconcilePayments(later)

    expect(await history()).toEqual([
      ['PAYMENT_STARTED', 'CUSTOMER', null, { paymentId: 1 }],
      [
        'PAYMENT_STATUS_CHANGED',
        'SYSTEM',
        'RECONCILIATION',
        { paymentId: 1, from: 'OPEN', to: 'EXPIRED' },
      ],
    ])
  })
})

describe('orders.recheckPayment', () => {
  const ADMIN = 9

  test('pays the order the way the webhook does and records the change once, with the admin', async () => {
    const { module, order, report, calls } = await placed()
    await module.orders.startPayment(order)
    report('tr_1_1', { status: 'PAID' })

    const first = await module.orders.recheckPayment(order.orderId, ADMIN)
    const second = await module.orders.recheckPayment(order.orderId, ADMIN)

    expect(first).toEqual({ kind: 'ok', value: { status: 'PAID', paymentStatus: 'PAID' } })
    expect(second).toEqual(first)
    expect(calls.find).toBe(1)
    expect(await count(database.db, 'production_requests')).toBe(1)
    expect(await count(database.db, 'promotion_redemptions')).toBe(1)
    expect(
      (await orderEvents(database.db))
        .filter((event) => event.kind !== 'ORDER_PLACED' && event.kind !== 'PAYMENT_STARTED')
        .map(({ kind, actorType, actorId, cause, details }) => [
          kind,
          actorType,
          actorId,
          cause,
          details,
        ]),
    ).toEqual([
      ['ORDER_PAID', 'SYSTEM', null, 'ADMIN_RECHECK', null],
      [
        'PAYMENT_STATUS_CHANGED',
        'SYSTEM',
        ADMIN,
        'ADMIN_RECHECK',
        { paymentId: 1, from: 'OPEN', to: 'PAID' },
      ],
    ])
  })

  test('an unchanged status answers the pair and records nothing', async () => {
    const { module, order } = await placed()
    await module.orders.startPayment(order)
    expect(await module.orders.recheckPayment(order.orderId, ADMIN)).toEqual({
      kind: 'ok',
      value: { status: 'PENDING', paymentStatus: 'OPEN' },
    })
    expect((await orderEvents(database.db)).map((event) => event.kind)).toEqual([
      'ORDER_PLACED',
      'PAYMENT_STARTED',
    ])
  })

  test('two concurrent rechecks of one change record it once', async () => {
    const { module, order, report } = await placed()
    await module.orders.startPayment(order)
    report('tr_1_1', { status: 'PENDING' })

    const answers = await Promise.all([
      module.orders.recheckPayment(order.orderId, ADMIN),
      module.orders.recheckPayment(order.orderId, ADMIN),
    ])

    expect(answers).toEqual([
      { kind: 'ok', value: { status: 'PENDING', paymentStatus: 'PENDING' } },
      { kind: 'ok', value: { status: 'PENDING', paymentStatus: 'PENDING' } },
    ])
    expect(
      (await orderEvents(database.db))
        .filter((event) => event.kind === 'PAYMENT_STATUS_CHANGED')
        .map((event) => event.details),
    ).toEqual([{ paymentId: 1, from: 'OPEN', to: 'PENDING' }])
  })

  test('answers the stored pair when a webhook paid the order while Mollie was asked', async () => {
    const { module, order, report, app, mollie } = await placed()
    await module.orders.startPayment(order)
    report('tr_1_1', { status: 'PENDING' })
    // The recheck's Mollie answer (PENDING) is read at once and held back until the webhook paid.
    const find = mollie.find.bind(mollie)
    const asked = Promise.withResolvers<undefined>()
    const answer = Promise.withResolvers<undefined>()
    let calls = 0
    mollie.find = async (id) => {
      calls += 1
      if (calls > 1) return find(id)
      const pending = find(id)
      asked.resolve(undefined)
      await answer.promise
      return pending
    }

    const recheck = module.orders.recheckPayment(order.orderId, ADMIN)
    await asked.promise
    report('tr_1_1', { status: 'PAID' })
    expect((await webhook(app, 'tr_1_1')).status).toBe(200)
    answer.resolve(undefined)

    expect(await recheck).toEqual({ kind: 'ok', value: { status: 'PAID', paymentStatus: 'PAID' } })
    expect(
      (await orderEvents(database.db)).filter((event) => event.cause === 'ADMIN_RECHECK'),
    ).toEqual([])
  })

  test('an order without a payment is a conflict, an unknown order not found', async () => {
    const { module, order } = await placed()
    expect(await module.orders.recheckPayment(order.orderId, ADMIN)).toEqual({ kind: 'conflict' })
    expect(await module.orders.recheckPayment(order.orderId + 100, ADMIN)).toEqual({
      kind: 'notFound',
    })
  })
})

describe('orders.changeStatus', () => {
  const ADMIN = { actorId: 9, note: 'Per Überweisung bezahlt' }

  const manualEvents = async () =>
    (
      await database.db
        .selectFrom('order_events')
        .select(['kind', 'actor_id', 'cause', 'note'])
        .where('actor_type', '=', 'ADMIN')
        .orderBy('id')
        .execute()
    ).map(({ kind, actor_id, cause, note }) => [kind, actor_id, cause, note])

  test('PAID runs the paid transition with the reason and cancels the open Mollie payment', async () => {
    const { module, order, calls } = await placed()
    await module.orders.startPayment(order)

    expect(await module.orders.changeStatus(order.orderId, 'PAID', ADMIN)).toEqual({
      kind: 'ok',
      value: { status: 'PAID', paymentCancelled: true },
    })

    expect(await orderStatus()).toBe('PAID')
    expect(await count(database.db, 'production_requests')).toBe(1)
    expect(await count(database.db, 'promotion_redemptions')).toBe(1)
    expect(await count(database.db, 'email_jobs')).toBe(1)
    expect(calls.cancel).toEqual(['tr_1_1'])
    expect(await manualEvents()).toEqual([['ORDER_PAID', 9, 'MANUAL', ADMIN.note]])
    expect(await module.orders.changeStatus(order.orderId, 'PAID', ADMIN)).toEqual({
      kind: 'conflict',
    })
  })

  test('CANCELLED of a pending order releases the reservation and cancels the open payment', async () => {
    const { module, order, calls } = await placed()
    await module.orders.startPayment(order)

    expect(await module.orders.changeStatus(order.orderId, 'CANCELLED', ADMIN)).toEqual({
      kind: 'ok',
      value: { status: 'CANCELLED', paymentCancelled: true },
    })

    expect(await orderStatus()).toBe('CANCELLED')
    expect(await count(database.db, 'promotion_reservations')).toBe(0)
    expect(calls.cancel).toEqual(['tr_1_1'])
    expect(await manualEvents()).toEqual([['ORDER_CANCELLED', 9, 'MANUAL', ADMIN.note]])
    expect(await module.orders.changeStatus(order.orderId, 'PAID', ADMIN)).toEqual({
      kind: 'conflict',
    })
    expect(await module.orders.changeStatus(order.orderId, 'CANCELLED', ADMIN)).toEqual({
      kind: 'conflict',
    })
  })

  test('CANCELLED of a paid order stops its production and leaves the paid payment alone', async () => {
    const { module, order, report, calls } = await placed()
    await module.orders.startPayment(order)
    report('tr_1_1', { status: 'PAID' })
    await module.orders.recheckPayment(order.orderId, ADMIN.actorId)

    expect(await module.orders.changeStatus(order.orderId, 'CANCELLED', ADMIN)).toEqual({
      kind: 'ok',
      value: { status: 'CANCELLED', paymentCancelled: null },
    })

    expect(await orderStatus()).toBe('CANCELLED')
    const request = await database.db
      .selectFrom('production_requests')
      .select('cancelled_at')
      .executeTakeFirstOrThrow()
    expect(request.cancelled_at).not.toBeNull()
    expect(calls.cancel).toEqual([])
  })

  test('reports paymentCancelled: false when Mollie refuses to cancel an open payment', async () => {
    const { module, order, mollie } = await placed()
    await module.orders.startPayment(order)
    mollie.cancel = () => Promise.resolve(false)

    expect(await module.orders.changeStatus(order.orderId, 'PAID', ADMIN)).toEqual({
      kind: 'ok',
      value: { status: 'PAID', paymentCancelled: false },
    })
    expect(await orderStatus()).toBe('PAID')
  })

  test('an unknown order is notFound', async () => {
    const { module } = await placed()
    expect(await module.orders.changeStatus(99, 'CANCELLED', ADMIN)).toEqual({ kind: 'notFound' })
  })
})
