import { beforeEach, describe, expect, test } from 'bun:test'
import { sql } from 'kysely'
import { write } from '@/platform/db/database'
import { count, testDatabase } from '@test-support/database'
import { rejectionOf } from '@test-support/values'
import {
  FRONTEND_BASE_URL,
  orderEvents,
  orderModuleFor,
  placeInput,
  reserve,
  resetOrders,
  seedCart,
  seedPromotion,
} from './test-fixtures'

const database = testDatabase()

/** A placed order with a reserved coupon, as checkout TX1 leaves it. */
async function placedWithCoupon(usageLimitTotal: number | null = null) {
  const module = await orderModuleFor(database.db)
  const cartId = await seedCart(database.db)
  const promotionId = await seedPromotion(database.db, usageLimitTotal)
  await reserve(database.db, promotionId, cartId)
  await write(database.db, (trx) =>
    module.orders.place(trx, placeInput(cartId, { promotionId, discountCents: 398 })),
  )
  return module.orders
}

/** The cancellation in a transaction of its own, as the tests here need it. */
const cancel = (orders: Awaited<ReturnType<typeof placedWithCoupon>>, orderId: number) =>
  write(database.db, (trx) => orders.cancel(trx, orderId))

const statusOf = async (orderId: number) =>
  (
    await database.db
      .selectFrom('orders')
      .select('status')
      .where('id', '=', orderId)
      .executeTakeFirstOrThrow()
  ).status

beforeEach(() => resetOrders(database.db))

