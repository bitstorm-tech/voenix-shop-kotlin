import type { Router } from 'vue-router'
import { usePwaUpdateStore } from '@/stores/shared/pwaUpdate'
import { useEditorStore } from '@/stores/shop/editor'
import { useImageGenerationStore } from '@/stores/shop/imageGeneration'
import { useWizardStore } from '@/stores/shop/wizard'

/** How browsers and Vite word a lazy chunk that could not be loaded. */
const CHUNK_LOAD_ERROR =
  /dynamically imported module|Importing a module script failed|Unable to preload CSS/i

/** A page younger than this did not outlive a deployment: its missing chunk is a broken build. */
const STALE_PAGE_AGE_MS = 10_000

/**
 * What a full page load destroys: the visitor's photo, the generated designs (each paid with a
 * Magic Coin), and the editor drafts exist only in memory until they are in the cart.
 */
function hasUnsavedWork(): boolean {
  return (
    useWizardStore().hasUploadedImage ||
    useImageGenerationStore().hasImages ||
    useEditorStore().drafts.length > 0
  )
}

/**
 * Moves an open tab to a new build without taking the page away from its visitor. A deployment
 * replaces the content-hashed chunks, and a tab loaded before it still names the old ones.
 *
 * - A tab behind the service worker keeps working: its chunks come from the precache of the build
 *   it loaded. The update the worker found waits (pwa.ts) and is applied here, after a route
 *   change that leaves no unsaved work behind. It reloads the page the visitor just opened.
 * - A tab without the worker (unsupported, or the deployment came before the precache was filled)
 *   fails to load the chunk of its next page. That page is then loaded from the server instead,
 *   which is the only way forward, even with unsaved work.
 *
 * shortcut: activating the update reloads every open tab of the shop, also one with unsaved work
 * that another tab cannot see; ask the other tabs first once that is reported.
 */
export function handleNewVersions(router: Router): void {
  router.afterEach((_to, _from, failure) => {
    if (failure === undefined && !hasUnsavedWork()) usePwaUpdateStore().applyDeferredUpdate()
  })
  router.onError((error, to) => {
    if (!(error instanceof Error) || !CHUNK_LOAD_ERROR.test(error.message)) return
    // No reload loop: the fresh page of a reload is young, so its failure is not answered again.
    if (performance.now() < STALE_PAGE_AGE_MS) return
    window.location.assign(to.fullPath)
  })
}
