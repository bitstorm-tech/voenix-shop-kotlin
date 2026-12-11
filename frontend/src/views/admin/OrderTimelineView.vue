<script setup lang="ts">
import { computed, onMounted, shallowRef, watch } from 'vue'
import { Ban, CircleCheck, CreditCard, RefreshCw } from 'lucide-vue-next'
import ReleaseSpodJobDialog from '@/components/admin/logistics/ReleaseSpodJobDialog.vue'
import OperationsFindingsTable from '@/components/admin/operations/OperationsFindingsTable.vue'
import AdminProductionPdfSection from '@/components/admin/orders/AdminProductionPdfSection.vue'
import OrderStatusChangeDialog from '@/components/admin/orders/OrderStatusChangeDialog.vue'
import OrderTimelineOrder from '@/components/admin/orders/OrderTimelineOrder.vue'
import OrderTimelineProduction from '@/components/admin/orders/OrderTimelineProduction.vue'
import AdminPageHeader from '@/components/admin/shared/AdminPageHeader.vue'
import ShipJobDialog from '@/components/shared/ShipJobDialog.vue'
import { Alert } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { formatAdminStamp } from '@/lib/adminStamp'
import { ApiError, type ApiFieldErrors } from '@/lib/api'
import { formatPrice } from '@/lib/formatPrice'
import {
  JobAlreadyShippedError,
  JobNotFoundError,
  JobNotReadyError,
  orderNumber,
  type ShipJobPayload,
} from '@/lib/fulfillment'
import { useAdminFulfillmentStore, type SpodReleaseBody } from '@/stores/admin/fulfillment'
import {
  OrderNotFoundError,
  type ManualOrderStatus,
  type OrderEvent,
  type OrderTimelineJob,
  useAdminOrdersStore,
} from '@/stores/admin/orders'

const props = defineProps<{ orderId: number }>()

const ordersStore = useAdminOrdersStore()
const fulfillmentStore = useAdminFulfillmentStore()

const timeline = computed(() => ordersStore.timeline)

const timelineError = computed(() => {
  const error = ordersStore.timelineError
  if (error === null) return null
  if (error instanceof OrderNotFoundError) return 'No order exists for this ID.'
  return error.message || 'The order could not be loaded.'
})

/** The open findings in the shape of the operations table, which links each to its order. */
const findings = computed(() =>
  (timeline.value?.findings ?? []).map((finding) => ({ ...finding, orderId: props.orderId })),
)

/** Who moved the order: the actor type, and the user behind an admin or supplier event. */
function actor(event: OrderEvent): string {
  return event.actorId === null ? event.actorType : `${event.actorType} #${event.actorId}`
}

/** The few bounded values of an event, as `key: value` pairs. */
function details(event: OrderEvent): string {
  return Object.entries(event.details ?? {})
    .map(([key, value]) => `${key}: ${value ?? '—'}`)
    .join(', ')
}

function recheckPayment() {
  void ordersStore.recheckPayment(props.orderId)
}

/** The status the open change dialog moves the order to; `null` while it is closed. */
const statusTarget = shallowRef<ManualOrderStatus | null>(null)
const isStatusDialogOpen = computed({
  get: () => statusTarget.value !== null,
  set: (isOpen) => {
    if (!isOpen) statusTarget.value = null
  },
})
const orderStatus = computed(() => timeline.value?.order.status ?? null)

function openStatusChange(status: ManualOrderStatus) {
  ordersStore.statusChangeError = null
  statusTarget.value = status
}

async function changeStatus(note: string) {
  if (statusTarget.value === null) return
  const orderId = props.orderId
  if (
    (await ordersStore.changeStatus(orderId, statusTarget.value, note)) &&
    props.orderId === orderId
  ) {
    statusTarget.value = null
  }
}

/** The prepared job the open ship dialog reports on; `null` while it is closed. */
const shipTarget = shallowRef<{ jobId: number; orderId: number; supplierId: number } | null>(null)
const isShipDialogOpen = computed({
  get: () => shipTarget.value !== null,
  set: (isOpen) => {
    if (!isOpen) shipTarget.value = null
  },
})
const shipFieldErrors = shallowRef<ApiFieldErrors>({})
const shipGeneralError = shallowRef<string | null>(null)
const shipNotice = shallowRef<string | null>(null)

