// The thread routes the view navigates between, in place of the fork's router
// (`apps/web/src/routes/`): the pane's app (`ThreadView.tsx`) brings its root,
// with the providers and its own rules, and its landing page.
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  useParams,
} from "@tanstack/react-router";
import type { ReactNode } from "react";

import { ThreadRouteView } from "~/components/ThreadRouteView";
import { resolveThreadRouteTarget } from "~/threadRoutes";

function ThreadLayout() {
  // Both thread routes render here, as upstream's `_chat` layout does, so a
  // draft's promotion keeps one ChatView mounted across the route swap.
  const target = useParams({ strict: false, select: resolveThreadRouteTarget });
  return target ? <ThreadRouteView target={target} /> : <Outlet />;
}

/** The search parameters the thread view sets on those pages, which the app never reads. */
type ElsewhereSearch = Readonly<Record<string, unknown>>;

const anySearch = (search: Record<string, unknown>): ElsewhereSearch => search;

/** Where a view rests while no element mounts it: a route that renders nothing, the thread layout unmounted. */
export const RESTING_PATH = "/resting";

/** A router over the thread routes, in memory, starting at `initialPath`. */
export function makeThreadRouter(input: {
  readonly root: () => ReactNode;
  readonly landing: () => ReactNode;
  readonly initialPath: string;
}) {
  const rootRoute = createRootRoute({ component: input.root, notFoundComponent: () => null });
  const threadLayout = createRoute({
    getParentRoute: () => rootRoute,
    id: "_chat",
    component: ThreadLayout,
  });
  const landingRoute = createRoute({
    getParentRoute: () => threadLayout,
    path: "/",
    component: input.landing,
  });
  const threadRoute = createRoute({
    getParentRoute: () => threadLayout,
    path: "$environmentId/$threadId",
    component: () => null,
  });
  const draftRoute = createRoute({
    getParentRoute: () => threadLayout,
    path: "draft/$draftId",
    component: () => null,
  });

  const restingRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: RESTING_PATH,
    component: () => null,
  });

  // The fork's pages the thread view links to, so its links land somewhere; the
  // app sends the view back from them. The links typecheck against apps/web's
  // router, which registers itself with the router's types.
  const pullRequestsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "pull-requests",
    validateSearch: anySearch,
  });
  const projectRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "projects/$projectKey",
  });
  // Without it the router takes a linked thread's path for a thread of an environment "linked".
  const linkedThreadRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId",
    validateSearch: anySearch,
  });
  // `voice` is where the mic's first press goes to set up dictation (`useEnvironmentSpeechInput.ts`):
  // without it the router takes `/settings/voice` for a thread "voice" of an environment "settings".
  const settingsRoutes = (
    ["connections", "providers", "scheduled-tasks", "source-control", "voice"] as const
  ).map((page) =>
    createRoute({
      getParentRoute: () => rootRoute,
      path: `settings/${page}`,
      validateSearch: anySearch,
    }),
  );

  const routeTree = rootRoute.addChildren([
    threadLayout.addChildren([landingRoute, threadRoute, draftRoute]),
    restingRoute,
    pullRequestsRoute,
    projectRoute,
    linkedThreadRoute,
    ...settingsRoutes,
  ]);
  return createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [input.initialPath] }),
  });
}
