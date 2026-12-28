import { createFileRoute, redirect } from "@tanstack/react-router";

import { webBrand } from "../branding";
import { WrappedPage } from "../components/wrapped/WrappedPage";
import { markWrappedOpened } from "../state/wrappedNotice";

export const Route = createFileRoute("/wrapped")({
  // Pult: a brand can hide Wrapped.
  beforeLoad: () => {
    if (webBrand.hidesWrapped) throw redirect({ to: "/", replace: true });
  },
  onEnter: markWrappedOpened,
  component: WrappedPage,
});
