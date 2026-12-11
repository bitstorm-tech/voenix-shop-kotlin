<script setup lang="ts">
import { computed, shallowRef } from 'vue'
import FormField from '@/components/admin/shared/FormField.vue'
import { Alert } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Textarea } from '@/components/ui/textarea'
import type { ManualOrderStatus } from '@/stores/admin/orders'

const props = defineProps<{
  /** The status the order moves to. */
  status: ManualOrderStatus
  saving: boolean
  error: string | null
}>()

const open = defineModel<boolean>('open', { required: true })

const emit = defineEmits<{ (event: 'confirm', note: string): void }>()

const MAX_NOTE_LENGTH = 1000

const note = shallowRef('')
const noteError = shallowRef<string | null>(null)

const copy = computed(() =>
  props.status === 'PAID'
    ? {
        title: 'Mark order as paid?',
        description:
          'The order becomes PAID: its coupon is redeemed, production is requested, and the customer gets the order confirmation. If a Mollie payment is still open, the shop tries to cancel it.',
        confirm: 'Mark as paid',
      }
    : {
        title: 'Cancel order?',
        description:
          'The order becomes CANCELLED: its coupon reservation is released, production stops, and the shop tries to cancel any open Mollie payment. Work already handed to a supplier is not taken back, and a paid amount has to be refunded in Mollie.',
        confirm: 'Cancel order',
      },
)

function confirm() {
  if (props.saving) return
  const trimmed = note.value.trim()
  if (trimmed === '') {
    noteError.value = 'A reason is required.'
    return
  }
  emit('confirm', trimmed)
}
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent class="w-[calc(100%-2rem)] max-w-lg rounded-xl">
      <DialogHeader>
        <DialogTitle>{{ copy.title }}</DialogTitle>
        <DialogDescription>{{ copy.description }}</DialogDescription>
      </DialogHeader>

      <form class="space-y-5" @submit.prevent="confirm">
        <Alert v-if="error" variant="destructive" data-testid="status-change-error">
          {{ error }}
        </Alert>

        <FormField
          label="Reason"
          for="order-status-note"
          :error="noteError"
          hint="Required. Stored in the order history."
        >
          <Textarea
            id="order-status-note"
            v-model="note"
            rows="4"
            :maxlength="MAX_NOTE_LENGTH"
            :aria-invalid="noteError ? true : undefined"
            data-testid="status-change-note"
            @update:model-value="noteError = null"
          />
        </FormField>

        <DialogFooter class="gap-2 border-t border-border pt-5">
          <Button type="button" variant="outline" :disabled="saving" @click="open = false">
            Back
          </Button>
          <Button
            type="submit"
            :variant="status === 'CANCELLED' ? 'destructive' : 'default'"
            :disabled="saving"
            data-testid="status-change-confirm"
          >
            {{ saving ? 'Saving...' : copy.confirm }}
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>
</template>
