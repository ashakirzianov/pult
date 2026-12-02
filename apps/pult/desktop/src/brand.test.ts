// Run with `node --test desktop/src/brand.test.ts`.
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import { T3CODE_SERVER_BRAND } from "../../../../packages/shared/src/serverBrand.ts";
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

  NodeTest.it("gives the bundled server no name or service of T3 Code's", () => {
    NodeAssert.deepEqual(
      { ...T3CODE_SERVER_BRAND, ...pult.server },
      {
        name: "Pult",
        slug: "pult",
        homepage: "https://github.com/ashakirzianov/pult",
        checkpointEmail: "noreply@pult.invalid",
        stackRebaseEmail: "noreply@pult.invalid",
        analytics: null,
        t3Repository: false,
        t3Connect: false,
      },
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
    const manifest = NodePath.resolve(
      import.meta.dirname,
      "../../../web/public/manifest.webmanifest",
    );
    const { name, short_name } = JSON.parse(brandText(NodeFS.readFileSync(manifest, "utf8"), pult));
    NodeAssert.deepEqual({ name, short_name }, { name: "Pult", short_name: "Pult" });
  });
});
