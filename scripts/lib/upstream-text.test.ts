// oxlint-disable effecttsgo/node-builtin-import -- Bundles upstream's modules with the build's plugin.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { assert, describe, it } from "@effect/vitest";
import { Rolldown } from "vite-plus/pack";
import { afterAll, beforeAll } from "vite-plus/test";

import gtConfig from "../../apps/desktop/gt.config.json" with { type: "json" };
import webGerman from "../../apps/web/src/i18n/translations/de.json" with { type: "json" };
import webEnglish from "../../apps/web/src/i18n/translations/en.json" with { type: "json" };
import { loadDesktopBrand } from "./desktop-brand.ts";
import { isDesktopRuntimeExternalDependency } from "./desktop-external-packages.ts";
import {
  type Catalog,
  catalogText,
  loadUpstreamText,
  NAME,
  renameCatalog,
  renameText,
  upstreamTextPlugin,
} from "./upstream-text.ts";

const ROOT = NodePath.resolve(import.meta.dirname, "../..");
const DESKTOP = NodePath.join(ROOT, "apps/desktop");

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
      {
        // The desktop's preview scripts, which its build loads as text (`apps/desktop/vite.config.ts`).
        name: "raw",
        load: (id) =>
          id.endsWith("?raw")
            ? { code: NodeFS.readFileSync(id.slice(0, -4), "utf8"), moduleType: "text" }
            : null,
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
  readonly jsxKey: (text: unknown) => string;
  readonly web: { readonly en: Catalog; readonly de: Catalog };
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
        import { hashContent } from "gt-i18n/internal";
        import de from "../../web/src/i18n/translations/de.json";
        import en from "../../web/src/i18n/translations/en.json";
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
            msg\`Version \${{ version: variables.version }}. T3 Code tries again in the background. Logs: \${{ logDir: variables.logDir }}\`,
          );
        };
        export const homeOwned = async (locale, owner) => {
          await useLanguage(locale);
          return homeOwnedMessage(Option.fromNullishOr(owner));
        };
        export const jsxKey = (text) => hashContent(text, { $format: "JSX" });
        export const web = { de, en };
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

  it("keeps the key and the translation of a renamed JSX text", () => {
    const { en, de } = desktop.web;
    const jsx = Object.entries(webEnglish as Catalog).filter(
      ([, text]) => typeof text !== "string" && catalogText(text).search(NAME) !== -1,
    );
    assert.isNotEmpty(jsx);
    for (const [key] of jsx) {
      // Under upstream's names again: GT hashes a text's sanitized parts, of which a catalog's are one form.
      assert.equal(
        desktop.jsxKey(en[key]),
        desktop.jsxKey((webEnglish as Catalog)[key]),
        catalogText(en[key]),
      );
      // "{v} in T3 Code" is German too.
      if (catalogText((webGerman as Catalog)[key]) !== catalogText((webEnglish as Catalog)[key]))
        assert.notDeepEqual(de[key], en[key]);
      // The translation takes the names that its English takes.
      assert.equal(
        catalogText(de[key]).search(NAME) === -1,
        catalogText(en[key]).search(NAME) === -1,
        catalogText(de[key]),
      );
    }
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

describe("a renamed text", () => {
  const rename = (english: unknown, translation: unknown) =>
    renameCatalog(pult, { key: english }, { key: translation }).key;

  it("joins a German compound with hyphens", () => {
    assert.equal(
      rename("Your T3 Connect account in T3 Code", "Dein T3-Connect-Konto in der T3-Code-App"),
      "Dein Hosted-Connect-Konto in der Pult-App",
    );
  });

  it("keeps a name before a JSX variable in the source, the catalogs and the build", async () => {
    const parts = (text: string) => [text, { i: 1, k: "_gt_value_1", v: "v" }, "."];
    assert.deepEqual(
      rename(parts("Restart T3 Code on "), parts("T3 Code neu starten auf ")),
      parts("T3 Code neu starten auf "),
    );
    assert.deepEqual(rename(parts("Open T3 Code in "), parts("T3 Code ist ")), parts("Pult ist "));
    const code = await bundle({
      [NodePath.join(DESKTOP, "src/jsx.entry.jsx")]: `
        import { jsx, Var } from "electron";
        export const other = (name) => <Var>Restart T3 Code on <Var>{name}</Var>.</Var>;
        export const own = () => <Var>Restart T3 Code on this device, through T3
          Connect.</Var>;
      `,
    });
    assert.include(code, "Restart T3 Code on ");
    assert.include(code, "Restart Pult on this device, through Hosted Connect.");
  });

  it("keeps T3 Code where Anton ruled the new name false", () => {
    const { handler } = upstreamTextPlugin(pult).transform;
    const built = (file: string) => {
      const path = NodePath.join(ROOT, file);
      const code = NodeFS.readFileSync(path, "utf8");
      // The rename reads no plugin context.
      return handler.call({} as Rolldown.TransformPluginContext, code, path)?.code ?? code;
    };
    for (const [file, texts] of Object.entries({
      "apps/web/src/components/settings/LinkedEnvironmentsSettings.tsx": [
        'Revoke "T3 Code · …" or "Pult · …" in',
        'Revoke "Pult · …" in',
      ],
      "apps/web/src/components/settings/ChatGptWelcomeCoordinator.tsx": [
        "Eligible usage in T3 Code uses your ChatGPT plan",
      ],
      "packages/shared/src/usageLimits.ts": ["using my ChatGPT plan in T3 Code."],
      "apps/web/src/components/settings/MultipleAccountsNote.tsx": ["accounts in T3 Code."],
      "apps/web/src/i18n/translations/en.json": [
        '" accounts in T3 Code."',
        '"Revoke \\"Pult · …\\" in',
      ],
      "apps/server/src/device/SshDeviceHost.ts": ["run T3 Code on it and connect"],
      "apps/server/src/binCli.ts": ["Run T3 Code in this terminal and open it"],
      "apps/server/src/cli/serverCommand.ts": [
        "Run Pult in this terminal, with no browser.",
        "Run T3 Code in this terminal without opening a browser",
      ],
      "apps/server/src/cli/feedback.ts": ["Send feedback about T3 Code to the T3 team."],
      "apps/server/src/policy/policyTemplates.ts": ["Disabled stops T3 Code from sending"],
      "packages/provider-core/src/server/orchestrationInstructions.ts": [
        "change what T3 Code's own sidebar thread rows show",
        "also arranges T3 Code's own sidebar thread rows.",
      ],
    }))
      for (const text of texts) assert.include(built(file), text, file);
  });

  it("renames the files a build embeds as text, which no plugin reads", () => {
    for (const [file, text] of Object.entries({
      "apps/server/src/startup.raw.html": "<title>Starting Pult</title>",
      "apps/server/src/cloud/cliAuth.raw.html": "finish setting up Hosted Connect.",
      "packages/provider-pi/src/server/mcpExtension.ts": "was declined in Pult.",
    }))
      assert.include(
        renameText(pult, NodeFS.readFileSync(NodePath.join(ROOT, file), "utf8")),
        text,
        file,
      );
  });

  it("has Pult's addresses, and upstream's default server brand", async () => {
    const code = await bundle({
      [NodePath.join(DESKTOP, "src/addresses.entry.ts")]: `
        export { T3CODE_SERVER_BRAND } from "../../../packages/shared/src/serverBrand.ts";
        export const addresses = ["https://t3.codes/download", "https://t3.codes/privacy-policy"];
        export const others = ["https://t3.codes/downloads", "T3 Code services"];
      `,
    });
    assert.include(code, '"https://github.com/ashakirzianov/pult/releases"');
    assert.include(code, '"https://github.com/ashakirzianov/pult"');
    assert.include(code, 'name: "T3 Code"');
    // Whole ones only: the scan fails on any other address, and a longer word is another text.
    assert.include(code, '"https://t3.codes/downloads", "Pult services"');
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

  it("when upstream's English has a new name, or a name with a hyphen", () => {
    for (const text of ["Open Pult", "Hosted Connect is off", "Your T3-Connect account"])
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