function openShipDialog(job: OrderTimelineJob) {
  shipFieldErrors.value = {}
  shipGeneralError.value = null
  shipNotice.value = null
  shipTarget.value = { jobId: job.jobId, orderId: props.orderId, supplierId: job.supplierId }
}

async function shipJob(payload: ShipJobPayload) {
  const target = shipTarget.value
  if (target === null) return
  const orderId = target.orderId
  shipFieldErrors.value = {}
  shipGeneralError.value = null

  try {
    await fulfillmentStore.ship(target.jobId, payload)
    if (props.orderId !== orderId) return
    shipTarget.value = null
    await ordersStore.fetchTimeline(orderId)
  } catch (error) {
    if (props.orderId !== orderId) return
    if (error instanceof JobAlreadyShippedError) {
      shipTarget.value = null
      shipNotice.value = 'This job has already been shipped. The timeline has been reloaded.'
      await ordersStore.fetchTimeline(orderId)
      return
    }
    if (error instanceof JobNotReadyError) {
      shipTarget.value = null
      shipNotice.value = 'This job is not ready to be shipped yet. The timeline has been reloaded.'
      await ordersStore.fetchTimeline(orderId)
      return
    }
    if (error instanceof JobNotFoundError) {
      shipTarget.value = null
      shipNotice.value = 'This job no longer exists. The timeline has been reloaded.'
      await ordersStore.fetchTimeline(orderId)
      return
    }
    if (error instanceof ApiError && error.status === 400) {
      shipFieldErrors.value = error.fieldErrors
      shipGeneralError.value =
        Object.keys(error.fieldErrors).length > 0 ? null : error.message || 'Invalid shipping data.'
      return
    }
    shipGeneralError.value =
      error instanceof Error && error.message !== ''
        ? error.message
        : 'The shipment could not be reported.'
  }
}

/** The quarantined SPOD job the open release dialog acts on; `null` while it is closed. */
const releaseTarget = shallowRef<{ jobId: number; orderId: number } | null>(null)
const isReleaseDialogOpen = computed({
  get: () => releaseTarget.value !== null,
  set: (isOpen) => {
    if (!isOpen) releaseTarget.value = null
  },
})
const releasingJobId = shallowRef<number | null>(null)
const releaseError = shallowRef<string | null>(null)
const releaseNotice = shallowRef<string | null>(null)

function openReleaseDialog(job: OrderTimelineJob) {
  releaseError.value = null
  releaseNotice.value = null
  releaseTarget.value = { jobId: job.jobId, orderId: props.orderId }
}

async function releaseSpodJob(body: SpodReleaseBody) {
  const target = releaseTarget.value
  if (target === null || releasingJobId.value === target.jobId) return
  const orderId = target.orderId
  releasingJobId.value = target.jobId
  releaseError.value = null

  try {
    await fulfillmentStore.releaseSpodJob(target.jobId, body)
    if (props.orderId !== orderId) return
    releaseTarget.value = null
    await ordersStore.fetchTimeline(orderId)
  } catch (error) {
    if (props.orderId !== orderId) return
    if (error instanceof ApiError && error.status === 409) {
      releaseTarget.value = null
      releaseNotice.value = `${error.message}. The timeline has been reloaded.`
      await ordersStore.fetchTimeline(orderId)
      return
    }
    releaseError.value =
      error instanceof Error && error.message !== '' ? error.message : 'The job was not released.'
  } finally {
    if (releasingJobId.value === target.jobId) releasingJobId.value = null
  }
}

function reload() {
  void ordersStore.fetchTimeline(props.orderId)
  void ordersStore.fetchProductionPdfs(props.orderId)
}

/** Opens the order: the router reuses this view between orders, so a changed id opens again. */
function open() {
  // Recheck, status-change, shipment, and SPOD-release state belongs to the order it was asked for.
  ordersStore.recheck = null
  ordersStore.recheckError = null
  ordersStore.statusChange = null
  ordersStore.statusChangeError = null
  statusTarget.value = null
  shipTarget.value = null
  shipFieldErrors.value = {}
  shipGeneralError.value = null
  shipNotice.value = null
  releaseTarget.value = null
  releaseError.value = null
  releaseNotice.value = null
  reload()
}

