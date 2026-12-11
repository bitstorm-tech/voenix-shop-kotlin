import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { reactive } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import type { OrderTimeline, ProductionPdfInfo } from '@/stores/admin/orders'
import OrderTimelineView from '../OrderTimelineView.vue'

const mocks = vi.hoisted(() => {
  class OrderNotFoundError extends Error {}
  return { OrderNotFoundError }
})

const ordersState = reactive({
  timeline: null as OrderTimeline | null,
  isTimelineLoading: false,
  timelineError: null as Error | null,
  fetchTimeline: vi.fn(),
  recheck: null as { status: string; paymentStatus: string } | null,
  isRechecking: false,
  recheckError: null as Error | null,
  recheckPayment: vi.fn(),
  statusChange: null as { status: string; paymentCancelled: boolean | null } | null,
  isChangingStatus: false,
  statusChangeError: null as Error | null,
  changeStatus: vi.fn(),
  documents: [] as ProductionPdfInfo[],
  loadedOrderId: null as number | null,
  isLoading: false,
  downloadingSupplierId: null as number | null,
  error: null as Error | null,
  fetchProductionPdfs: vi.fn(),
  downloadProductionPdf: vi.fn(),
})

const fulfillmentState = reactive({
  shippingJobId: null as number | null,
  ship: vi.fn(),
  releaseSpodJob: vi.fn(),
})

vi.mock('@/stores/admin/fulfillment', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/stores/admin/fulfillment')>()
  return {
    ...actual,
    useAdminFulfillmentStore: () => fulfillmentState,
  }
})

vi.mock('@/stores/admin/orders', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/stores/admin/orders')>()
  return {
    ...actual,
    useAdminOrdersStore: () => ordersState,
    OrderNotFoundError: mocks.OrderNotFoundError,
  }
})

const AT = '2026-10-16T09:00:00.000Z'
const address = {
  firstName: 'Erika',
  lastName: 'Muster',
  street: 'Weg',
  houseNumber: '5',
  postalCode: '20095',
  city: 'Hamburg',
  country: 'DE',
}

