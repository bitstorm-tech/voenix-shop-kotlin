import type { Router } from 'vue-router'

/** How browsers and Vite word a lazy chunk that could not be loaded. */
const CHUNK_LOAD_ERROR =
  /dynamically imported module|Importing a module script failed|Unable to preload CSS/i

/** A page younger than this did not outlive a deployment: its missing chunk is a broken build. */
const STALE_PAGE_AGE_MS = 10_000

/** Pages only staff open; their chunks are not worth a visitor's bandwidth. */
const STAFF_PAGE = /^\/(admin|supplier)(\/|$)/

/**
 * Loads the chunk of every page a visitor can open, so the tab holds them in memory. What a full
 * page load destroys (the photo, the generated designs, the editor drafts) lives in the same
 * memory, and the way from the wizard to the editor crosses two chunks.
 */
function loadVisitorPages(router: Router): void {
  for (const route of router.getRoutes()) {
    const page = route.components?.default
    // A lazy page is its loader; every other page of this app is a component object.
    if (typeof page !== 'function') continue
    if (STAFF_PAGE.test(route.path)) continue
    // A chunk that fails here is asked for again when its page is opened.
    void (page as () => Promise<unknown>)().catch(() => undefined)
  }
}

/**
 * Keeps an open tab working across a deployment, which replaces the content-hashed chunks while
 * the tab still names the old ones.
 *
 * - Once the page has loaded, the tab loads the chunks of all visitor pages. From then on it runs
 *   the build it loaded until the visitor reloads it; nothing reloads it for them.
 * - A chunk that is missing anyway (the deployment came within the first seconds, or the page is
 *   a staff page) loads its page from the server instead, which is the only way forward, even
 *   with unsaved work.
 */
export function handleNewVersions(router: Router): void {
  window.addEventListener(
    'load',
    () => {
      loadVisitorPages(router)
    },
    { once: true },
  )
  router.onError((error, to) => {
    if (!(error instanceof Error) || !CHUNK_LOAD_ERROR.test(error.message)) return
    // No reload loop: the fresh page of a reload is young, so its failure is not answered again.
    if (performance.now() < STALE_PAGE_AGE_MS) return
    window.location.assign(to.fullPath)
  })
}