onMounted(open)
watch(() => props.orderId, open)
</script>

<template>
  <section class="max-w-7xl space-y-4">
    <AdminPageHeader :title="orderNumber(orderId)" breakpoint="lg">
      <template #actions>
        <!-- Asks Mollie now, the way the webhook would have; recorded with the admin's user id. -->
        <Button
          variant="outline"
          size="sm"
          :disabled="ordersStore.isRechecking"
          data-testid="recheck-payment"
          @click="recheckPayment"
        >
          <CreditCard class="size-4" />
          {{ ordersStore.isRechecking ? 'Asking Mollie...' : 'Recheck payment' }}
        </Button>
        <Button
          v-if="orderStatus === 'PENDING'"
          variant="outline"
          size="sm"
          data-testid="mark-paid"
          @click="openStatusChange('PAID')"
        >
          <CircleCheck class="size-4" />
          Mark as paid
        </Button>
        <Button
          v-if="orderStatus !== null && orderStatus !== 'CANCELLED'"
          variant="outline"
          size="sm"
          data-testid="cancel-order"
          @click="openStatusChange('CANCELLED')"
        >
          <Ban class="size-4" />
          Cancel order
        </Button>
        <Button
          variant="outline"
          size="sm"
          :disabled="ordersStore.isTimelineLoading"
          @click="reload"
        >
          <RefreshCw :class="['size-4', ordersStore.isTimelineLoading && 'animate-spin']" />
          Reload
        </Button>
      </template>
    </AdminPageHeader>

    <Alert v-if="ordersStore.recheck" variant="info" data-testid="recheck-result">
      Recheck answer: the order is {{ ordersStore.recheck.status }}, the payment
      {{ ordersStore.recheck.paymentStatus }}.
    </Alert>
    <Alert v-if="ordersStore.recheckError" variant="destructive" data-testid="recheck-error">
      {{ ordersStore.recheckError.message || 'The payment could not be rechecked.' }}
    </Alert>
    <Alert
      v-if="ordersStore.statusChange?.paymentCancelled === false"
      variant="warning"
      data-testid="status-change-payment-warning"
    >
      The order is now {{ ordersStore.statusChange.status }}, but its open Mollie payment could not
      be cancelled. Check the payment in Mollie so the customer does not pay it.
    </Alert>
    <Alert v-if="shipNotice" variant="info" data-testid="ship-notice">
      {{ shipNotice }}
    </Alert>
    <Alert v-if="releaseNotice" variant="info" data-testid="release-notice">
      {{ releaseNotice }}
    </Alert>

    <OrderStatusChangeDialog
      v-if="statusTarget !== null"
      v-model:open="isStatusDialogOpen"
      :status="statusTarget"
      :saving="ordersStore.isChangingStatus"
      :error="
        ordersStore.statusChangeError &&
        (ordersStore.statusChangeError.message || 'The status could not be changed.')
      "
      @confirm="changeStatus"
    />

    <ShipJobDialog
      v-model:open="isShipDialogOpen"
      :job="shipTarget"
      :supplier-name="shipTarget ? `Supplier #${shipTarget.supplierId}` : null"
      :submitting="fulfillmentStore.shippingJobId === shipTarget?.jobId"
      :field-errors="shipFieldErrors"
      :general-error="shipGeneralError"
      @confirm="shipJob"
    />

    <ReleaseSpodJobDialog
      v-model:open="isReleaseDialogOpen"
      :job="releaseTarget"
      :cancelled="timeline?.production.request?.cancelledAt != null"
      :submitting="releasingJobId === releaseTarget?.jobId"
      :error="releaseError"
      @confirm="releaseSpodJob"
    />

    <Alert v-if="timelineError" variant="destructive">{{ timelineError }}</Alert>

    <Card
      v-else-if="timeline === null"
      class="px-4 py-12 text-center text-sm text-muted-foreground"
    >
      Loading the order...
    </Card>

    <template v-else>
      <OrderTimelineOrder :order="timeline.order" />

      <h2 class="pt-2 text-lg font-semibold">Payments</h2>
      <Card v-if="timeline.payments.length === 0" class="p-4 text-sm text-muted-foreground">
        No payment was started.
      </Card>
      <Card v-else class="overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Payment</TableHead>
              <TableHead>Mollie id</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Amount</TableHead>
              <TableHead>Started</TableHead>
              <TableHead>Last changed</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            <TableRow
              v-for="payment in timeline.payments"
              :key="payment.paymentId"
              data-testid="timeline-payment"
            >
              <TableCell>#{{ payment.paymentId }}</TableCell>
              <TableCell class="font-mono text-xs">{{ payment.molliePaymentId }}</TableCell>
              <TableCell>{{ payment.status }}</TableCell>
              <TableCell class="whitespace-nowrap">{{ formatPrice(payment.amount) }}</TableCell>
              <TableCell class="whitespace-nowrap text-muted-foreground">
                {{ formatAdminStamp(payment.createdAt) }}
              </TableCell>
              <TableCell class="whitespace-nowrap text-muted-foreground">
                {{ formatAdminStamp(payment.updatedAt) }}
              </TableCell>
            </TableRow>
          </TableBody>
        </Table>
      </Card>

      <h2 class="pt-2 text-lg font-semibold">Production</h2>
      <OrderTimelineProduction
        :production="timeline.production"
        @ship="openShipDialog"
        @release="openReleaseDialog"
      />

      <h2 class="pt-2 text-lg font-semibold">Mails</h2>
      <Card v-if="timeline.emails.length === 0" class="p-4 text-sm text-muted-foreground">
        No mail was queued for this order.
      </Card>
      <Card v-else class="overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Mail</TableHead>
              <TableHead>Recipient</TableHead>
              <TableHead>Queued</TableHead>
              <TableHead>Sent</TableHead>
              <TableHead>Attempts</TableHead>
              <TableHead>Error code</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            <TableRow
              v-for="email in timeline.emails"
              :key="email.emailJobId"
              data-testid="timeline-email"
            >
              <TableCell>{{ email.kind }}</TableCell>
              <TableCell class="text-muted-foreground">{{ email.recipient }}</TableCell>
              <TableCell class="whitespace-nowrap text-muted-foreground">
                {{ formatAdminStamp(email.createdAt) }}
              </TableCell>
              <TableCell class="whitespace-nowrap text-muted-foreground">
                {{ formatAdminStamp(email.sentAt) ?? 'Not yet' }}
              </TableCell>
              <TableCell class="text-muted-foreground">{{ email.attemptCount }}</TableCell>
              <TableCell class="text-muted-foreground">{{ email.lastErrorCode ?? '—' }}</TableCell>
            </TableRow>
          </TableBody>
        </Table>
      </Card>

      <h2 class="pt-2 text-lg font-semibold">History</h2>
      <Card v-if="timeline.events.length === 0" class="p-4 text-sm text-muted-foreground">
        No event was recorded for this order.
      </Card>
      <Card v-else class="overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>When</TableHead>
              <TableHead>Event</TableHead>
              <TableHead>Actor</TableHead>
              <TableHead>Cause</TableHead>
              <TableHead>Details</TableHead>
              <TableHead>Note</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            <TableRow v-for="event in timeline.events" :key="event.id" data-testid="timeline-event">
              <TableCell class="whitespace-nowrap text-muted-foreground">
                {{ formatAdminStamp(event.occurredAt) }}
              </TableCell>
              <TableCell class="font-medium">{{ event.kind }}</TableCell>
              <TableCell>{{ actor(event) }}</TableCell>
              <TableCell class="text-muted-foreground">{{ event.cause ?? '—' }}</TableCell>
              <TableCell class="text-muted-foreground">{{ details(event) || '—' }}</TableCell>
              <TableCell class="whitespace-pre-wrap">{{ event.note ?? '—' }}</TableCell>
            </TableRow>
          </TableBody>
        </Table>
      </Card>

      <h2 class="pt-2 text-lg font-semibold">Open findings</h2>
      <Card v-if="findings.length === 0" class="p-4 text-sm text-muted-foreground">
        Nothing about this order is stuck.
      </Card>
      <OperationsFindingsTable v-else :findings="findings" />
    </template>

    <h2 class="pt-2 text-lg font-semibold">Production documents</h2>
    <AdminProductionPdfSection />
  </section>
</template>
