/**
 * `node desktop/scripts/scan-names.ts <directory>` in `apps/pult`: fails on a
 * T3 name in any file of a branded build that is neither a kept text
 * (`src/keptTexts.ts`) nor a translation the build left a name in, and on a
 * kept text no file has (`pult/decisions`, `upstream-text-renamed-at-build`).
 * It skips no file, and follows no link. Packaging leaves out `apps/desktop/dist-electron`'s source
 * maps, which hold upstream's sources, so scan a copy without them.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { loadDesktopBrand } from "../../../../scripts/lib/desktop-brand.ts";
import {
  loadUpstreamText,
  NAME,
  readRenamedCatalogs,
} from "../../../../scripts/lib/upstream-text.ts";

const T3_NAME = /T3[ -]Code|T3[ -]Connect|T3 Tools|t3\.codes/gu;
const CATALOGS = NodePath.resolve(import.meta.dirname, "../../../desktop/src/i18n/translations");

const [directory] = process.argv.slice(2);
if (directory === undefined) throw new Error("Name the directory to scan.");
const upstreamText = await loadUpstreamText(
  await loadDesktopBrand({ T3CODE_DESKTOP_BRAND: "apps/pult/desktop/src/brand.ts" }),
);
if (upstreamText === null) throw new Error("Pult's brand does not rename upstream's text.");

const translations = readRenamedCatalogs(upstreamText, CATALOGS)
  .flatMap((catalog) => Object.values(catalog))
  .filter((text) => text.search(NAME) !== -1)
  // As the bundle's string literals have them.
  .map((text) => JSON.stringify(text).slice(1, -1));
const uses = new Map(upstreamText.kept.map(({ text }) => [text, 0]));

const files = NodeFS.readdirSync(directory, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile())
  .map((entry) => NodePath.join(entry.parentPath, entry.name));
let found = 0;
for (const file of files) {
  let content = NodeFS.readFileSync(file, "utf8");
  for (const translation of translations)
    content = content.replaceAll(translation, translation.replaceAll(NAME, "\0"));
  for (const [text, count] of uses) {
    const pieces = content.split(text);
    uses.set(text, count + pieces.length - 1);
    content = pieces.join("\0");
  }
  for (const { index } of content.matchAll(T3_NAME)) {
    found += 1;
    const around = content.slice(Math.max(0, index - 60), index + 60).replaceAll(/\s+/gu, " ");
    console.error(`${NodePath.relative(directory, file)}: ${around}`);
  }
}

for (const { text, why } of upstreamText.kept) console.log(`${uses.get(text)} × ${text} (${why})`);
const unused = [...uses].filter(([, count]) => count === 0).map(([text]) => text);
for (const text of unused) console.error(`kept, but in no file: ${text}`);
console.log(`${files.length} files, ${found} names not kept, ${unused.length} kept texts unused`);
if (found > 0 || unused.length > 0) process.exitCode = 1;
