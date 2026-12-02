import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMemoryHistory, createRouter, type Router } from 'vue-router'
import { handleNewVersions } from '../newVersion'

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
    assign.mockReset()
    vi.stubGlobal('location', { ...window.location, assign })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('loads the chunks of the visitor pages once the page has loaded, not those of staff pages', () => {
    const visitorPage = vi.fn(() => Promise.resolve(Page))
    const goneChunk = vi.fn(() => Promise.reject(new TypeError('Failed to fetch')))
    const staffPage = vi.fn(() => Promise.resolve(Page))
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', component: Page },
        { path: '/editor', component: visitorPage },
        { path: '/cart', component: goneChunk },
        { path: '/admin', component: Page, children: [{ path: 'orders', component: staffPage }] },
        { path: '/supplier', component: staffPage },
      ],
    })
    handleNewVersions(router)
    expect(visitorPage).not.toHaveBeenCalled()

    window.dispatchEvent(new Event('load'))

    expect(visitorPage).toHaveBeenCalledTimes(1)
    expect(goneChunk).toHaveBeenCalledTimes(1)
    expect(staffPage).not.toHaveBeenCalled()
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
