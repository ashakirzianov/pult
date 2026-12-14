/**
 * `node desktop/scripts/scan-names.ts <path>...` in `apps/pult`, which
 * `pnpm desktop:package` runs last on the app it built: fails on a T3 name in
 * any file of a branded build that is neither a kept text (`src/keptTexts.ts`)
 * nor a translation the build left a name in, and on a kept text no file has
 * (`pult/decisions`, `upstream-text-renamed-at-build`). A path is a folder or
 * a zip of one. It reads every file, an asar archive's too, and follows no
 * link; it skips only V8's cache of the server, made from bundles it reads.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { asarFiles } from "../../../../scripts/lib/asar-files.ts";
import { loadDesktopBrand } from "../../../../scripts/lib/desktop-brand.ts";
import {
  anyFormOf,
  catalogText,
  loadUpstreamText,
  NAME,
  readRenamedCatalogs,
} from "../../../../scripts/lib/upstream-text.ts";

const T3_NAME = /T3(?:\s+|-)(?:Code|Connect|Tools)|t3\.codes/gu;
const COMPILE_CACHE = /\/Contents\/Resources\/server-compile-cache\//u;

const targets = process.argv.slice(2);
if (targets.length === 0) throw new Error("Name the folders or zips to scan.");
const upstreamText = await loadUpstreamText(
  await loadDesktopBrand({ T3CODE_DESKTOP_BRAND: "apps/pult/desktop/src/brand.ts" }),
);
if (upstreamText === null) throw new Error("Pult's brand does not rename upstream's text.");

const translations = ["desktop", "web"]
  .flatMap((app) =>
    readRenamedCatalogs(
      upstreamText,
      NodePath.resolve(import.meta.dirname, `../../../${app}/src/i18n/translations`),
    ),
  )
  .flatMap((catalog) => Object.values(catalog))
  .filter((text) => catalogText(text).search(NAME) !== -1)
  // As a bundle has them: JSX's parts are objects, whose keys it does not quote, and a bundle not
  // minified spaces the parts out, which any white space in the pattern matches, or none.
  .map((text) =>
    anyFormOf(
      typeof text === "string"
        ? text
        : JSON.stringify(text, null, 1).replaceAll(/"(\w+)":/gu, "$1:"),
    ),
  );
const translation = new RegExp(translations.join("|"), "gu");
const kept = upstreamText.kept.map(({ text, built = text, why }) => ({
  text: built,
  why,
  pattern: new RegExp(anyFormOf(built), "gu"),
}));

let failed = false;
for (const target of targets) {
  if (!target.endsWith(".zip")) {
    failed = !scan(target) || failed;
    continue;
  }
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "pult-scan-"));
  try {
    NodeChildProcess.execFileSync("/usr/bin/ditto", ["-x", "-k", target, directory]);
    failed = !scan(directory) || failed;
  } finally {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
}
if (failed) process.exitCode = 1;

function* filesOf(directory: string): Generator<{ path: string; read: () => Buffer }> {
  for (const entry of NodeFS.readdirSync(directory, { recursive: true, withFileTypes: true })) {
    const file = NodePath.join(entry.parentPath, entry.name);
    if (!entry.isFile() || COMPILE_CACHE.test(file)) continue;
    const path = NodePath.relative(directory, file);
    if (!file.endsWith(".asar")) yield { path, read: () => NodeFS.readFileSync(file) };
    else for (const inner of asarFiles(file)) yield { ...inner, path: `${path}/${inner.path}` };
  }
}

function scan(directory: string): boolean {
  const places = new Map(kept.map(({ text }) => [text, new Set<string>()]));
  let files = 0;
  let found = 0;
  for (const { path, read } of filesOf(directory)) {
    files += 1;
    const bytes = read();
    // Each name has one of these, and each kept text a name.
    if (!bytes.includes("T3") && !bytes.includes("t3.codes")) continue;
    let content = bytes.toString("utf8");
    if (content.search(T3_NAME) === -1) continue;
    content = content.replaceAll(translation, (text) => text.replaceAll(NAME, "\0"));
    for (const { text, pattern } of kept)
      content = content.replaceAll(pattern, () => {
        places.get(text)!.add(path);
        return "\0";
      });
    for (const { index } of content.matchAll(T3_NAME)) {
      found += 1;
      const around = content.slice(Math.max(0, index - 60), index + 60).replaceAll(/\s+/gu, " ");
      console.error(`${path}: ${around}`);
    }
  }

  let unused = 0;
  for (const { text, why } of kept) {
    const paths = [...places.get(text)!];
    if (paths.length > 0) {
      console.log(`kept: ${text} (${why})\n  ${paths.join("\n  ")}`);
      continue;
    }
    unused += 1;
    console.error(`kept, but in no file: ${text}`);
  }
  console.log(`${directory}: ${files} files, ${found} names not kept, ${unused} kept texts unused`);
  return found === 0 && unused === 0;
}
