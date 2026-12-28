// Stands in for `apps/web`'s `src/branding.ts` (`../../stubs.ts`): upstream's without a brand,
// but for Wrapped, which Pult hides: the composer lists `/wrapped`, whose page the view lacks.
import * as Upstream from "~/branding";

export * from "~/branding";
export const webBrand: typeof Upstream.webBrand = { ...Upstream.webBrand, hidesWrapped: true };