const timeline: OrderTimeline = {
  order: {
    orderId: 42,
    createdAt: AT,
    status: 'PAID',
    paymentStatus: 'PAID',
    subtotal: 3580,
    shippingCost: 490,
    discountAmount: 0,
    total: 4070,
    items: [
      {
        orderItemId: 1,
        articleId: 1,
        variantId: 1,
        articleType: 'MUG',
        articleName: 'Tasse',
        variantName: 'Weiß',
        quantity: 2,
        price: 1790,
        promptPrice: 0,
        imageId: null,
      },
    ],
    email: 'kunde@example.com',
    phone: '+49 30 1',
    shippingAddress: address,
    billingAddress: { ...address, city: 'Berlin' },
    cartId: 7,
    promotionId: null,
    updatedAt: AT,
  },
  payments: [
    {
      paymentId: 1,
      molliePaymentId: 'tr_abc',
      status: 'PAID',
      amount: 4070,
      createdAt: AT,
      updatedAt: AT,
    },
  ],
  production: {
    request: {
      id: 3,
      attemptCount: 1,
      lastErrorCode: null,
      createdAt: AT,
      processedAt: AT,
      cancelledAt: null,
    },
    jobs: [
      {
        jobId: 5,
        supplierId: 1,
        fulfillmentChannel: 'SFTP',
        generationAttemptCount: 1,
        lastGenerationErrorCode: null,
        generatedAt: AT,
        preparedAt: null,
        shippedAt: null,
        shippedByUserId: null,
        shippedByChannel: null,
        shippingCarrier: null,
        trackingNumber: null,
        deliveries: [
          {
            deliveryId: 8,
            destinationId: 2,
            attemptCount: 3,
            lastErrorCode: 'SFTP_CONNECT_FAILED',
            deliveredAt: null,
          },
        ],
        spod: null,
      },
      {
        jobId: 6,
        supplierId: 4,
        fulfillmentChannel: 'SPOD',
        generationAttemptCount: 0,
        lastGenerationErrorCode: null,
        generatedAt: null,
        preparedAt: null,
        shippedAt: null,
        shippedByUserId: null,
        shippedByChannel: null,
        shippingCarrier: null,
        trackingNumber: null,
        deliveries: [],
        spod: {
          externalReference: null,
          createState: 'OUTCOME_UNKNOWN',
          createAmbiguousCount: 2,
          attemptCount: 2,
          lastErrorCode: 'SPOD_TIMEOUT',
          confirmedAt: null,
          remoteState: null,
        },
      },
    ],
  },
  emails: [
    {
      emailJobId: 9,
      kind: 'ORDER_CONFIRMATION',
      recipient: 'kunde@example.com',
      attemptCount: 1,
      lastErrorCode: null,
      createdAt: AT,
      sentAt: AT,
    },
  ],
  events: [
    {
      id: 1,
      occurredAt: AT,
      kind: 'PAYMENT_STATUS_CHANGED',
      actorType: 'SYSTEM',
      actorId: null,
      cause: 'WEBHOOK',
      details: { paymentId: 1, from: 'OPEN', to: 'PAID' },
      note: null,
    },
    {
      id: 2,
      occurredAt: AT,
      kind: 'JOB_SHIPPED',
      actorType: 'SUPPLIER',
      actorId: 11,
      cause: null,
      details: { jobId: 5, carrier: null },
      note: null,
    },
  ],
  findings: [
    {
      kind: 'DELIVERY_STALLED',
      subject: { type: 'DELIVERY', id: 8 },
      since: AT,
      attemptCount: 3,
      lastErrorCode: 'SFTP_CONNECT_FAILED',
      firstSeenAt: AT,
      alertedAt: null,
    },
  ],
}

async function mountView() {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/admin/orders', name: 'admin-orders', component: { template: '<div />' } },
      { path: '/admin/orders/:orderId', name: 'admin-order', component: { template: '<div />' } },
    ],
  })
  await router.push('/admin/orders/42')
  await router.isReady()
  const wrapper = mount(OrderTimelineView, {
    props: { orderId: 42 },
    global: { plugins: [router] },
    attachTo: document.body,
  })
  await flushPromises()
  return wrapper
}

beforeEach(() => {
  document.body.innerHTML = ''
  ordersState.timeline = timeline
  ordersState.isTimelineLoading = false
  ordersState.timelineError = null
  ordersState.fetchTimeline.mockReset().mockResolvedValue(undefined)
  ordersState.recheck = { status: 'PENDING', paymentStatus: 'OPEN' }
  ordersState.recheckError = new Error('stale')
  ordersState.recheckPayment.mockReset().mockImplementation(async () => {
    ordersState.recheck = { status: 'PAID', paymentStatus: 'PAID' }
  })
  ordersState.statusChange = null
  ordersState.statusChangeError = null
  ordersState.changeStatus.mockReset().mockResolvedValue(true)
  ordersState.documents = [{ supplierId: 1, fileName: 'ORD-42.pdf' }]
  ordersState.loadedOrderId = 42
  ordersState.isLoading = false
  ordersState.error = null
  ordersState.fetchProductionPdfs.mockReset().mockResolvedValue([])
  fulfillmentState.shippingJobId = null
  fulfillmentState.ship.mockReset().mockResolvedValue({})
  fulfillmentState.releaseSpodJob.mockReset().mockResolvedValue({})
})

