import { beforeEach, describe, expect, test } from 'bun:test'
import { write } from '@/platform/db/database'
import { testDatabase } from '@test-support/database'
import type { PaymentStatus } from './payment/mollie'
import type { OrderStatus } from './schema'
import { orderModuleFor, placeInput, resetOrders, seedCart } from './test-fixtures'

const database = testDatabase()

const NOW = new Date('2026-10-16T12:00:00.000Z')
const minutesAgo = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000)

/** A placed order moved to `status`; every order gets a cart of its own. */
async function seedOrder(status: OrderStatus): Promise<number> {
  const module = await orderModuleFor(database.db)
  const cartId = await seedCart(database.db)
  const result = await write(database.db, (trx) => module.orders.place(trx, placeInput(cartId)))
  if (result.kind !== 'placed') throw new Error('The test order was not placed')
  const { orderId } = result.order
  await database.db.updateTable('orders').set({ status }).where('id', '=', orderId).execute()
  return orderId
}

let molliePaymentIds = 0

async function seedPayment(
  orderId: number,
  status: PaymentStatus,
  createdAt: Date,
  updatedAt: Date = createdAt,
): Promise<number> {
  const { id } = await database.db
    .insertInto('payments')
    .values({
      order_id: orderId,
      mollie_payment_id: `tr_${String(++molliePaymentIds)}`,
      status,
      amount_cents: 4470,
      checkout_url: 'https://mollie.test/checkout',
      created_at: createdAt,
      updated_at: updatedAt,
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  return id
}

beforeEach(() => resetOrders(database.db))

describe('orders.findings', () => {
  test('reports a payment under way for more than an hour on a pending order, and nothing younger', async () => {
    const open = await seedOrder('PENDING')
    const openPayment = await seedPayment(open, 'OPEN', minutesAgo(61))
    const authorized = await seedOrder('PENDING')
    const authorizedPayment = await seedPayment(authorized, 'AUTHORIZED', minutesAgo(600))
    // Below and exactly at the threshold.
    await seedPayment(await seedOrder('PENDING'), 'PENDING', minutesAgo(59))
    await seedPayment(await seedOrder('PENDING'), 'OPEN', minutesAgo(60))
    // An old payment under way on a cancelled order is no finding of this kind.
    await seedPayment(await seedOrder('CANCELLED'), 'OPEN', minutesAgo(120))
    // An abandoned checkout: the only payment ended.
    await seedPayment(await seedOrder('PENDING'), 'EXPIRED', minutesAgo(120))
    // The current payment is the young live one, not the old ended one.
    const retried = await seedOrder('PENDING')
    await seedPayment(retried, 'CANCELED', minutesAgo(300))
    await seedPayment(retried, 'OPEN', minutesAgo(5))
    // A paid order with its paid payment.
    await seedPayment(await seedOrder('PAID'), 'PAID', minutesAgo(300))

    const { orders } = await orderModuleFor(database.db)
    expect(await orders.findings(NOW)).toEqual([
      {
        kind: 'PAYMENT_UNRESOLVED',
        subject: { type: 'PAYMENT', id: openPayment },
        orderId: open,
        since: minutesAgo(61),
        attemptCount: null,
        lastErrorCode: null,
      },
      {
        kind: 'PAYMENT_UNRESOLVED',
        subject: { type: 'PAYMENT', id: authorizedPayment },
        orderId: authorized,
        since: minutesAgo(600),
        attemptCount: null,
        lastErrorCode: null,
      },
    ])
  })

  test('reports a paid payment whose order is not paid, at once and since its last update', async () => {
    const pending = await seedOrder('PENDING')
    const mismatch = await seedPayment(pending, 'PAID', minutesAgo(10), minutesAgo(1))
    const cancelled = await seedOrder('CANCELLED')
    const onCancelled = await seedPayment(cancelled, 'PAID', minutesAgo(30), minutesAgo(20))
    await seedPayment(await seedOrder('PAID'), 'PAID', minutesAgo(30))

    const { orders } = await orderModuleFor(database.db)
    expect(await orders.findings(NOW)).toEqual([
      {
        kind: 'PAYMENT_PAID_ORDER_UNPAID',
        subject: { type: 'PAYMENT', id: mismatch },
        orderId: pending,
        since: minutesAgo(1),
        attemptCount: null,
        lastErrorCode: null,
      },
      {
        kind: 'PAYMENT_PAID_ORDER_UNPAID',
        subject: { type: 'PAYMENT', id: onCancelled },
        orderId: cancelled,
        since: minutesAgo(20),
        attemptCount: null,
        lastErrorCode: null,
      },
    ])
  })

  test('reports a paid payment on an admin-cancelled order until any refund is recorded, while non-manual mismatches require a full refund', async () => {
    const manualOrderId = await seedOrder('PAID')
    const manualPaymentId = await seedPayment(manualOrderId, 'PAID', minutesAgo(30), minutesAgo(10))
    const mismatchOrderId = await seedOrder('PENDING')
    const mismatchPaymentId = await seedPayment(
      mismatchOrderId,
      'PAID',
      minutesAgo(25),
      minutesAgo(5),
    )
    const { orders } = await orderModuleFor(database.db)

    expect(
      await orders.changeStatus(manualOrderId, 'CANCELLED', {
        actorId: 1,
        note: 'Customer withdrew',
      }),
    ).toEqual({ kind: 'ok', value: { status: 'CANCELLED', paymentCancelled: null } })

    expect(await orders.findings(NOW)).toEqual([
      {
        kind: 'PAYMENT_PAID_ORDER_UNPAID',
        subject: { type: 'PAYMENT', id: manualPaymentId },
        orderId: manualOrderId,
        since: minutesAgo(10),
        attemptCount: null,
        lastErrorCode: null,
      },
      {
        kind: 'PAYMENT_PAID_ORDER_UNPAID',
        subject: { type: 'PAYMENT', id: mismatchPaymentId },
        orderId: mismatchOrderId,
        since: minutesAgo(5),
        attemptCount: null,
        lastErrorCode: null,
      },
    ])

    // A partial refund closes the finding on a deliberate manual cancellation (work already handed
    // out or a fee may be retained), while an unintended mismatch stays open until refunded in full.
    await database.db
      .updateTable('payments')
      .set({ refunded_amount_cents: 2000 })
      .where('id', 'in', [manualPaymentId, mismatchPaymentId])
      .execute()
    expect(await orders.findings(NOW)).toEqual([
      {
        kind: 'PAYMENT_PAID_ORDER_UNPAID',
        subject: { type: 'PAYMENT', id: mismatchPaymentId },
        orderId: mismatchOrderId,
        since: minutesAgo(5),
        attemptCount: null,
        lastErrorCode: null,
      },
    ])

    // Once the mismatch is refunded in full, its finding closes too.
    await database.db
      .updateTable('payments')
      .set({ refunded_amount_cents: 4470 })
      .where('id', '=', mismatchPaymentId)
      .execute()
    expect(await orders.findings(NOW)).toEqual([])
  })

  test('reports a chargeback immediately as PAYMENT_CHARGEBACK, while refunds alone are not findings', async () => {
    const refundedOrder = await seedOrder('PAID')
    const refundedPayment = await seedPayment(refundedOrder, 'PAID', minutesAgo(30), minutesAgo(5))
    await database.db
      .updateTable('payments')
      .set({ refunded_amount_cents: 1000 })
      .where('id', '=', refundedPayment)
      .execute()

    const chargedBackOrder = await seedOrder('PAID')
    const chargedBackPayment = await seedPayment(
      chargedBackOrder,
      'PAID',
      minutesAgo(30),
      minutesAgo(2),
    )
    await database.db
      .updateTable('payments')
      .set({ charged_back_amount_cents: 4470 })
      .where('id', '=', chargedBackPayment)
      .execute()

    const { orders } = await orderModuleFor(database.db)
    expect(await orders.findings(NOW)).toEqual([
      {
        kind: 'PAYMENT_CHARGEBACK',
        subject: { type: 'PAYMENT', id: chargedBackPayment },
        orderId: chargedBackOrder,
        since: minutesAgo(2),
        attemptCount: null,
        lastErrorCode: null,
      },
    ])
  })
})
