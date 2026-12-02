import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createMemoryHistory, createRouter } from 'vue-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import CheckoutView from '@/views/shop/CheckoutView.vue'
import AddressForm from '@/components/shop/AddressForm.vue'
import { useCartStore, type CartItem } from '@/stores/shop/cart'
import { createEmptyAddress, useCheckoutStore } from '@/stores/shop/checkout'
import { useCountriesStore } from '@/stores/shop/countries'
import { useAuthStore, type User } from '@/stores/shared/auth'
import { CheckoutError, type CheckoutErrorCode } from '@/lib/checkoutErrors'
import { createCartItem } from '@/testing/cart'

vi.mock('vue-i18n', () => ({
  useI18n: () => ({
    t: (key: string) => key,
  }),
}))

const toastMock = vi.hoisted(() => vi.fn())

vi.mock('@/composables/useToast', () => ({
  useToast: () => ({
    toast: toastMock,
  }),
}))

const item: CartItem = createCartItem({
  id: 1,
  articleName: 'Magic Mug',
  variantName: 'White',
  price: 1200,
  quantity: 1,
  insideColorCode: '#ffffff',
  imageId: null,
  promptId: null,
  promptPrice: 0,
})

const profileAddress = {
  firstName: 'Erika',
  lastName: 'Muster',
  street: 'Hauptstr.',
  houseNumber: '5',
  city: 'Wien',
  postalCode: '1010',
  country: 'AT',
  email: '',
  phone: '+431234567',
}

/** Signs a customer in; the session probe the store starts on its own has settled before. */
async function signIn(user: Partial<User> = {}) {
  const authStore = useAuthStore()
  await authStore.authReadyPromise
  authStore.user = {
    id: 7,
    email: 'erika@example.com',
    roles: ['CUSTOMER'],
    shippingAddress: null,
    billingAddress: null,
    hasSeparateBillingAddress: false,
    createdAt: '2026-01-01T00:00:00Z',
    ...user,
  }
}

async function mountCheckout() {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/checkout', name: 'checkout', component: CheckoutView },
      { path: '/cart', name: 'cart', component: { template: '<div />' } },
      {
        path: '/order-confirmation',
        name: 'order-confirmation',
        component: { template: '<div data-testid="confirmation" />' },
      },
    ],
  })
  await router.push('/checkout')
  await router.isReady()

  const wrapper = mount(CheckoutView, {
    global: {
      plugins: [router],
      stubs: {
        AddressForm: true,
        Button: {
          props: ['disabled'],
          template: '<button v-bind="$attrs" :disabled="disabled"><slot /></button>',
        },
        Card: { template: '<section><slot /></section>' },
        Checkbox: {
          props: ['modelValue'],
          emits: ['update:modelValue'],
          template: '<button v-bind="$attrs" @click="$emit(\'update:modelValue\', !modelValue)" />',
        },
        Label: { template: '<label v-bind="$attrs"><slot /></label>' },
        I18nT: { template: '<span><slot name="link" /></span>' },
        RouterLink: { template: '<a><slot /></a>' },
      },
    },
  })
  await flushPromises()
  return { wrapper, router }
}

function addressForm(wrapper: Awaited<ReturnType<typeof mountCheckout>>['wrapper'], index: number) {
  const form = wrapper.findAllComponents(AddressForm)[index]
  if (!form) {
    throw new Error(`Address form ${index} not found`)
  }
  return form
}

function findButtonByText(
  wrapper: Awaited<ReturnType<typeof mountCheckout>>['wrapper'],
  text: string,
) {
  const button = wrapper.findAll('button').find((candidate) => candidate.text().includes(text))
  if (!button) {
    throw new Error(`Button "${text}" not found`)
  }
  return button
}

function findSubmitButton(wrapper: Awaited<ReturnType<typeof mountCheckout>>['wrapper']) {
  const submit = wrapper
    .findAll('button')
    .find((button) => button.text().includes('checkout.submit'))
  if (!submit) {
    throw new Error('Checkout submit button not found')
  }
  return submit
}

