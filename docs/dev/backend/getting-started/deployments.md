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
| A tab that was open before notices the new build | The page reloads by itself, in the middle of the wizard or the editor | The update waits for a route change with nothing to lose (decision 1) |
| A tab that was open before opens a page it has not loaded yet | The chunk of that page no longer exists; the click does nothing | The chunk comes from the service worker's copy of the old build (decision 2), or the page is loaded from the server (decision 3) |

What a visitor's work is: the uploaded photo, the generated designs, and the
editor drafts exist only in the memory of the tab until they are in the cart.
The cart, the session, and an order are on the server and survive anything
described here.

## Decisions

### 1. A tab moves to a new build at a route change with nothing to lose

The service worker finds a new build on its own (on focus, hourly, when the
browser comes back online). Activating it removes the previous build's files
from the worker's cache, so the page has to reload with it, and a reload
destroys the visitor's work.

Until this change a browser tab activated the update at once. The code passed
`false` for "do not reload", but the installed `vite-plugin-pwa` ignores that
argument and reloads whenever the new worker takes over. In a browser this was
a tab that reloaded by itself seconds after a deployment.

Now [`pwa.ts`](../../../../frontend/src/pwa.ts) only remembers the update. The
worker stays waiting, which changes nothing: the tab keeps running the build it
loaded, with that build's files.
[`router/newVersion.ts`](../../../../frontend/src/router/newVersion.ts) applies
the update after a route change when the wizard holds no photo, no design was
generated, and the editor has no draft. The page the visitor just opened then
reloads on the new build.

Rejected:

- **Reload at once.** The behaviour above.
- **Never activate from a tab.** A waiting worker takes over only when every tab
  of the shop is closed, and a reload does not count as closing. A phone that
  keeps its tabs would run an old frontend against a changing API for weeks.
- **Ask the visitor.** The installed app still does, with its banner. In a
  browser tab a visitor who is not working on anything has no reason to be
  asked, and one who is cannot be helped by the question.

### 2. The service worker claims the page of a first visit

`clientsClaim: true` in
[`vite.config.ts`](../../../../frontend/vite.config.ts). A first visit loads
the page before any worker exists, and without the claim that page stays
outside the worker until its next full load. Most visitors are first visitors.
Claimed, the page gets its lazy chunks from the worker's cache a few seconds
after it loaded, and a deployment during the visit cannot take them away.

### 3. A chunk that is gone loads its page from the server

A tab without the worker (a browser without one, or a deployment within the
first seconds of a first visit) asks the server for a chunk of the previous
build. The backend answers `404` for a missing file under `/assets/` instead of
the index page, and the router answers the failed import by loading the target
page from the server.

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

- **A page load during the gap without the service worker** shows the proxy's
  error page. The application is not running and cannot answer it. That
  includes a customer returning from the payment provider in exactly those
  seconds; their payment is not lost, the provider's webhook is repeated.
- **Several tabs.** Activating the update reloads every open tab of the shop,
  also one with unsaved work that the tab doing it cannot see. It takes a
  deployment during the visit, a second tab, and a route change there.
- **The first seconds of a first visit.** Until the worker has filled its
  cache, decision 3 is the only protection.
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
| [`pwa.spec.ts`](../../../../frontend/src/__tests__/pwa.spec.ts) | A browser tab defers the update and reloads once it is applied |
| [`newVersion.spec.ts`](../../../../frontend/src/router/__tests__/newVersion.spec.ts) | The update waits for unsaved work; a missing chunk loads the page, but not on a fresh page |
| [`api.spec.ts`](../../../../frontend/src/lib/__tests__/api.spec.ts) | Reads repeated, writes not, the backend's own `502` left alone |

The two paths of decisions 1 to 3 were also run once in Chromium against two
real builds, with the server replaced in between: a tab behind the worker kept
its page, opened a page whose chunk only the old build had, and reloaded there
on the new build; a tab without the worker got the `404` and loaded the page
from the server.
