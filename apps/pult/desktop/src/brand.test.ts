// Run with `node --test desktop/src/brand.test.ts`.
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import {
  brandReleaseUrl,
  brandText,
  T3CODE_DESKTOP_BRAND,
} from "../../../desktop/src/app/DesktopBrand.ts";
import { formatAppDisplayName, resolveWebAppStageLabel } from "../../../web/src/branding.logic.ts";
import brand from "./brand.ts";

const pult = { ...T3CODE_DESKTOP_BRAND, ...brand };

NodeTest.describe("pult: desktop brand", () => {
  NodeTest.it("sends startup recovery to Pult's releases, never upstream's", () => {
    NodeAssert.equal(pult.releases.page, "https://github.com/ashakirzianov/pult/releases");
    NodeAssert.equal(
      brandReleaseUrl("0.0.2", pult),
      "https://github.com/ashakirzianov/pult/releases/tag/pult-v0.0.2",
    );
  });

  NodeTest.it("names the web client the server ships Pult, with no stage label", () => {
    const stageLabel = resolveWebAppStageLabel({
      hostedAppChannel: "",
      development: false,
      productionStageLabel: pult.productionStageLabel,
    });
    NodeAssert.equal(
      formatAppDisplayName({ baseName: pult.baseName.production, stageLabel }),
      "Pult",
    );
    const web = NodePath.resolve(import.meta.dirname, "../../../web");
    for (const file of ["index.html", "public/manifest.webmanifest"]) {
      const text = NodeFS.readFileSync(NodePath.join(web, file), "utf8");
      NodeAssert.match(text, /T3 Code/);
      NodeAssert.doesNotMatch(brandText(text, pult), /T3 Code/);
    }
  });
});