describe('the paid transition (orders.confirmFree, the webhook)', () => {
  test('pays, redeems the coupon, requests production, and enqueues the mail in one commit, exactly once', async () => {
    const orders = await placedWithCoupon()

    expect(await write(database.db, (trx) => orders.confirmFree(trx, 1))).toBe('paid')
    expect(await write(database.db, (trx) => orders.confirmFree(trx, 1))).toBe('alreadyPaid')

    expect(await statusOf(1)).toBe('PAID')
    expect(await count(database.db, 'promotion_redemptions')).toBe(1)
    expect(await count(database.db, 'promotion_reservations')).toBe(0)
    expect(await count(database.db, 'production_requests')).toBe(1)
    const mails = await database.db
      .selectFrom('email_jobs')
      .select(['payload', 'order_id'])
      .execute()
    expect(mails).toHaveLength(1)
    expect(mails[0]?.order_id).toBe(1)
    const mail = mails[0]?.payload as {
      kind: string
      recipient: string
      subject: string
      text: string
    }
    expect(mail.kind).toBe('ORDER_CONFIRMATION')
    expect(mail.recipient).toBe('kunde@example.com')
    expect(mail.subject).toBe('Bestellbestätigung #1')
    const { access_token: token } = await database.db
      .selectFrom('orders')
      .select('access_token')
      .executeTakeFirstOrThrow()
    expect(mail.text).toContain(`${FRONTEND_BASE_URL}/order/${token}`)
    expect(mail.text).toContain('Tasse Klassik')
    expect(
      (await orderEvents(database.db)).map(({ kind, actorType, cause }) => [
        kind,
        actorType,
        cause,
      ]),
    ).toEqual([
      ['ORDER_PLACED', 'CUSTOMER', null],
      ['ORDER_PAID', 'CUSTOMER', 'FREE_ORDER'],
    ])
  })

  test('two concurrent confirmations queue on the order lock and pay once', async () => {
    const orders = await placedWithCoupon()
    const results = await Promise.all([
      write(database.db, (trx) => orders.confirmFree(trx, 1)),
      write(database.db, (trx) => orders.confirmFree(trx, 1)),
    ])
    expect(results.sort()).toEqual(['alreadyPaid', 'paid'])
    expect(await count(database.db, 'promotion_redemptions')).toBe(1)
    expect(await count(database.db, 'production_requests')).toBe(1)
  })

  test.each(['production_requests', 'email_jobs'] as const)(
    'a refused insert into %s rolls the payment and the redemption back',
    async (table) => {
      const orders = await placedWithCoupon()
      await sql`CREATE FUNCTION refuse_insert() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN RAISE EXCEPTION 'insert refused'; END $$`.execute(database.db)
      await sql`CREATE TRIGGER refuse_insert BEFORE INSERT ON ${sql.table(table)}
        FOR EACH ROW EXECUTE FUNCTION refuse_insert()`.execute(database.db)
      try {
        expect(await rejectionOf(write(database.db, (trx) => orders.confirmFree(trx, 1)))).toBe(
          'insert refused',
        )
      } finally {
        await sql`DROP TRIGGER refuse_insert ON ${sql.table(table)}`.execute(database.db)
        await sql`DROP FUNCTION refuse_insert()`.execute(database.db)
      }
      expect(await statusOf(1)).toBe('PENDING')
      expect(await count(database.db, 'promotion_redemptions')).toBe(0)
      expect(await count(database.db, 'promotion_reservations')).toBe(1)
      expect(await count(database.db, 'email_jobs')).toBe(0)
    },
  )

  test('an exhausted coupon still pays the order, without a redemption', async () => {
    const { orders } = await orderModuleFor(database.db)
    const promotionId = await seedPromotion(database.db, 1)
    for (const guestToken of ['guest-a', 'guest-b']) {
      const cartId = await seedCart(database.db, { guestToken })
      await write(database.db, (trx) =>
        orders.place(trx, placeInput(cartId, { guestToken, promotionId, discountCents: 398 })),
      )
    }

    expect(await write(database.db, (trx) => orders.confirmFree(trx, 2))).toBe('paid')
    expect(await write(database.db, (trx) => orders.confirmFree(trx, 1))).toBe('paid')

    expect(await statusOf(1)).toBe('PAID')
    const redemptions = await database.db
      .selectFrom('promotion_redemptions')
      .select('order_id')
      .execute()
    expect(redemptions).toEqual([{ order_id: 2 }])
    expect(await count(database.db, 'production_requests')).toBe(2)
  })

  test('a cancelled order is never paid, and an unknown one is reported', async () => {
    const orders = await placedWithCoupon()
    await cancel(orders, 1)
    expect(await write(database.db, (trx) => orders.confirmFree(trx, 1))).toBe('cancelled')
    expect(await write(database.db, (trx) => orders.confirmFree(trx, 99))).toBe('notFound')
    expect(await statusOf(1)).toBe('CANCELLED')
    expect(await count(database.db, 'production_requests')).toBe(0)
  })
})

describe('orders.cancel', () => {
  test('cancels a pending order and releases its reservation in the same commit', async () => {
    const orders = await placedWithCoupon()
    expect(await cancel(orders, 1)).toBe('cancelled')
    expect(await cancel(orders, 1)).toBe('alreadyCancelled')
    expect(await cancel(orders, 99)).toBe('notFound')
    expect(await statusOf(1)).toBe('CANCELLED')
    expect(await count(database.db, 'promotion_reservations')).toBe(0)
    expect(
      (await orderEvents(database.db)).map(({ kind, actorType, cause }) => [
        kind,
        actorType,
        cause,
      ]),
    ).toEqual([
      ['ORDER_PLACED', 'CUSTOMER', null],
      ['ORDER_CANCELLED', 'SYSTEM', 'PAYMENT_START_REFUSED'],
    ])
  })

  test('refuses a paid order', async () => {
    const orders = await placedWithCoupon()
    await write(database.db, (trx) => orders.confirmFree(trx, 1))
    expect(await cancel(orders, 1)).toBe('paid')
    expect(await statusOf(1)).toBe('PAID')
    expect((await orderEvents(database.db)).map(({ kind }) => kind)).toEqual([
      'ORDER_PLACED',
      'ORDER_PAID',
    ])
  })
})
