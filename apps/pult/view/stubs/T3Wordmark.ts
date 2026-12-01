// Stands in for `apps/web`'s `src/components/T3Wordmark.tsx` (`../../stubs.ts`):
// Pult's P, the paths of `assets/pult/mark.svg`, inline to take the row's colour.
import { createElement } from "react";

import type * as Upstream from "~/components/T3Wordmark";

export const T3Wordmark: typeof Upstream.T3Wordmark = (props) =>
  createElement(
    "svg",
    { ...props, viewBox: "122 120 264 264", xmlns: "http://www.w3.org/2000/svg" },
    createElement("path", {
      d: "M143 318 194 126H288C308.4 126 324.6 136.7 331.8 154.2L357.8 218.2C360.5 224.5 362 231.9 362 240 362 278 326 316 284 316L248 318 232 382H169Z",
      fill: "currentColor",
      opacity: ".5",
    }),
    createElement("path", {
      d: "M194 126H288C316 126 336 146 336 176 336 214 300 252 258 252L222 254 206 318H143Z",
      fill: "currentColor",
    }),
  );
