// Pult: upstream's translated text under another brand's name.
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { msg } from "gt-i18n";
import { vi } from "vite-plus/test";

vi.mock("../app/DesktopBrand.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("../app/DesktopBrand.ts")>();
  const desktopBrand = {
    ...original.T3CODE_DESKTOP_BRAND,
    baseName: { production: "Fork", development: "Fork" },
  };
  return {
    ...original,
    desktopBrand,
    brandText: (text: string) => original.brandText(text, desktopBrand),
    brandLastMention: (text: string) => original.brandLastMention(text, desktopBrand),
  };
});

import { brandText } from "../app/DesktopBrand.ts";
import { homeOwnedMessage } from "../backend/DesktopHomeOwner.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import gtConfig from "../../gt.config.json" with { type: "json" };
import { applyLanguage, m } from "./messages.ts";

const useLanguage = (locale: string) =>
  applyLanguage(locale).pipe(
    Effect.provideService(ElectronApp.ElectronApp, {
      preferredSystemLanguages: Effect.succeed([locale]),
    } as unknown as ElectronApp.ElectronApp["Service"]),
  );

describe("messages under another brand", () => {
  it.effect("keeps the translation and the variables of a renamed text", () =>
    Effect.gen(function* () {
      yield* useLanguage("de");
      assert.equal(
        m(
          msg("Version {version}. T3 Code tries again in the background. Logs: {logDir}"),
          { version: "1.2.3", logDir: "/T3 Code/logs" },
          brandText,
        ),
        "Version 1.2.3. Fork versucht es im Hintergrund erneut. Logs: /T3 Code/logs",
      );
    }),
  );

  it.effect("renames only the app to reopen when another server owns the home", () =>
    Effect.gen(function* () {
      // How many other apps and servers each message names.
      const cases = [
        { owner: Option.none(), others: 1 },
        ...[true, false].flatMap((serviceManaged) =>
          [{ serverVersion: "1.2.3" }, {}].map((version) => ({
            owner: Option.some({ pid: 1, port: 3790, serviceManaged, ...version }),
            others: serviceManaged ? 1 : 2,
          })),
        ),
      ];
      const english = new Set<string>();
      for (const locale of ["en", ...gtConfig.locales]) {
        yield* useLanguage(locale);
        for (const { owner, others } of cases) {
          const text = homeOwnedMessage(owner);
          // Each language's is its own, so none fell back to English.
          if (locale === "en") english.add(text);
          else assert.isFalse(english.has(text), `${locale}: ${text}`);
          // "Reopen <app>" follows the last command; the servers and apps before it keep their name.
          assert.equal(text.split("Fork").length, 2, `${locale}: ${text}`);
          assert.isAbove(text.indexOf("Fork"), text.lastIndexOf("`"), `${locale}: ${text}`);
          assert.lengthOf(text.match(/T3[ -]Code/gu) ?? [], others, `${locale}: ${text}`);
        }
      }
      yield* useLanguage("en");
    }),
  );
});