describe('OrderTimelineView', () => {
  it('loads the timeline and the production documents of its order', async () => {
    const wrapper = await mountView()

    expect(ordersState.fetchTimeline).toHaveBeenCalledWith(42)
    expect(ordersState.fetchProductionPdfs).toHaveBeenCalledWith(42)
    expect(wrapper.find('h1').text()).toBe('ORD-42')
  })

  it('renders every section of the timeline', async () => {
    const wrapper = await mountView()

    const order = wrapper.find('[data-testid="timeline-order"]').text()
    expect(order).toContain('kunde@example.com')
    expect(order).toContain('+49 30 1')
    expect(order).toContain('Weg 5')
    expect(order).toContain('20095 Berlin')
    expect(order).toContain('2× Tasse (Weiß)')
    expect(order).toContain('40,70')

    expect(wrapper.find('[data-testid="timeline-payment"]').text()).toContain('tr_abc')

    const jobs = wrapper.findAll('[data-testid="timeline-job"]')
    expect(jobs).toHaveLength(2)
    expect(wrapper.find('[data-testid="timeline-delivery"]').text()).toContain(
      'SFTP_CONNECT_FAILED',
    )
    expect(wrapper.find('[data-testid="timeline-spod"]').text()).toContain('OUTCOME_UNKNOWN')

    expect(wrapper.find('[data-testid="timeline-email"]').text()).toContain('ORDER_CONFIRMATION')

    const [paid, shipped] = wrapper.findAll('[data-testid="timeline-event"]')
    expect(paid?.text()).toContain('PAYMENT_STATUS_CHANGED')
    expect(paid?.text()).toContain('WEBHOOK')
    expect(paid?.text()).toContain('paymentId: 1, from: OPEN, to: PAID')
    expect(shipped?.text()).toContain('SUPPLIER #11')
    expect(shipped?.text()).toContain('carrier: —')

    const finding = wrapper.find('[data-testid="finding-row"]')
    expect(finding.text()).toContain('Document not delivered')

    expect(wrapper.text()).toContain('ORD-42-supplier-1.pdf')
  })

  it('tells an order without production, payments, mails, history, and findings apart', async () => {
    ordersState.timeline = {
      ...timeline,
      payments: [],
      production: { request: null, jobs: [] },
      emails: [],
      events: [],
      findings: [],
    }
    const wrapper = await mountView()

    expect(wrapper.text()).toContain('No payment was started.')
    expect(wrapper.text()).toContain('No production was requested')
    expect(wrapper.text()).toContain('No mail was queued for this order.')
    expect(wrapper.text()).toContain('No event was recorded for this order.')
    expect(wrapper.text()).toContain('Nothing about this order is stuck.')
  })

  it('reports an unknown order', async () => {
    ordersState.timeline = null
    ordersState.timelineError = new mocks.OrderNotFoundError('Order not found')
    const wrapper = await mountView()

    expect(wrapper.text()).toContain('No order exists for this ID.')
  })

  it('rechecks the payment and shows the answered statuses; an earlier answer is dropped', async () => {
    const wrapper = await mountView()
    expect(wrapper.find('[data-testid="recheck-result"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="recheck-error"]').exists()).toBe(false)

    await wrapper.find('[data-testid="recheck-payment"]').trigger('click')
    await flushPromises()

    expect(ordersState.recheckPayment).toHaveBeenCalledWith(42)
    expect(wrapper.find('[data-testid="recheck-result"]').text()).toBe(
      'Recheck answer: the order is PAID, the payment PAID.',
    )
  })

  it('opens the next order when the router reuses the view for another order id', async () => {
    const wrapper = await mountView()
    ordersState.recheck = { status: 'PAID', paymentStatus: 'PAID' }
    ordersState.statusChange = { status: 'PAID', paymentCancelled: false }

    await wrapper.find('[data-testid="cancel-order"]').trigger('click')
    await flushPromises()
    expect(document.querySelector('[data-testid="status-change-confirm"]')).not.toBeNull()

    await wrapper.setProps({ orderId: 43 })
    await flushPromises()

    expect(ordersState.fetchTimeline).toHaveBeenLastCalledWith(43)
    expect(ordersState.fetchProductionPdfs).toHaveBeenLastCalledWith(43)
    expect(ordersState.recheck).toBeNull()
    expect(ordersState.statusChange).toBeNull()
    expect(document.querySelector('[data-testid="status-change-confirm"]')).toBeNull()
    expect(wrapper.find('h1').text()).toBe('ORD-43')
  })

  it('warns when the status changed but the open Mollie payment could not be cancelled', async () => {
    ordersState.timeline = { ...timeline, order: { ...timeline.order, status: 'PENDING' } }
    ordersState.changeStatus.mockImplementation(async () => {
      ordersState.statusChange = { status: 'PAID', paymentCancelled: false }
      return true
    })
    const wrapper = await mountView()
    expect(wrapper.find('[data-testid="status-change-payment-warning"]').exists()).toBe(false)

    await wrapper.find('[data-testid="mark-paid"]').trigger('click')
    await flushPromises()
    const note = document.querySelector<HTMLTextAreaElement>('[data-testid="status-change-note"]')
    if (note === null) throw new Error('The reason field is missing')
    note.value = 'Per Überweisung bezahlt'
    note.dispatchEvent(new Event('input'))
    await flushPromises()
    document.querySelector<HTMLButtonElement>('[data-testid="status-change-confirm"]')?.click()
    await flushPromises()

    expect(wrapper.find('[data-testid="status-change-payment-warning"]').text()).toContain(
      'open Mollie payment could not be cancelled',
    )
  })

  it('shows why a recheck was refused', async () => {
    ordersState.recheckPayment.mockImplementation(async () => {
      ordersState.recheckError = new Error('The order has no payment')
    })
    const wrapper = await mountView()

    await wrapper.find('[data-testid="recheck-payment"]').trigger('click')
    await flushPromises()

    expect(wrapper.find('[data-testid="recheck-error"]').text()).toBe('The order has no payment')
  })

  it('cancels the order only with a reason and shows the reason in the history', async () => {
    const wrapper = await mountView()
    expect(wrapper.find('[data-testid="mark-paid"]').exists()).toBe(false)

    await wrapper.find('[data-testid="cancel-order"]').trigger('click')
    await flushPromises()
    const confirm = document.querySelector<HTMLButtonElement>(
      '[data-testid="status-change-confirm"]',
    )
    confirm?.click()
    await flushPromises()
    expect(ordersState.changeStatus).not.toHaveBeenCalled()
    expect(document.body.textContent).toContain('A reason is required.')

    const note = document.querySelector<HTMLTextAreaElement>('[data-testid="status-change-note"]')
    if (note === null) throw new Error('The reason field is missing')
    note.value = '  Kunde hat storniert '
    note.dispatchEvent(new Event('input'))
    await flushPromises()
    confirm?.click()
    await flushPromises()
    expect(ordersState.changeStatus).toHaveBeenCalledWith(42, 'CANCELLED', 'Kunde hat storniert')
    expect(document.querySelector('[data-testid="status-change-confirm"]')).toBeNull()

    ordersState.timeline = {
      ...timeline,
      order: { ...timeline.order, status: 'CANCELLED' },
      events: [
        {
          id: 3,
          occurredAt: AT,
          kind: 'ORDER_CANCELLED',
          actorType: 'ADMIN',
          actorId: 11,
          cause: 'MANUAL',
          details: null,
          note: 'Kunde hat storniert',
        },
      ],
    }
    await flushPromises()
    expect(wrapper.find('[data-testid="cancel-order"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="timeline-event"]').text()).toContain('Kunde hat storniert')
  })

  it('offers marking a pending order as paid and keeps the dialog open on a refusal', async () => {
    ordersState.timeline = { ...timeline, order: { ...timeline.order, status: 'PENDING' } }
    ordersState.changeStatus.mockImplementation(async () => {
      ordersState.statusChangeError = new Error('The order cannot move to this status')
      return false
    })
    const wrapper = await mountView()

    await wrapper.find('[data-testid="mark-paid"]').trigger('click')
    await flushPromises()
    const note = document.querySelector<HTMLTextAreaElement>('[data-testid="status-change-note"]')
    if (note === null) throw new Error('The reason field is missing')
    note.value = 'Per Überweisung bezahlt'
    note.dispatchEvent(new Event('input'))
    await flushPromises()
    document.querySelector<HTMLButtonElement>('[data-testid="status-change-confirm"]')?.click()
    await flushPromises()

    expect(ordersState.changeStatus).toHaveBeenCalledWith(42, 'PAID', 'Per Überweisung bezahlt')
    expect(document.querySelector('[data-testid="status-change-error"]')?.textContent).toContain(
      'The order cannot move to this status',
    )
  })

  it('lets an admin mark a prepared unshipped job as shipped from the timeline, even on a cancelled order', async () => {
    ordersState.timeline = {
      ...timeline,
      order: { ...timeline.order, status: 'CANCELLED' },
      production: {
        request: { ...timeline.production.request!, cancelledAt: AT },
        jobs: [
          { ...timeline.production.jobs[0]!, preparedAt: AT, shippedAt: null },
          { ...timeline.production.jobs[1]!, preparedAt: null, shippedAt: null },
        ],
      },
    }
    const wrapper = await mountView()

    const shipButtons = wrapper.findAll('[data-testid="timeline-ship-job"]')
    expect(shipButtons).toHaveLength(1)

    await shipButtons[0]!.trigger('click')
    await flushPromises()
    const tracking = document.querySelector<HTMLInputElement>('#ship-tracking-number')
    if (tracking === null) throw new Error('The tracking number field is missing')
    tracking.value = '00340434161094042557'
    tracking.dispatchEvent(new Event('input'))
    await flushPromises()
    document.querySelector<HTMLButtonElement>('[data-testid="confirm-ship"]')?.click()
    await flushPromises()

    expect(fulfillmentState.ship).toHaveBeenCalledWith(5, {
      carrier: null,
      trackingNumber: '00340434161094042557',
    })
    expect(ordersState.fetchTimeline).toHaveBeenCalledTimes(2)
    expect(document.querySelector('[data-testid="confirm-ship"]')).toBeNull()
  })

  it('lets an admin release a quarantined SPOD job from the timeline, even on a cancelled order', async () => {
    ordersState.timeline = {
      ...timeline,
      order: { ...timeline.order, status: 'CANCELLED' },
      production: {
        request: { ...timeline.production.request!, cancelledAt: AT },
        jobs: timeline.production.jobs,
      },
    }
    const wrapper = await mountView()

    const releaseButtons = wrapper.findAll('[data-testid="timeline-release-spod-job"]')
    expect(releaseButtons).toHaveLength(1)

    await releaseButtons[0]!.trigger('click')
    await flushPromises()
    expect(document.body.textContent).toContain('This order is cancelled')
    document.querySelector<HTMLButtonElement>('[data-testid="release-not-created"]')?.click()
    await flushPromises()
    const confirmation = document.querySelector<HTMLInputElement>('#release-confirmation')
    if (confirmation === null) throw new Error('The confirmation field is missing')
    confirmation.value = 'ORD-42-JOB-6'
    confirmation.dispatchEvent(new Event('input'))
    await flushPromises()
    document.querySelector<HTMLButtonElement>('[data-testid="confirm-release"]')?.click()
    await flushPromises()

    expect(fulfillmentState.releaseSpodJob).toHaveBeenCalledWith(6, {
      decision: 'NOT_CREATED',
      confirmation: 'ORD-42-JOB-6',
    })
    expect(ordersState.fetchTimeline).toHaveBeenCalledTimes(2)
    expect(document.querySelector('[data-testid="confirm-release"]')).toBeNull()
  })
})
