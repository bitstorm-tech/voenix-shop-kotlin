import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { createMemoryHistory, createRouter, type Router } from 'vue-router'
import { handleNewVersions } from '../newVersion'
import { usePwaUpdateStore } from '@/stores/shared/pwaUpdate'
import { useWizardStore } from '@/stores/shop/wizard'

const Page = { render: () => null }

function routerWith(lazyPage: () => Promise<typeof Page>): Router {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', component: Page },
      { path: '/faq', component: Page },
      { path: '/editor', component: lazyPage },
    ],
  })
  handleNewVersions(router)
  return router
}

describe('handleNewVersions', () => {
  const assign = vi.fn()

  beforeEach(() => {
    setActivePinia(createPinia())
    assign.mockReset()
    vi.stubGlobal('location', { ...window.location, assign })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('applies a deferred update after a route change with nothing to lose', async () => {
    const update = vi.fn()
    const router = routerWith(() => Promise.resolve(Page))
    await router.push('/')
    usePwaUpdateStore().deferUpdate(update)

    await router.push('/faq')

    expect(update).toHaveBeenCalledTimes(1)
  })

  it('keeps the update waiting while the visitor has unsaved work', async () => {
    const update = vi.fn()
    const router = routerWith(() => Promise.resolve(Page))
    await router.push('/')
    usePwaUpdateStore().deferUpdate(update)
    vi.stubGlobal('URL', { createObjectURL: () => 'blob:photo', revokeObjectURL: () => undefined })
    const wizard = useWizardStore()
    wizard.setImage(new File(['photo'], 'photo.png', { type: 'image/png' }))

    await router.push('/faq')
    expect(update).not.toHaveBeenCalled()

    wizard.resetWizard()
    await router.push('/')
    expect(update).toHaveBeenCalledTimes(1)
  })

  it('loads a page from the server when its chunk is gone, but only on a stale page', async () => {
    const missingChunk = () =>
      Promise.reject(
        new TypeError('Failed to fetch dynamically imported module: /assets/Editor-old.js'),
      )
    const router = routerWith(missingChunk)
    await router.push('/')
    const pageAge = vi.spyOn(performance, 'now')

    // A page that was only just loaded: the build is broken, and a reload would loop.
    pageAge.mockReturnValue(2000)
    await router.push('/editor?draft=1').catch(() => undefined)
    expect(assign).not.toHaveBeenCalled()

    pageAge.mockReturnValue(60_000)
    await router.push('/editor?draft=1').catch(() => undefined)
    expect(assign).toHaveBeenCalledWith('/editor?draft=1')
  })

  it('leaves any other navigation error alone', async () => {
    const router = routerWith(() => Promise.reject(new Error('boom')))
    await router.push('/')
    vi.spyOn(performance, 'now').mockReturnValue(60_000)

    await router.push('/editor').catch(() => undefined)

    expect(assign).not.toHaveBeenCalled()
  })
})
