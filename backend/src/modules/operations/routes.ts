import { zValidator } from '@hono/zod-validator'
import { Hono, type Context } from 'hono'
import { createMiddleware } from 'hono/factory'
import { z } from 'zod'
import { requireAdmin, requireAdminOrToken } from '@/platform/auth/auth'
import { apiError, jsonBody, respondResult, validationFailed } from '@/platform/http/respond'
import type { FindingRepository } from './repository'
import type { OperationsService } from './service'

const ORDER_NOT_FOUND = 'Order not found'
const JOB_NOT_FOUND = 'Production job not found'

/** A findings or order answer names orders and their state; no cache may keep it. */
const noStore = createMiddleware(async (c, next) => {
  c.header('Cache-Control', 'no-store')
  await next()
})

const id = z
  .string()
  .regex(/^\d{1,15}$/)
  .transform(Number)

/**
 * The numeric path parameter `name`. An id that is not a number never named a row, so it answers
 * the same `404` with `notFoundMessage` an unknown one does, as the order and fulfillment routes do.
 */
const idParam = <Name extends string>(name: Name, notFoundMessage: string) =>
  zValidator('param', z.object({ [name]: id } as Record<Name, typeof id>), (result, c) =>
    result.success ? undefined : c.json(apiError(notFoundMessage), 404),
  )

const orderIdParam = idParam('orderId', ORDER_NOT_FOUND)

/**
 * The release of a quarantined SPOD job: the decision the admin took in the partner's backoffice,
 * the partner's order id for `CREATED`, and the job's reference typed by hand (compared by the
 * production module, which knows the job's order).
 */
const releaseInput = z.discriminatedUnion('decision', [
  z.strictObject({ decision: z.literal('NOT_CREATED'), confirmation: z.string() }),
  z.strictObject({
    decision: z.literal('CREATED'),
    externalReference: z
      .string()
      .min(1, 'ExternalReference must not be empty')
      .max(128, 'ExternalReference must be at most 128 characters')
      .refine(
        (reference) => !/\p{Cc}/u.test(reference),
        'ExternalReference must not contain control characters',
      ),
    confirmation: z.string(),
  }),
])

/**
 * A manual status change: the target status and the reason, which is mandatory, because the
 * change overrides what the payment and the shop decided.
 */
const statusChangeInput = z.strictObject({
  status: z.enum(['PAID', 'CANCELLED']),
  note: z
    .string()
    .trim()
    .min(1, 'Note must not be empty')
    .max(1000, 'Note must be at most 1000 characters'),
})

/** The admin who triggered an action; `requireAdmin` guarantees one. */
function adminUserId(c: Context): number {
  const userId = c.var.principal?.userId
  if (userId === undefined) throw new Error('An admin action has no user id to record')
  return userId
}

/** The e-mail filter of the order list; an empty value is no filter. */
const orderListQuery = z.object({
  email: z
    .string()
    .trim()
    .optional()
    .transform((email) => (email === undefined || email === '' ? null : email)),
})

/**
 * The admin operations routes: the findings list (the open findings, or with `?resolved=true` the
 * ones resolved within the last seven days, which carry `resolvedAt` as well; any other value of
 * `resolved` is the open list), the order list with its e-mail filter, one order's timeline, and
 * the three admin actions (the payment recheck, the manual status change, and the SPOD job release), plus the time of the last
 * scan (`lastScanAt`, `null` before the first one) and the admin menu's badge counts. The order routes share
 * `/api/admin/orders` with the order module's production PDF routes, the release shares
 * `/api/admin/production/jobs` with production's job routes. `requireAdmin` checks the CSRF pair
 * of every `POST`.
 */
export function operationsRoutes(findings: FindingRepository, service: OperationsService): Hono {
  const admin = new Hono()
  admin.use(requireAdminOrToken, noStore)
  admin.get('/findings', async (c) => {
    const resolved = c.req.query('resolved') === 'true'
    const rows = await findings.list(resolved)
    return c.json(
      rows.map((row) => ({
        kind: row.kind,
        subject: { type: row.subject_type, id: row.subject_id },
        orderId: row.order_id,
        since: row.since,
        attemptCount: row.attempt_count,
        lastErrorCode: row.last_error_code,
        firstSeenAt: row.first_seen_at,
        alertedAt: row.alerted_at,
        ...(resolved ? { resolvedAt: row.resolved_at } : {}),
      })),
    )
  })

  admin.get('/menu-counts', async (c) => c.json(await service.menuCounts()))

  admin.get('/last-scan', async (c) => c.json({ lastScanAt: await findings.lastScanAt() }))

  const orders = new Hono()
  orders.use(requireAdmin, noStore)
  orders.get(
    '/',
    zValidator('query', orderListQuery, (result, c) =>
      result.success ? undefined : c.json(validationFailed(result.error), 400),
    ),
    async (c) => c.json(await service.orders(c.req.valid('query').email)),
  )
  orders.get('/:orderId/timeline', orderIdParam, async (c) =>
    respondResult(c, await service.timeline(c.req.valid('param').orderId), {
      notFound: ORDER_NOT_FOUND,
      conflict: null,
    }),
  )
  orders.post('/:orderId/payment/recheck', orderIdParam, async (c) =>
    respondResult(c, await service.recheckPayment(c.req.valid('param').orderId, adminUserId(c)), {
      notFound: ORDER_NOT_FOUND,
      conflict: 'The order has no payment',
    }),
  )

  orders.post('/:orderId/status', orderIdParam, jsonBody(statusChangeInput), async (c) => {
    const { status, note } = c.req.valid('json')
    return respondResult(
      c,
      await service.changeStatus(c.req.valid('param').orderId, status, {
        actorId: adminUserId(c),
        note,
      }),
      {
        notFound: ORDER_NOT_FOUND,
        conflict: 'The order cannot move to this status',
      },
    )
  })

  const jobs = new Hono()
  jobs.use(requireAdmin, noStore)
  jobs.post(
    '/:jobId/spod/release',
    idParam('jobId', JOB_NOT_FOUND),
    jsonBody(releaseInput),
    async (c) =>
      respondResult(
        c,
        await service.releaseSpodJob(
          c.req.valid('param').jobId,
          c.req.valid('json'),
          adminUserId(c),
        ),
        {
          notFound: JOB_NOT_FOUND,
          conflict: 'The job is not quarantined or the external reference belongs to another job',
        },
      ),
  )

  const routes = new Hono()
  routes.route('/api/admin/operations', admin)
  routes.route('/api/admin/orders', orders)
  routes.route('/api/admin/production/jobs', jobs)
  return routes
}
