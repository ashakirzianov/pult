// @effect-diagnostics nodeBuiltinImport:off - Bundles upstream's modules with the build's plugin.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { assert, describe, it } from "@effect/vitest";
import { Rolldown } from "vite-plus/pack";
import { afterAll, beforeAll } from "vite-plus/test";

import gtConfig from "../../apps/desktop/gt.config.json" with { type: "json" };
import { loadDesktopBrand } from "./desktop-brand.ts";
import { isDesktopRuntimeExternalDependency } from "./desktop-external-packages.ts";
import { loadUpstreamText, renameCatalog, upstreamTextPlugin } from "./upstream-text.ts";

const DESKTOP = NodePath.resolve(import.meta.dirname, "../../apps/desktop");

const pult = (await loadUpstreamText(
  await loadDesktopBrand({ T3CODE_DESKTOP_BRAND: "apps/pult/desktop/src/brand.ts" }),
))!;

/** Bundles `modules`, the first the entry, as a branded build does; any other module is read from disk. */
const bundle = async (modules: Readonly<Record<string, string>>) => {
  const build = await Rolldown.rolldown({
    input: Object.keys(modules)[0]!,
    platform: "node",
    logLevel: "silent",
    // The app's native packages, which nothing the tests call uses.
    external: isDesktopRuntimeExternalDependency,
    treeshake: { moduleSideEffects: "no-external" },
    plugins: [
      {
        name: "modules",
        resolveId: (id) => (id in modules ? id : null),
        load: (id) => modules[id] ?? null,
      },
      upstreamTextPlugin(pult),
    ],
  });
  try {
    const { output } = await build.generate({ format: "esm", codeSplitting: false });
    return output[0].code;
  } finally {
    await build.close();
  }
};

interface Desktop {
  readonly text: (locale: string, variables: Readonly<Record<string, string>>) => Promise<string>;
  readonly homeOwned: (
    locale: string,
    owner: Readonly<Record<string, unknown>> | null,
  ) => Promise<string>;
}

describe("upstream's text in a Pult build", () => {
  let directory: string;
  let desktop: Desktop;

  beforeAll(async () => {
    // The desktop's real messages and catalogs, with no Electron beneath them.
    const code = await bundle({
      [NodePath.join(DESKTOP, "src/upstreamText.entry.ts")]: `
        import * as Effect from "effect/Effect";
        import * as Option from "effect/Option";
        import { msg } from "gt-i18n";
        import { homeOwnedMessage } from "./backend/DesktopHomeOwner.ts";
        import * as ElectronApp from "./electron/ElectronApp.ts";
        import { applyLanguage, m } from "./i18n/messages.ts";
        const useLanguage = (locale) =>
          Effect.runPromise(
            applyLanguage(locale).pipe(
              Effect.provideService(ElectronApp.ElectronApp, {
                preferredSystemLanguages: Effect.succeed([locale]),
              }),
            ),
          );
        export const text = async (locale, variables) => {
          await useLanguage(locale);
          return m(
            msg("Version {version}. T3 Code tries again in the background. Logs: {logDir}"),
            variables,
          );
        };
        export const homeOwned = async (locale, owner) => {
          await useLanguage(locale);
          return homeOwnedMessage(Option.fromNullishOr(owner));
        };
      `,
      electron: "export default {};",
    });
    directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "upstream-text-"));
    const file = NodePath.join(directory, "desktop.mjs");
    NodeFS.writeFileSync(file, code);
    desktop = (await import(NodeURL.pathToFileURL(file).href)) as Desktop;
  });

  afterAll(() => NodeFS.rmSync(directory, { recursive: true, force: true }));

  it("keeps the translation and the variables of a renamed text", async () => {
    assert.equal(
      await desktop.text("de", { version: "1.2.3", logDir: "/T3 Code/logs" }),
      "Version 1.2.3. Pult versucht es im Hintergrund erneut. Logs: /T3 Code/logs",
    );
  });

  it("renames only the app to reopen when another server owns the home", async () => {
    // How many other apps and servers each message names.
    const cases = [
      { owner: null, others: 1 },
      ...[true, false].flatMap((serviceManaged) =>
        [{ serverVersion: "1.2.3" }, {}].map((version) => ({
          owner: { pid: 1, port: 3790, serviceManaged, ...version },
          others: serviceManaged ? 1 : 2,
        })),
      ),
    ];
    const english = new Set<string>();
    for (const locale of ["en", ...gtConfig.locales]) {
      for (const { owner, others } of cases) {
        const text = await desktop.homeOwned(locale, owner);
        // Each language's is its own, so none fell back to English.
        if (locale === "en") english.add(text);
        else assert.isFalse(english.has(text), `${locale}: ${text}`);
        // "Reopen <app>" follows the last command; the servers and apps before it keep their name.
        assert.equal(text.split("Pult").length, 2, `${locale}: ${text}`);
        assert.isAbove(text.indexOf("Pult"), text.lastIndexOf("`"), `${locale}: ${text}`);
        assert.lengthOf(text.match(/T3[ -]Code/gu) ?? [], others, `${locale}: ${text}`);
      }
    }
  });
});

describe("a build that would lose a translation fails", () => {
  const LIBRARY = "/node_modules/generaltranslation/dist/id-x.mjs";
  const hash = (name: string) => `export function ${name}(string) {\n\treturn string;\n}\n`;

  it.each([
    ["without the library's hashString", hash("hashText"), 0],
    [
      "with two of them",
      `${hash("hashString")}{ ${hash("hashString").replace("export ", "")} }`,
      2,
    ],
  ])("%s", async (_, code, count) => {
    const failure = await bundle({ [LIBRARY]: code }).catch(String);
    assert.include(failure, `hashString was found ${count} times`);
  });

  it("when upstream's English already has a new name", () => {
    for (const text of ["Open Pult", "Hosted Connect is off"])
      assert.throws(() => renameCatalog(pult, { key: text }, { key: text }), /cannot be restored/u);
  });

  it("when the names its English keeps are neither all, none nor all but the last", () => {
    const text = "Open T3 Code. Another T3 Code server is running.";
    assert.throws(
      () => renameCatalog(pult, { key: text }, { key: text }),
      /all, none or the last/u,
    );
  });
});
