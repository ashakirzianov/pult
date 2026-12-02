import { describe, expect, it } from "@effect/vitest";

import { brandPullRequestBranch, serverBrand, T3CODE_SERVER_BRAND } from "./serverBrand.ts";

describe("serverBrand", () => {
  it("is T3 Code's without a baked brand", () => {
    expect(serverBrand).toEqual({
      name: "T3 Code",
      slug: "t3code",
      homepage: "https://t3.codes",
      checkpointEmail: "t3code@users.noreply.github.com",
      stackRebaseEmail: "noreply@t3.codes",
      analytics: {
        host: "https://ingest.t3.codes",
        key: "phc_XOWci4oZP4VvLiEyrFqkFjP4CZn55mjYYBMREK5Wd6m",
      },
      t3Repository: true,
      t3Connect: true,
    });
  });

  it("names a pull request's branch under the brand, and keeps one made before it", () => {
    const fork = { ...T3CODE_SERVER_BRAND, slug: "fork" };
    const branch = (existing: ReadonlyArray<string>, brand = fork) =>
      brandPullRequestBranch((slug) => `${slug}/pr-1/head`, new Set(existing), brand);
    expect(branch([])).toBe("fork/pr-1/head");
    expect(branch(["t3code/pr-2/head"])).toBe("fork/pr-1/head");
    expect(branch(["t3code/pr-1/head"])).toBe("t3code/pr-1/head");
    expect(branch(["t3code/pr-1/head", "fork/pr-1/head"])).toBe("fork/pr-1/head");
    expect(branch(["fork/pr-1/head"], T3CODE_SERVER_BRAND)).toBe("t3code/pr-1/head");
  });
});
