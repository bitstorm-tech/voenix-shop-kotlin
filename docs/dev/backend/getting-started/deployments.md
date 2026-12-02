# Deployments

Rolling out a new version takes the shop away for a moment, and after it the
files an open browser tab was built from are gone. This guide says what a
visitor meets at each point of a deployment, what the application does about
it, and what it deliberately leaves open. It covers both halves, because the
answer is split between them: the backend's shutdown and the frontend's
handling of a new build.

## What a deployment does

Production runs on Sliplane as one container with a volume at `/app/data`
([The full-stack image](full-stack-image.md)). Two facts follow:

- **The old container is stopped before the new one starts.** Sliplane switches
  without a gap only for a service without a volume; with one, it stops first so
  two containers never write the same files.
- **An overlap would be wrong anyway.** The production worker must run once per
  database: a second one could order a paid print job twice
  ([production package](../packages/production-package.md#composition)).

So every deployment has a gap in which nothing answers. On 2026-12-02 it was
12.7 seconds in two deployments, measured from the old container's `SIGTERM` to
the new one's `Voenix backend listening`. A change of a service setting in
Sliplane deploys again, with the same gap.

The new container starts fast (0.3 seconds from its first log line to
listening, with a migration). Where the other seconds go is not known yet: the
shutdown takes 70 ms on a development machine, and in production the old
container logged nothing after `Shutting down`. The shutdown now ends with a
`Shutdown complete` line that carries its two durations, so the next
deployment's log shows whether the process ends at once and the platform takes
the time, or the process is killed while it waits.

## What a visitor meets, and what answers it

| Moment | Without protection | What the application does |
| --- | --- | --- |
| An image generation is running when the container stops | The process ends, the spent Magic Coin is gone, the image never arrives | The shutdown ends the provider call, the coin is refunded, the visitor reads that the shop was updated and starts again (decision 5) |
| A page loads data during the gap | Every request fails, the page shows errors until it is reloaded by hand | Reads are repeated for 15 seconds; the page loads slower (decision 4) |
| A form is sent during the gap | The request fails | It still fails, because a write is never repeated; a toast says the shop cannot be reached right now (decision 4) |
| A new build is out while a tab is open | As a PWA, the page reloaded by itself, in the middle of the wizard or the editor | Nothing: the tab runs the build it loaded until the visitor reloads it (decision 1) |
| A tab that was open before opens a page it has not shown yet | The chunk of that page no longer exists; the click does nothing | The tab loaded the chunks of all visitor pages when it loaded (decision 2); a chunk that is missing anyway loads its page from the server (decision 3) |

What a visitor's work is: the uploaded photo, the generated designs, and the
editor drafts exist only in the memory of the tab until they are in the cart.
The cart, the session, and an order are on the server and survive anything
described here.

## Decisions

### 1. The shop is not a PWA

Until December 2026 the frontend registered a service worker
(`vite-plugin-pwa`). It kept a copy of the build and looked for a new one on
its own. A browser tab activated a found update at once: the code passed
`false` for "do not reload", the plugin ignored that argument, and a tab
reloaded by itself seconds after a deployment. A reload destroys the visitor's
work.

The worker is removed. A tab now runs the build it loaded until the visitor
reloads it, and nothing reloads it for them.

Given up with it: installing the shop on a home screen, a page that loads from
the worker's copy while the server is away, and the worker's image cache
(`/images` carries no cache header, so the browser asks again whether an image
changed). A tab that stays open for days runs its old frontend against the
current API.

Rejected:

- **Keep the worker and apply its update at a route change with nothing to
  lose.** Built first. Activating an update reloads every open tab of the shop,
  also one with unsaved work that the tab doing it cannot see, and the
  behaviour depends on the browser's service worker, the part browsers differ
  in most.
- **Keep the worker and never activate from a tab.** A waiting worker takes
  over only when every tab of the shop is closed, and a reload does not count
  as closing.

**The worker in browsers that already have it.** Every browser that visited the
shop still runs the old worker, and it answers page loads from its copy of an
old build. Deleting `sw.js` would leave those browsers on that build for good.
[`public/sw.js`](../../../../frontend/public/sw.js) replaces it with a worker
that unregisters itself and deletes the caches. It does not take over at once:
it waits until the last tab of the old build is closed, because until then that
tab gets its chunks from the old worker's cache. Such a browser shows the old
build for one more visit. The file can go once no browser can still hold the
old worker.

### 2. A tab loads the chunks of all visitor pages once it has loaded

Every page is a lazy chunk, and the way from the wizard to the editor crosses
two of them while the photo and the designs are only in memory. A deployment in
between would take the editor's chunk away.

[`router/newVersion.ts`](../../../../frontend/src/router/newVersion.ts) calls
the loader of every route outside `/admin` and `/supplier` after the window's
`load` event. The browser keeps a loaded module for the life of the page, so a
later route change does not ask the server. This is what the worker's copy of
the build did for a tab, with less data: the worker fetched every file of the
build, the admin area included.

It covers route chunks. No component of the shop loads a chunk of its own
today; one that does is outside this protection.

### 3. A chunk that is gone loads its page from the server

A tab whose chunks are not loaded yet (a deployment within the first seconds of
the visit, or a staff page) asks the server for a chunk of the previous build.
The backend answers `404` for a missing file under `/assets/` instead of the
index page, and the router answers the failed import by loading the target page
from the server.

This is the one path that can still cost a visitor their work, and it is taken
on purpose: the alternative is a link that does nothing. A page younger than ten
seconds is not reloaded, because its missing chunk is a broken build and the
reload would loop.

### 4. Reads are repeated through the gap, writes are not

[`lib/api.ts`](../../../../frontend/src/lib/api.ts) repeats a `GET` after 1, 2,
4, and 8 seconds while the server is unreachable: 15 seconds, more than the
measured gap. A write is not repeated, because it may have arrived; the visitor
is told that the shop cannot be reached and sends it again. The details are in
[How the frontend talks to the backend](../../frontend/frontend-api-conventions.md#when-the-server-is-unreachable).

### 5. A generation in flight is ended and refunded, not waited for

A generation waits up to four minutes for its provider. The shutdown aborts the
provider call through a signal
([generator package](../packages/generator-package.md#composition)); the refund
that follows any failed call runs, and the route answers `503` with
`Retry-After`.

Rejected: draining until the generation is done. With a stop-first deployment
the drain is downtime for everybody else, up to four minutes of it for one
image. The provider is still paid for the aborted call; the visitor is not
charged.

### 6. The gap itself stays

Removing it needs a deployment in which old and new run side by side: the files
of `/app/data` in object storage instead of a volume, and workers that are safe
with two instances. That is a larger change than everything above, and the
measures above are needed with it too, because a new build replaces the chunks
either way.

## Known limits

- **A page load during the gap** shows the proxy's error page. The application
  is not running and cannot answer it. That includes a customer returning from
  the payment provider in exactly those seconds; their payment is not lost, the
  provider's webhook is repeated.
- **The first seconds of a visit.** Until the chunks are loaded, decision 3 is
  the only protection.
- **A tab that stays open** runs its build until it is reloaded, also against
  an API that changed since. Nothing tells the tab about a new build.
- **A write in the gap fails.** See decision 4.

## Operating a deployment

- **Choose the moment.** Turn off automatic deployment of new commits in the
  Sliplane service settings and call the deploy hook when few visitors are in
  the shop. Nothing in the application does this.
- **Health check route.** Set it to `/api/ready` in the service settings.
  Sliplane's default is `/`.
- **`SLIPLANE_GRACE_PERIOD`.** Sliplane cancels a deployment whose container
  does not start within 60 seconds. The old container is already stopped by
  then, so raise the value before a deployment with a long migration.
- **Measure the gap** from the service's logs: the time between `Shutting down`
  and `Voenix backend listening`, and the durations on `Shutdown complete`.
  `sliplane logs <service> --since 30m` keeps a day of them.

## Tests

| File | Covers |
| --- | --- |
| [`shutdown.test.ts`](../../../../backend/src/platform/shutdown.test.ts) | The requests are interrupted before the server stops; the last log line |
| [`generator/routes.test.ts`](../../../../backend/src/modules/generator/routes.test.ts) | A shutdown during a generation: `503`, `Retry-After`, the coin back |
| [`composition.test.ts`](../../../../backend/src/composition.test.ts) | A missing asset is a `404` |
| [`newVersion.spec.ts`](../../../../frontend/src/router/__tests__/newVersion.spec.ts) | The visitor pages' chunks are loaded after `load`, the staff pages' are not; a missing chunk loads the page, but not on a fresh page |
| [`api.spec.ts`](../../../../frontend/src/lib/__tests__/api.spec.ts) | Reads repeated, writes not, the backend's own `502` left alone |

Two things were also run once in Chromium against real builds, with the server
replaced in between:

- **Decision 2.** A tab opened the wizard, the editor, the cart, and the login
  after the deployment, in the same document and without a missing chunk; the
  visitor's own reload landed on the new build.
- **The old worker.** A tab behind the worker of the last PWA build was not
  reloaded when the removing worker arrived and still opened a page of its
  build. After the tab was closed, the next visit ran the new build, with no
  worker and no cache left.

The reload from the server (decision 3) was run the same way before the worker
was removed; its code did not change.
