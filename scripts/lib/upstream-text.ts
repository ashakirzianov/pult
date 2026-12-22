// oxlint-disable effecttsgo/node-builtin-import -- Build configuration renames modules before an Effect runtime exists.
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
/**
 * The names a build replaces. German joins a compound with a hyphen: "T3-Code-App". JSX may break
 * a line inside one, which its text has as a space.
 */
export const NAME = /T3(?:\s+|-)(?:Code|Connect)/gu;

/** A piece of upstream's source, long enough to mean one thing, whose names stay. */
export interface KeptText {
  /** Any quote mark stands for any other, and white space for any or none: a build rewrites both. */
  readonly text: string;
  /** The piece as catalogs and builds have it, when they split the source's JSX at a variable. */
  readonly built?: string;
  readonly why: string;
}

export interface UpstreamText {
  readonly appName: string;
  readonly connectName: string;
  /** What replaces each of these whole addresses. */
  readonly addresses: Readonly<Record<string, string>>;
  readonly kept: ReadonlyArray<KeptText>;
}

/** Each text by its key: a string, or JSX's parts. */
export type Catalog = Readonly<Record<string, unknown>>;

/** How `brand` renames upstream's text; `null` when it does not. */
export async function loadUpstreamText(
  brand: Pick<DesktopBrand, "baseName" | "packageMetadata" | "releases" | "upstreamText">,
): Promise<UpstreamText | null> {
  if (brand.upstreamText === undefined) return null;
  if (brand.packageMetadata === null)
    throw new Error("A brand that renames upstream's text needs a homepage to link to.");
  const loaded = (await import(
    NodeURL.pathToFileURL(NodePath.resolve(REPO_ROOT, brand.upstreamText.kept)).href
  )) as { readonly default: ReadonlyArray<KeptText> };
  return {
    appName: brand.baseName.production,
    connectName: brand.upstreamText.connectName,
    addresses: {
      "https://t3.codes/download": brand.releases.page,
      "https://t3.codes/privacy-policy": brand.packageMetadata.homepage,
    },
    kept: loaded.default,
  };
}

function newName(to: UpstreamText, name: string): string {
  const renamed = name.endsWith("Connect") ? to.connectName : to.appName;
  return name.includes("-") ? renamed.replaceAll(" ", "-") : renamed;
}

const renameAll = (to: UpstreamText, text: string) =>
  text.replaceAll(NAME, (name) => newName(to, name));

/** What follows a word or an address that ends there. */
const WHOLE = "(?![\\w/-]|\\.\\w)";

const escaped = (text: string) => text.replaceAll(/[\\^$.*+?()[\]{}|]/gu, "\\$&");

/**
 * A pattern for `text` with any quote marks and white space, as source, a catalog or a build has
 * it, and only whole: not the start of a longer word or address.
 */
export const anyFormOf = (text: string): string =>
  `${text
    .split(/(\s+|["'`])/u)
    .map((part) =>
      /^\s/u.test(part) ? "(?:\\s|\\\\n)*" : /^["'`]$/u.test(part) ? "\\\\?[\"'`]" : escaped(part),
    )
    .join("")}${/\w$/u.test(text) ? WHOLE : ""}`;

/**
 * Upstream's source or English text, renamed around its kept pieces: what the plugin does to a
 * module, and what a build does to a file it embeds as text, which no plugin reads.
 */
export function renameText(to: UpstreamText, text: string): string {
  const kept = to.kept.flatMap(({ text, built }) => (built === undefined ? [text] : [text, built]));
  const pattern = new RegExp(
    `(${kept.map(anyFormOf).join("|")})|(${Object.keys(to.addresses).map(anyFormOf).join("|")})|${NAME.source}`,
    "gu",
  );
  return text.replaceAll(
    pattern,
    (found, piece: string | undefined, address: string | undefined) =>
      piece ?? (address === undefined ? newName(to, found) : to.addresses[address]!),
  );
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

/** A catalog's text, JSX's as the JSON of its parts, which its key hashes too. */
export const catalogText = (text: unknown): string =>
  typeof text === "string" ? text : JSON.stringify(text);

export const renameCatalog = (to: UpstreamText, english: Catalog, catalog: Catalog): Catalog =>
  Object.fromEntries(
    Object.entries(catalog).map(([key, text]) => {
      const renamed = renameTranslation(to, catalogText(english[key]), catalogText(text));
      return [key, typeof text === "string" ? renamed : JSON.parse(renamed)];
    }),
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
export function upstreamTextPlugin(to: UpstreamText) {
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
  } satisfies Rolldown.Plugin;
}
