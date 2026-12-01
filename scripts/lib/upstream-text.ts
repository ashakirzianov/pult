// @effect-diagnostics nodeBuiltinImport:off - Build configuration renames modules before an Effect runtime exists.
/**
 * Upstream's text under a brand's names, renamed as a production build reads
 * it (monore `pult/decisions`, `upstream-text-renamed-at-build`): modules and
 * translation catalogs take the new names, and the hash a translation is
 * looked up by is taken of upstream's text, so the catalogs' keys stay theirs.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import type { Rolldown } from "vite-plus/pack";

import type { DesktopBrand } from "../../apps/desktop/src/app/DesktopBrand.ts";

const REPO_ROOT = NodePath.resolve(NodeURL.fileURLToPath(import.meta.url), "../../..");

/** Upstream's own modules and catalogs, by their path under the repository's root. */
const UPSTREAM_MODULE =
  /^(?:apps\/(?:desktop|web|server)|packages\/[^/]+)\/(?!.*\bnode_modules\/)/u;
const CATALOG = /\/i18n\/translations\/[^/]+\.json$/u;
const LIBRARY = /\/node_modules\/generaltranslation\/dist\//u;
/** The function every lookup hashes through, in the library's `id` module. */
const HASH_FUNCTION = /function hashString\((\w+)\) \{/gu;
/** The names a build replaces. German joins a compound with a hyphen: "T3-Code-App". */
export const NAME = /T3[ -]Code|T3 Connect/gu;

/** A piece of upstream's source, long enough to mean one thing, whose names stay. */
export interface KeptText {
  readonly text: string;
  readonly why: string;
}

export interface UpstreamText {
  readonly appName: string;
  readonly connectName: string;
  readonly kept: ReadonlyArray<KeptText>;
}

export type Catalog = Readonly<Record<string, string>>;

/** How `brand` renames upstream's text; `null` when it does not. */
export async function loadUpstreamText(
  brand: Pick<DesktopBrand, "baseName" | "upstreamText">,
): Promise<UpstreamText | null> {
  if (brand.upstreamText === undefined) return null;
  const loaded = (await import(
    NodeURL.pathToFileURL(NodePath.resolve(REPO_ROOT, brand.upstreamText.kept)).href
  )) as { readonly default: ReadonlyArray<KeptText> };
  return {
    appName: brand.baseName.production,
    connectName: brand.upstreamText.connectName,
    kept: loaded.default,
  };
}

const newName = (to: UpstreamText, name: string) =>
  name === "T3 Connect" ? to.connectName : to.appName;

const renameAll = (to: UpstreamText, text: string) =>
  text.replaceAll(NAME, (name) => newName(to, name));

/** The kept pieces and the names outside them, in the order `text` has them. */
const keptOrName = ({ kept }: UpstreamText) =>
  new RegExp(
    [...kept.map(({ text }) => text.replaceAll(/[\\^$.*+?()[\]{}|]/gu, "\\$&")), NAME.source].join(
      "|",
    ),
    "gu",
  );

/** Upstream's source or English text, renamed around its kept pieces. */
function renameText(to: UpstreamText, text: string): string {
  const kept = new Set(to.kept.map((piece) => piece.text));
  return text.replaceAll(keptOrName(to), (found) => (kept.has(found) ? found : newName(to, found)));
}

/** `text` under upstream's names again, as the patched `hashString` reads it. */
const restoreText = (to: UpstreamText, text: string) =>
  text.replaceAll(to.appName, "T3 Code").replaceAll(to.connectName, "T3 Connect");

/**
 * A translation of `english` under the names `english` takes. The kept pieces
 * are English, so a translation follows its English: all its names are
 * replaced, none is, or only the last is.
 */
function renameTranslation(to: UpstreamText, english: string, translation: string): string {
  const renamed = renameText(to, english);
  if (restoreText(to, renamed) !== english)
    throw new Error(
      `Upstream's English cannot be restored once it is renamed, so its translations would be lost: ${english}`,
    );
  if (renamed === renameAll(to, english)) return renameAll(to, translation);
  if (renamed === english) return translation;
  const renameLast = (text: string) => {
    const last = [...text.matchAll(NAME)].at(-1)?.index ?? text.length;
    return text.slice(0, last) + renameAll(to, text.slice(last));
  };
  if (renamed === renameLast(english)) return renameLast(translation);
  throw new Error(
    `A translation's names follow its English only when all, none or the last is replaced: ${english}`,
  );
}

export const renameCatalog = (to: UpstreamText, english: Catalog, catalog: Catalog): Catalog =>
  Object.fromEntries(
    Object.entries(catalog).map(([key, text]) => [key, renameTranslation(to, english[key]!, text)]),
  );

const readCatalog = (directory: string, file: string): Catalog =>
  JSON.parse(NodeFS.readFileSync(NodePath.join(directory, file), "utf8"));

/** The catalogs of `directory` but English, renamed as the build renames them. */
export const readRenamedCatalogs = (
  to: UpstreamText,
  directory: string,
): ReadonlyArray<Catalog> => {
  const english = readCatalog(directory, "en.json");
  return NodeFS.readdirSync(directory)
    .filter((file) => file !== "en.json")
    .map((file) => renameCatalog(to, english, readCatalog(directory, file)));
};

/**
 * Renames upstream's modules and catalogs, before any other plugin reads
 * them, and puts upstream's names back in what `hashString` hashes. One for
 * each bundle: it counts the functions it patched there.
 */
export function upstreamTextPlugin(to: UpstreamText): Rolldown.Plugin {
  const restore = [
    [to.appName, "T3 Code"],
    [to.connectName, "T3 Connect"],
  ]
    .map(([name, upstream]) => `.replaceAll(${JSON.stringify(name)}, ${JSON.stringify(upstream)})`)
    .join("");
  let bundlesLibrary = false;
  let patched = 0;
  return {
    name: "upstream-text",
    buildStart() {
      bundlesLibrary = false;
      patched = 0;
    },
    transform: {
      order: "pre",
      handler(code, id) {
        const file = id.replace(/\?.*$/u, "").replaceAll("\\", "/");
        if (LIBRARY.test(file)) {
          bundlesLibrary = true;
          const hash = code.replaceAll(HASH_FUNCTION, (found, text: string) => {
            patched += 1;
            return `${found}\n\t${text} = ${text}${restore};`;
          });
          return hash === code ? null : { code: hash, map: null };
        }
        if (!UPSTREAM_MODULE.test(NodePath.relative(REPO_ROOT, file).replaceAll("\\", "/")))
          return null;
        const renamed = CATALOG.test(file)
          ? JSON.stringify(
              renameCatalog(to, readCatalog(NodePath.dirname(file), "en.json"), JSON.parse(code)),
            )
          : renameText(to, code);
        return renamed === code ? null : { code: renamed, map: null };
      },
    },
    buildEnd(error) {
      if (error === undefined && bundlesLibrary && patched !== 1)
        throw new Error(
          `generaltranslation's hashString was found ${patched} times, not once: translations would be lost.`,
        );
    },
  };
}