/** Mounts the page and submits a checkout the backend refuses with the given code. */
async function mountRefusedCheckout(
  code: CheckoutErrorCode | null,
  message: string,
  fieldErrors: Record<string, string[]> = {},
) {
  const checkoutStore = useCheckoutStore()
  vi.spyOn(checkoutStore, 'submitCheckout').mockImplementation(async () => {
    checkoutStore.error = message
    checkoutStore.errorCode = code
    checkoutStore.fieldErrors = fieldErrors
    throw new CheckoutError(message, { code, fieldErrors })
  })
  const mounted = await mountCheckout()

  await mounted.wrapper.get('#termsAccepted').trigger('click')
  await findSubmitButton(mounted.wrapper).trigger('click')
  await flushPromises()

  return mounted
}

describe('CheckoutView', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    // No request of this view is answered here, and none waits for a server to come back.
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('no network in this test')))

    const cartStore = useCartStore()
    cartStore.items = [item]
    cartStore.subtotal = 1200
    cartStore.discountAmount = 120
    cartStore.totalPrice = 1080
    cartStore.appliedPromotion = {
      id: 9,
      name: 'Checkout promotion',
      promotionCode: 'SAVE10',
      discountType: 'PERCENTAGE',
      discountValue: 10,
    }
    vi.spyOn(cartStore, 'fetchCart').mockResolvedValue()

    const countriesStore = useCountriesStore()
    countriesStore.countries = [
      {
        name: 'Austria',
        countryCode: 'AT',
        dialCode: '+43',
        shippingCostCents: 1190,
        freeShippingThresholdCents: null,
      },
      {
        name: 'Germany',
        countryCode: 'DE',
        dialCode: '+49',
        shippingCostCents: 490,
        freeShippingThresholdCents: 5000,
      },
    ]
    vi.spyOn(countriesStore, 'fetchCountries').mockResolvedValue()

    const checkoutStore = useCheckoutStore()
    checkoutStore.shippingAddress = {
      firstName: 'Max',
      lastName: 'Mustermann',
      street: 'Musterstr.',
      houseNumber: '1',
      city: 'Berlin',
      postalCode: '10115',
      country: 'DE',
      email: 'max@example.com',
      phone: '',
    }
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('fills the form from the profile of a signed-in customer', async () => {
    useCheckoutStore().$reset()
    await signIn({ shippingAddress: profileAddress })

    const { wrapper } = await mountCheckout()

    expect(addressForm(wrapper, 0).props('modelValue')).toEqual({
      ...profileAddress,
      email: 'erika@example.com',
    })
    expect(useCheckoutStore().sameAsShipping).toBe(true)
  })

  it('fills the account e-mail even when the profile stores no address', async () => {
    useCheckoutStore().$reset()
    await signIn()

    const { wrapper } = await mountCheckout()

    expect(addressForm(wrapper, 0).props('modelValue')).toEqual({
      ...createEmptyAddress(),
      country: 'DE',
      email: 'erika@example.com',
    })
  })

  it('takes over a separate billing address from the profile', async () => {
    useCheckoutStore().$reset()
    await signIn({
      shippingAddress: profileAddress,
      billingAddress: { ...profileAddress, street: 'Rechnungsweg', country: 'CH' },
      hasSeparateBillingAddress: true,
    })

    const { wrapper } = await mountCheckout()

    expect(useCheckoutStore().sameAsShipping).toBe(false)
    expect(addressForm(wrapper, 1).props('modelValue')).toMatchObject({
      street: 'Rechnungsweg',
      country: 'CH',
    })
  })

  it('keeps what the customer entered when they come back to the checkout', async () => {
    useCheckoutStore().$reset()
    await signIn({ shippingAddress: profileAddress })
    const first = await mountCheckout()
    first.wrapper.unmount()
    useCheckoutStore().shippingAddress.street = 'Nebenstr.'

    const { wrapper } = await mountCheckout()

    expect(addressForm(wrapper, 0).props('modelValue')).toMatchObject({ street: 'Nebenstr.' })
  })

  it('offers "Merken" only to a signed-in customer', async () => {
    const guest = await mountCheckout()
    expect(guest.wrapper.find('#rememberShipping').exists()).toBe(false)
    expect(guest.wrapper.find('#rememberBilling').exists()).toBe(false)
    guest.wrapper.unmount()

    await signIn()
    const { wrapper } = await mountCheckout()
    const checkoutStore = useCheckoutStore()

    expect(wrapper.find('#rememberShipping').exists()).toBe(true)
    checkoutStore.sameAsShipping = false
    await flushPromises()
    expect(wrapper.find('#rememberBilling').exists()).toBe(true)
  })

  it('hides "Merken" for the billing address while it is the shipping address', async () => {
    await signIn()
    const { wrapper } = await mountCheckout()
    useCheckoutStore().sameAsShipping = true
    await flushPromises()

    expect(wrapper.find('#rememberBilling').exists()).toBe(false)
  })

  it('saves nothing to the profile when no address is remembered', async () => {
    await signIn()
    const authStore = useAuthStore()
    const updateProfile = vi.spyOn(authStore, 'updateProfile')
    vi.spyOn(useCheckoutStore(), 'submitCheckout').mockResolvedValue({
      orderId: 8,
      checkoutUrl: null,
    })
    const { wrapper } = await mountCheckout()

    await wrapper.get('#termsAccepted').trigger('click')
    await findSubmitButton(wrapper).trigger('click')
    await flushPromises()

    expect(updateProfile).not.toHaveBeenCalled()
  })

  it('saves the remembered shipping address and keeps the stored billing address', async () => {
    const storedBilling = { ...profileAddress, street: 'Rechnungsweg' }
    await signIn({
      shippingAddress: profileAddress,
      billingAddress: storedBilling,
      hasSeparateBillingAddress: true,
    })
    const authStore = useAuthStore()
    const updateProfile = vi.spyOn(authStore, 'updateProfile').mockResolvedValue({ success: true })
    const checkoutStore = useCheckoutStore()
    vi.spyOn(checkoutStore, 'submitCheckout').mockResolvedValue({
      orderId: 8,
      checkoutUrl: null,
    })
    const { wrapper, router } = await mountCheckout()
    checkoutStore.shippingAddress = { ...checkoutStore.shippingAddress, street: 'Neue Str.' }
    checkoutStore.sameAsShipping = true

    await wrapper.get('#rememberShipping').trigger('click')
    await wrapper.get('#termsAccepted').trigger('click')
    await findSubmitButton(wrapper).trigger('click')
    await flushPromises()

    expect(updateProfile).toHaveBeenCalledWith({
      shippingAddress: checkoutStore.shippingAddress,
      hasSeparateBillingAddress: true,
      billingAddress: storedBilling,
    })
    expect(checkoutStore.shippingAddress.street).toBe('Neue Str.')
    expect(router.currentRoute.value.name).toBe('order-confirmation')
  })

  it('ignores a billing tick left behind when the billing address becomes the shipping address', async () => {
    await signIn({
      shippingAddress: profileAddress,
      billingAddress: { ...profileAddress, street: 'Rechnungsweg' },
      hasSeparateBillingAddress: true,
    })
    const authStore = useAuthStore()
    const updateProfile = vi.spyOn(authStore, 'updateProfile').mockResolvedValue({ success: true })
    const checkoutStore = useCheckoutStore()
    vi.spyOn(checkoutStore, 'submitCheckout').mockResolvedValue({
      orderId: 8,
      checkoutUrl: null,
    })
    const { wrapper } = await mountCheckout()
    checkoutStore.sameAsShipping = false
    await flushPromises()

    await wrapper.get('#rememberBilling').trigger('click')
    checkoutStore.sameAsShipping = true
    await wrapper.get('#termsAccepted').trigger('click')
    await findSubmitButton(wrapper).trigger('click')
    await flushPromises()

    expect(updateProfile).not.toHaveBeenCalled()
  })

  it('saves a remembered separate billing address and keeps the stored shipping address', async () => {
    await signIn({ shippingAddress: profileAddress })
    const authStore = useAuthStore()
    const updateProfile = vi.spyOn(authStore, 'updateProfile').mockResolvedValue({ success: true })
    const checkoutStore = useCheckoutStore()
    vi.spyOn(checkoutStore, 'submitCheckout').mockResolvedValue({
      orderId: 8,
      checkoutUrl: null,
    })
    const { wrapper } = await mountCheckout()
    checkoutStore.sameAsShipping = false
    checkoutStore.billingAddress = { ...profileAddress, street: 'Rechnungsweg' }
    await flushPromises()

    await wrapper.get('#rememberBilling').trigger('click')
    await wrapper.get('#termsAccepted').trigger('click')
    await findSubmitButton(wrapper).trigger('click')
    await flushPromises()

    expect(updateProfile).toHaveBeenCalledWith({
      shippingAddress: profileAddress,
      hasSeparateBillingAddress: true,
      billingAddress: checkoutStore.billingAddress,
    })
  })

  it('does not save the remembered address when the order is refused', async () => {
    await signIn()
    const updateProfile = vi.spyOn(useAuthStore(), 'updateProfile')
    const checkoutStore = useCheckoutStore()
    vi.spyOn(checkoutStore, 'submitCheckout').mockRejectedValue(new CheckoutError('nope'))
    const { wrapper } = await mountCheckout()

    await wrapper.get('#rememberShipping').trigger('click')
    await wrapper.get('#termsAccepted').trigger('click')
    await findSubmitButton(wrapper).trigger('click')
    await flushPromises()

    expect(updateProfile).not.toHaveBeenCalled()
  })

  it('tells the customer when the address could not be remembered, after placing the order', async () => {
    await signIn()
    vi.spyOn(useAuthStore(), 'updateProfile').mockResolvedValue({
      success: false,
      error: { status: 400, code: null, message: 'Validation failed', fieldErrors: {} },
    })
    vi.spyOn(useCheckoutStore(), 'submitCheckout').mockResolvedValue({
      orderId: 8,
      checkoutUrl: null,
    })
    const { wrapper, router } = await mountCheckout()

    await wrapper.get('#rememberShipping').trigger('click')
    await wrapper.get('#termsAccepted').trigger('click')
    await findSubmitButton(wrapper).trigger('click')
    await flushPromises()

    expect(toastMock).toHaveBeenCalledWith({
      title: 'checkout.errors.rememberAddressFailed',
      variant: 'destructive',
    })
    expect(router.currentRoute.value.name).toBe('order-confirmation')
  })

  it('recalculates shipping, coupon discount, and total live when switching the shipping country', async () => {
    const checkoutStore = useCheckoutStore()
    const { wrapper } = await mountCheckout()

    // DE: 1200 subtotal + 490 shipping = 1690; 10% off = 169; total = 1521 (15,21 €)
    expect(wrapper.get('[data-testid="checkout-shipping-cost"]').text()).toContain('4,90')
    expect(wrapper.get('[data-testid="checkout-discount-amount"]').text()).toContain('1,69')
    expect(wrapper.get('[data-testid="checkout-total"]').text()).toContain('15,21')

    // Switch to AT (1190 shipping, no free threshold): 1200 + 1190 = 2390; 10% off = 239; total = 2151 (21,51 €)
    addressForm(wrapper, 0).vm.$emit('update:modelValue', {
      ...checkoutStore.shippingAddress,
      country: 'AT',
    })
    await flushPromises()

    expect(wrapper.get('[data-testid="checkout-shipping-cost"]').text()).toContain('11,90')
    expect(wrapper.get('[data-testid="checkout-discount-amount"]').text()).toContain('2,39')
    expect(wrapper.get('[data-testid="checkout-total"]').text()).toContain('21,51')
  })

  it('shows the Cart discount and opens confirmation directly for a zero-total Order', async () => {
    const cartStore = useCartStore()
    cartStore.appliedPromotion = {
      id: 9,
      name: 'Checkout promotion',
      promotionCode: 'SAVE10',
      discountType: 'PERCENTAGE',
      discountValue: 100,
    }
    const checkoutStore = useCheckoutStore()
    vi.spyOn(checkoutStore, 'submitCheckout').mockResolvedValue({
      orderId: 8,
      checkoutUrl: null,
    })
    const { wrapper, router } = await mountCheckout()

    expect(wrapper.get('[data-testid="checkout-applied-promotion"]').text()).toContain(
      'Checkout promotion',
    )
    expect(wrapper.get('[data-testid="checkout-applied-promotion"]').text()).toContain('SAVE10')
    expect(wrapper.text()).toContain('cart.discount')
    expect(wrapper.text()).toContain('16,90\u00a0€')
    expect(wrapper.text()).toContain('checkout.paymentNotRequiredHint')
    expect(wrapper.text()).toContain('checkout.submitFree')

    await wrapper.get('#termsAccepted').trigger('click')
    const fetchCallsBeforeSubmit = vi.mocked(cartStore.fetchCart).mock.calls.length
    await findSubmitButton(wrapper).trigger('click')
    await flushPromises()

    expect(router.currentRoute.value.name).toBe('order-confirmation')
    expect(router.currentRoute.value.query.orderId).toBe('8')
    // No full-page redirect happens here, so the SPA keeps its cart state. It has to be re-read, or
    // the header badge still counts the lines that just became an order.
    expect(vi.mocked(cartStore.fetchCart).mock.calls.length).toBeGreaterThan(fetchCallsBeforeSubmit)
  })

  it('redirects a paid Order to the returned payment URL', async () => {
    const checkoutStore = useCheckoutStore()
    vi.spyOn(checkoutStore, 'submitCheckout').mockResolvedValue({
      orderId: 9,
      checkoutUrl: 'https://checkout.example/session',
    })
    const { wrapper } = await mountCheckout()
    const testWindow = Object.create(window) as Window
    Object.defineProperty(testWindow, 'location', {
      value: { href: '' },
      configurable: true,
    })
    vi.stubGlobal('window', testWindow)

    await wrapper.get('#termsAccepted').trigger('click')
    await findSubmitButton(wrapper).trigger('click')
    await flushPromises()

    expect(window.location.href).toBe('https://checkout.example/session')
  })

  it('defaults the shipping country to DE once the shippable list has loaded', async () => {
    const checkoutStore = useCheckoutStore()
    checkoutStore.shippingAddress = { ...checkoutStore.shippingAddress, ...createEmptyAddress() }
    const countriesStore = useCountriesStore()
    countriesStore.countries = [
      {
        name: 'France',
        countryCode: 'FR',
        dialCode: '+33',
        shippingCostCents: 990,
        freeShippingThresholdCents: null,
      },
      {
        name: 'Germany',
        countryCode: 'DE',
        dialCode: '+49',
        shippingCostCents: 490,
        freeShippingThresholdCents: 5000,
      },
    ]

    await mountCheckout()

    expect(checkoutStore.shippingAddress.country).toBe('DE')
  })

  it('falls back to the first shippable country when Germany is not offered', async () => {
    const checkoutStore = useCheckoutStore()
    checkoutStore.shippingAddress = { ...checkoutStore.shippingAddress, country: '' }
    const countriesStore = useCountriesStore()
    countriesStore.countries = [
      {
        name: 'France',
        countryCode: 'FR',
        dialCode: '+33',
        shippingCostCents: 990,
        freeShippingThresholdCents: null,
      },
    ]

    await mountCheckout()

    expect(checkoutStore.shippingAddress.country).toBe('FR')
  })

  it('blocks the submit with a retryable message when the country list is unavailable', async () => {
    const countriesStore = useCountriesStore()
    countriesStore.countries = []
    countriesStore.error = 'HTTP 503'
    const fetchCountries = vi
      .spyOn(countriesStore, 'fetchCountries')
      .mockImplementation(async () => {})

    const { wrapper } = await mountCheckout()

    expect(wrapper.get('[data-testid="countries-unavailable"]').text()).toContain(
      'checkout.errors.countriesUnavailable',
    )
    expect(findSubmitButton(wrapper).attributes('disabled')).toBeDefined()

    await findButtonByText(wrapper, 'checkout.address.retryCountries').trigger('click')

    expect(fetchCountries).toHaveBeenLastCalledWith({ force: true })
  })

  it('renders the server field error on the shipping country and clears it on selection', async () => {
    const checkoutStore = useCheckoutStore()
    checkoutStore.fieldErrors = {
      'shippingAddress.country': ['We do not ship to this country'],
    }

    const { wrapper } = await mountCheckout()

    expect(addressForm(wrapper, 0).props('countryError')).toBe(
      'checkout.errors.shippingCountryUnavailable',
    )

    addressForm(wrapper, 0).vm.$emit('update:modelValue', {
      ...checkoutStore.shippingAddress,
      country: 'FR',
    })
    await flushPromises()

    expect(checkoutStore.fieldErrors['shippingAddress.country']).toBeUndefined()
    expect(addressForm(wrapper, 0).props('countryError')).toBeNull()
  })

  it('takes the billing country as free text and only checks its shape', async () => {
    const checkoutStore = useCheckoutStore()
    checkoutStore.sameAsShipping = false
    checkoutStore.billingAddress = {
      ...checkoutStore.shippingAddress,
      country: 'C',
      email: '',
      phone: '',
    }
    const submitCheckout = vi.spyOn(checkoutStore, 'submitCheckout')
    const { wrapper } = await mountCheckout()

    const billingForm = addressForm(wrapper, 1)
    expect(billingForm.props('countryMode')).toBe('text')

    await wrapper.get('#termsAccepted').trigger('click')
    await findSubmitButton(wrapper).trigger('click')
    await flushPromises()

    expect(submitCheckout).not.toHaveBeenCalled()
    expect(toastMock).toHaveBeenCalledWith({
      title: 'checkout.errors.invalidBillingCountry',
      variant: 'destructive',
    })

    // `CH` is not in the shippable list and is accepted all the same.
    checkoutStore.billingAddress = { ...checkoutStore.billingAddress, country: 'CH' }
    submitCheckout.mockResolvedValue({ orderId: 11, checkoutUrl: null })
    await findSubmitButton(wrapper).trigger('click')
    await flushPromises()

    expect(submitCheckout).toHaveBeenCalled()
  })

  it('shows a localized error when the Promotion becomes invalid at checkout', async () => {
    const { wrapper } = await mountRefusedCheckout(
      'PROMOTION_EXPIRED',
      'Promotion Code has expired',
    )

    expect(toastMock).toHaveBeenCalledWith({
      title: 'checkout.errors.promotion.expired',
      variant: 'destructive',
    })
    expect(wrapper.get('[data-testid="checkout-submit-error"]').text()).toBe(
      'checkout.errors.promotion.expired',
    )
  })

  it.each([
    ['CART_EMPTY', 'checkout.errors.cartEmpty'],
    ['CART_ITEM_UNAVAILABLE', 'checkout.errors.itemUnavailable'],
    ['CART_IMAGE_UNAVAILABLE', 'checkout.errors.imageUnavailable'],
    ['CART_TOTAL_TOO_LARGE', 'checkout.errors.totalTooLarge'],
  ] as const)('names the %s refusal on the checkout page', async (code, key) => {
    const { wrapper } = await mountRefusedCheckout(code, 'server message')

    expect(wrapper.get('[data-testid="checkout-submit-error"]').text()).toBe(key)
  })

  it('offers another attempt when the payment was not started, and keeps the cart', async () => {
    const { wrapper, router } = await mountRefusedCheckout(
      'PAYMENT_NOT_STARTED',
      'The payment could not be started',
    )

    // The copy claims nothing about the order; the customer stays on the form with their cart.
    expect(wrapper.get('[data-testid="checkout-submit-error"]').text()).toBe(
      'checkout.errors.paymentNotStarted',
    )
    expect(router.currentRoute.value.name).toBe('checkout')
    expect(findSubmitButton(wrapper).attributes('disabled')).toBeUndefined()
  })

  // A SPOD article is shipped by the print-on-demand partner, who needs a phone number. The backend
  // refuses such a checkout without one, so the form asks for it before it submits (issue #205).
  it('leaves the phone optional for a cart of mugs alone', async () => {
    const checkoutStore = useCheckoutStore()
    const submitCheckout = vi
      .spyOn(checkoutStore, 'submitCheckout')
      .mockResolvedValue({ orderId: 21, checkoutUrl: null })
    const { wrapper } = await mountCheckout()

    expect(addressForm(wrapper, 0).props('phoneRequired')).toBe(false)

    await wrapper.get('#termsAccepted').trigger('click')
    await findSubmitButton(wrapper).trigger('click')
    await flushPromises()

    expect(submitCheckout).toHaveBeenCalled()
  })

  it('demands the phone number when the cart contains a SPOD article', async () => {
    const cartStore = useCartStore()
    cartStore.items = [item, createCartItem({ id: 2, articleType: 'SPOD' })]
    const checkoutStore = useCheckoutStore()
    const submitCheckout = vi.spyOn(checkoutStore, 'submitCheckout')
    const { wrapper } = await mountCheckout()

    expect(addressForm(wrapper, 0).props('phoneRequired')).toBe(true)
    // Nothing is claimed before the customer has tried to place the order.
    expect(addressForm(wrapper, 0).props('phoneError')).toBeNull()

    await wrapper.get('#termsAccepted').trigger('click')
    await findSubmitButton(wrapper).trigger('click')
    await flushPromises()

    expect(submitCheckout).not.toHaveBeenCalled()
    expect(toastMock).toHaveBeenCalledWith({
      title: 'checkout.errors.phoneRequiredForSpod',
      variant: 'destructive',
    })
    expect(addressForm(wrapper, 0).props('phoneError')).toBe('checkout.errors.phoneRequiredForSpod')

    checkoutStore.shippingAddress = { ...checkoutStore.shippingAddress, phone: '+4915112345678' }
    submitCheckout.mockResolvedValue({ orderId: 22, checkoutUrl: null })
    await findSubmitButton(wrapper).trigger('click')
    await flushPromises()

    expect(submitCheckout).toHaveBeenCalled()
  })

  // The backend keys this refusal by the nested path, not by a bare `phone`.
  it('maps the server refusal on shippingAddress.phone to the phone field', async () => {
    const cartStore = useCartStore()
    cartStore.items = [createCartItem({ id: 2, articleType: 'SPOD' })]
    const checkoutStore = useCheckoutStore()
    checkoutStore.shippingAddress = { ...checkoutStore.shippingAddress, phone: '+4915112345678' }

    const { wrapper } = await mountRefusedCheckout(null, 'Validation failed', {
      'shippingAddress.phone': ['Phone is required for orders containing print-on-demand articles'],
    })

    expect(addressForm(wrapper, 0).props('phoneError')).toBe('checkout.errors.phoneRequiredForSpod')
    expect(wrapper.get('[data-testid="checkout-submit-error"]').text()).toBe(
      'checkout.errors.phoneRequiredForSpod',
    )

    addressForm(wrapper, 0).vm.$emit('update:modelValue', {
      ...checkoutStore.shippingAddress,
      phone: '+4915199999999',
    })
    await flushPromises()

    expect(checkoutStore.fieldErrors['shippingAddress.phone']).toBeUndefined()
    expect(addressForm(wrapper, 0).props('phoneError')).toBeNull()
  })

  it('summarizes the unshippable country, which carries no code, from its field error', async () => {
    const { wrapper } = await mountRefusedCheckout(null, 'Validation failed', {
      'shippingAddress.country': ['We do not ship to this country'],
    })

    expect(wrapper.get('[data-testid="checkout-submit-error"]').text()).toBe(
      'checkout.errors.shippingCountryUnavailable',
    )
  })

  it('keeps the customer on checkout with a reload error when loading the cart fails', async () => {
    const cartStore = useCartStore()
    cartStore.items = []
    cartStore.error = 'Network error'

    const { wrapper, router } = await mountCheckout()

    expect(router.currentRoute.value.name).toBe('checkout')
    expect(wrapper.get('[data-testid="checkout-cart-load-error"]').text()).toContain(
      'cart.loadError',
    )
  })

  it('locks the submit button while redirecting to Mollie to prevent double submits', async () => {
    const checkoutStore = useCheckoutStore()
    const submitCheckout = vi.spyOn(checkoutStore, 'submitCheckout').mockResolvedValue({
      orderId: 9,
      checkoutUrl: 'https://checkout.example/session',
    })
    const { wrapper } = await mountCheckout()
    const testWindow = Object.create(window) as Window
    Object.defineProperty(testWindow, 'location', {
      value: { href: '' },
      configurable: true,
    })
    vi.stubGlobal('window', testWindow)

    await wrapper.get('#termsAccepted').trigger('click')
    const submitButton = findSubmitButton(wrapper)
    await submitButton.trigger('click')
    await flushPromises()

    expect(submitButton.attributes('disabled')).toBeDefined()
    await submitButton.trigger('click')
    await flushPromises()
    expect(submitCheckout).toHaveBeenCalledTimes(1)
  })

  it('uses the localized generic error instead of leaking raw backend messages', async () => {
    const { wrapper } = await mountRefusedCheckout(null, 'Internal database failure')

    expect(wrapper.get('[data-testid="checkout-submit-error"]').text()).toBe(
      'checkout.errors.generic',
    )
    expect(wrapper.text()).not.toContain('Internal database failure')
  })

  it('renders a localized fallback when an item articleName is null', async () => {
    const cartStore = useCartStore()
    cartStore.items = [createCartItem({ id: 1, articleName: null, variantName: 'White' })]

    const { wrapper } = await mountCheckout()

    expect(wrapper.text()).toContain('cart.unknownArticle')
  })
})
