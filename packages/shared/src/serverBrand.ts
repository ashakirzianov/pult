/**
 * What a server sends to others and as whom, T3 Code's by default: a desktop brand's `server`
 * (`DesktopBrand.ts`), baked in. Identifiers only a program reads stay T3 Code's, not here.
 */

export interface ServerBrand {
  /** The name a person reads: on its commits, and its title to providers and peers. */
  readonly name: string;
  /** The name where no space fits: the prefix of pull requests' branches, and the user agent. */
  readonly slug: string;
  /** Where a new project's README links the name. */
  readonly homepage: string;
  /** The email of checkpoint and handoff commits. */
  readonly checkpointEmail: string;
  /** The committer's email on the commits a stack rebase pushes. */
  readonly stackRebaseEmail: string;
  /** Where analytics and agent feedback go; `null` sends none, whatever the environment says. */
  readonly analytics: { readonly host: string; readonly key: string } | null;
  /** Triage works in T3 Code's repository, and `t3 update` installs its releases. */
  readonly t3Repository: boolean;
  /** Uses a T3 Connect link stored in its home and reads Connect's configuration from the environment. */
  readonly t3Connect: boolean;
}

export type ServerBrandOverride = Partial<ServerBrand>;

export const T3CODE_SERVER_BRAND: ServerBrand = {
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
};

declare const __T3CODE_SERVER_BRAND__: ServerBrandOverride | null | undefined;

export const serverBrand: ServerBrand = {
  ...T3CODE_SERVER_BRAND,
  ...(typeof __T3CODE_SERVER_BRAND__ === "object" ? __T3CODE_SERVER_BRAND__ : null),
};

/** The environment under which git writes a checkpoint or handoff commit as the brand. */
export const brandCommitIdentity = {
  GIT_AUTHOR_NAME: serverBrand.name,
  GIT_AUTHOR_EMAIL: serverBrand.checkpointEmail,
  GIT_COMMITTER_NAME: serverBrand.name,
  GIT_COMMITTER_EMAIL: serverBrand.checkpointEmail,
};

/**
 * A pull request's local branch, `nameUnder` the brand's slug; or under T3
 * Code's when only that one exists, so a checkout made before the brand is
 * used again instead of made twice.
 */
export function brandPullRequestBranch(
  nameUnder: (slug: string) => string,
  localBranches: ReadonlySet<string>,
  brand: ServerBrand = serverBrand,
): string {
  const name = nameUnder(brand.slug);
  const t3codeName = nameUnder(T3CODE_SERVER_BRAND.slug);
  return !localBranches.has(name) && localBranches.has(t3codeName) ? t3codeName : name;
}
