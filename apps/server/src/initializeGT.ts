// Pult: GT for the server process. Shared copy (`@t3tools/shared/*Copy`) resolves through GT's
// `mSource` by default, which throws until GT is set up; each client starts GT itself, and the
// tests through `packages/shared/src/testing/i18n.ts`. The server stays English
// (docs/internals/14_i18n.md): English is the source text, so it chooses no locale and loads nothing.
import { initializeGT } from "gt-i18n";

// GT is set up before the promise returns, which matters since this graph may not await at its
// top (`binMain.ts`).
void initializeGT({ defaultLocale: "en" });
