/**
 * The `monore` group's calls (design §4), through the machine's `monore` login (`monore-login`), each
 * in a checkout of its own in the system's temporary folder, removed after it; a watcher's own
 * checkout (`checkouts.create`) is in the worktrees folder, named from its key, its only record.
 */
import {
  DateTime,
  Digest,
  Effect,
  FileSystem,
  HostProcess,
  Option,
  Path,
  type Rpc,
  Schema,
  ServerConfig,
  ServerSettings,
  VcsProcess,
  WorktreesDirectory,
} from "../host.ts";
import * as Conversations from "../conversation/conversation.ts";
import type { Handlers } from "../watchers/derive/api.ts";
import { CallError, NotFound, Refused } from "../watchers/package/api.ts";
import type { MonoreRpcs } from "../watchers/package/monore.ts";
import type { Caller } from "../watchers/runtime.ts";
import type { Star } from "../stars/stars.ts";
import * as MonoreCli from "./cli.ts";
import { usernameOf } from "./username.ts";

type Input<Tag extends MonoreRpcs["_tag"]> = Rpc.Payload<Rpc.ExtractTag<MonoreRpcs, Tag>>;

/** A passing failure of a read (not a refusal) is tried this many times in all. */
const TRIES = 3;
/** A land that conflicts is made again from main's new tip this many times in all. */
const LAND_TRIES = 3;
const CLOSED = new Set(["done", "canceled"]);
const PRIORITIES = ["urgent", "high", "medium", "low", "none"];
const TITLE = "title";
/** The title's old name: read where a head has no `title`, until no file carries it (`xaxis/tasks/plain-title-and-hidden.task`). */
const OLD_TITLE = "monore-title";
const COMMENT_NAME = /^(\d{4}-\d{2}-\d{2}T\d{6}Z)-(.+)\.md$/;
const HEAD_LINE = /^([a-z][a-z0-9-]*): (.*)$/;
const COMMENT_AUTHOR = /^[^/:\p{Cc}]+$/u;
/** A task's comments, a conversation (`pult/decisions`, `conversation-bundle`). */
const COMMENTS = `comments${Conversations.CONVERSATION_SUFFIX}`;
/** The file every monore checkout holds at its root. */
const CHECKOUT_MARKER = ".monore-checkout";

const isCallError = Schema.is(CallError);

type Properties = Record<string, Schema.Json>;

interface Head {
  readonly properties: Properties;
  readonly body: string;
  /** Every line of its front matter is `key: <JSON>`, as the tracker writes it: only such a head is rewritten. */
  readonly plain: boolean;
}

/** A head's front matter, read for what it holds of `key: <JSON>` lines; any other line makes it not `plain`. */
const parseHead = (text: string): Head => {
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text.replace(/\r\n/g, "\n"));
  if (match === null) return { properties: {}, body: text, plain: true };
  const properties: Properties = {};
  let plain = true;
  for (const line of match[1]!.split("\n")) {
    const fields = HEAD_LINE.exec(line);
    try {
      if (fields === null) throw new Error(line);
      properties[fields[1]!] = JSON.parse(fields[2]!) as Schema.Json;
    } catch {
      plain = false;
    }
  }
  return { properties, body: match[2]!.replace(/^\n/, ""), plain };
};

/** A head as the tracker writes it: its keys sorted, a blank line before the body. */
const printHead = (head: Omit<Head, "plain">) => {
  const lines = Object.keys(head.properties)
    .toSorted()
    .map((key) => `${key}: ${JSON.stringify(head.properties[key])}`);
  return `---\n${lines.join("\n")}\n---\n\n${head.body.replace(/^\n+/, "")}`;
};

/** What a head holds as its title: its `title` where it has one, whatever that holds, else the old name's. */
const heldTitle = (properties: Properties) =>
  Object.hasOwn(properties, TITLE) ? properties[TITLE] : properties[OLD_TITLE];

const titleOf = (properties: Properties) => {
  const title = heldTitle(properties);
  return typeof title === "string" ? title : "";
};

const withoutTitle = (properties: Properties) =>
  Object.fromEntries(
    Object.entries(properties).filter(([key]) => key !== TITLE && key !== OLD_TITLE),
  );

const matches = (value: unknown, wanted: string) =>
  value === wanted || (Array.isArray(value) && value.includes(wanted));

const rank = (properties: Properties) => {
  const at = PRIORITIES.indexOf(String(properties.priority ?? "none"));
  return at < 0 ? PRIORITIES.length : at;
};

/** A key as the watcher's own, so two watchers' keys never meet. */
const scopedKey = (caller: Caller, key: string) =>
  `watcher:${caller.star.id}/${caller.watcher}:${key}`;

/** Any failure but the call's own errors, refused with its message. */
const refused =
  (call: string) =>
  (error: NotFound | Refused | { readonly message: string }): NotFound | Refused =>
    isCallError(error) ? error : new Refused({ call, message: error.message });

/** The monore group's handlers for one handler's run; `server` is the CLI's own where unset. */
export const make = Effect.fn("Monore.watcherApi")(function* (server?: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const settings = yield* ServerSettings.ServerSettingsService;
  const digest = yield* Digest.Digest;
  const { worktreesDir } = yield* ServerConfig.ServerConfig;
  const home = yield* HostProcess.HomeDirectory;
  const conversations = yield* Conversations.make();
  const cli = MonoreCli.make(
    yield* VcsProcess.VcsProcess,
    settings.getSettings.pipe(
      Effect.map((current) => current.monoreBinaryPath),
      // Unreadable settings leave the CLI on PATH, as the default does.
      Effect.orElseSucceed(() => ""),
    ),
  );
  const serverArgs = server === undefined ? [] : ["--server", server];

  /** The CLI's refusals and failures as the call's errors; a read's passing failure is tried again, never a write's. */
  const cliCall =
    (call: string, retried = true) =>
    <A>(effect: Effect.Effect<A, MonoreCli.MonoreCliError>): Effect.Effect<A, NotFound | Refused> =>
      effect.pipe(
        Effect.retry({
          times: retried ? TRIES - 1 : 0,
          while: (error) =>
            error._tag === "GitCommandError" && MonoreCli.refusalCode(error) === null,
        }),
        Effect.mapError((error) =>
          error._tag === "MonoreRefusal" && error.code === "no-such-path"
            ? new NotFound({ call, message: error.message })
            : new Refused({ call, message: error.message }),
        ),
      );

  /** A fresh folder for the call, its real path, removed once the call ends. */
  const scratch = <A, E>(use: (dir: string) => Effect.Effect<A, E>) =>
    Effect.acquireUseRelease(
      Effect.flatMap(fs.makeTempDirectory({ prefix: "pult-monore-call-" }), (made) =>
        fs.realPath(made),
      ),
      use,
      (dir) => Effect.ignore(fs.remove(dir, { recursive: true })),
    );

  /** A checkout of `prefix` at main's tip, `tree` in `dir`, its root. */
  const checkout = (call: string, dir: string, prefix: string) =>
    cliCall(call)(
      cli.write({
        operation: `${call}.checkout`,
        cwd: dir,
        args: ["checkout", ...serverArgs, prefix, "tree"],
      }),
    ).pipe(Effect.as(path.join(dir, "tree")));

  const readText = (file: string) =>
    Effect.flatMap(fs.exists(file), (there) =>
      there ? fs.readFileString(file) : Effect.undefined,
    );

  /** A watcher's comment's author, its Star as the tracker spells one: `<username>+<star>`. */
  const authorOf = Effect.fn("Monore.watcherApi.authorOf")(function* (
    call: string,
    dir: string,
    star: Star,
  ) {
    const self = yield* cliCall(call)(
      cli.run({ operation: `${call}.key`, cwd: dir, args: ["key", "self", ...serverArgs] }),
    );
    const username = usernameOf(self.stdout);
    if (username === undefined)
      return yield* new Refused({
        call,
        message: "The monore login does not say whom it acts as.",
      });
    const name = star.name.trim().toLowerCase();
    const author = `${username}+${name}`;
    if (name === "" || !COMMENT_AUTHOR.test(author))
      return yield* new Refused({
        call,
        message: `The Star's name cannot be spelt in a comment's author: "${star.name}".`,
      });
    return author;
  });

  const notTask = (call: string, id: string) =>
    new NotFound({ call, message: `There is no task ${id} at main's tip.` });

  /** A task's comment files, oldest first. */
  const commentNames = Effect.fn("Monore.watcherApi.commentNames")(function* (dir: string) {
    if (!(yield* fs.exists(dir))) return [];
    return (yield* fs.readDirectory(dir)).filter((name) => COMMENT_NAME.test(name)).toSorted();
  });

  /** A task whose comments are still under `comments/`, from before conversations, refused as the tracker's read refuses it. */
  const unmigrated = Effect.fn("Monore.watcherApi.unmigrated")(function* (
    call: string,
    id: string,
    root: string,
  ) {
    // A checkout holds no empty folder: one there holds a file.
    if (yield* fs.exists(path.join(root, "comments")))
      return yield* new Refused({
        call,
        message: `The task ${id} keeps comments under comments/, from before conversations: move each file to ${COMMENTS}/ and write an empty bundle.md there.`,
      });
  });

  const getTask = Effect.fn("monore.tasks.get")(function* (input: Input<"tasks.get">, dir: string) {
    const call = "monore.tasks.get";
    const root = yield* checkout(call, dir, input.id);
    const text = yield* readText(path.join(root, "bundle.md"));
    if (text === undefined) return yield* notTask(call, input.id);
    const head = parseHead(text);
    const wanted = input.comments ?? 0;
    if (wanted > 0) yield* unmigrated(call, input.id, root);
    const commentsDir = path.join(root, COMMENTS);
    const names = wanted === 0 ? [] : (yield* commentNames(commentsDir)).slice(-wanted);
    const comments = yield* Effect.forEach(names, (name) =>
      Effect.map(fs.readFileString(path.join(commentsDir, name)), (body) => {
        const [, time, author] = COMMENT_NAME.exec(name)!;
        return {
          path: `${input.id}/${COMMENTS}/${name}`,
          time: time!.replace(/T(\d{2})(\d{2})(\d{2})Z$/, "T$1:$2:$3Z"),
          author: author!,
          text: parseHead(body).body,
        };
      }),
    );
    return {
      id: input.id,
      title: titleOf(head.properties),
      description: head.body,
      properties: withoutTitle(head.properties),
      comments,
    };
  });

  const listTasks = Effect.fn("monore.tasks.list")(function* (
    input: Input<"tasks.list">,
    dir: string,
  ) {
    const under = input.under.replace(/\/+$/, "") || "/";
    const root = yield* checkout("monore.tasks.list", dir, under);
    const files = (yield* fs.readDirectory(root, { recursive: true })).filter((file) =>
      file.endsWith(".task/bundle.md"),
    );
    const rows = yield* Effect.forEach(files, (file) =>
      Effect.map(fs.readFileString(path.join(root, file)), (text) => {
        const { properties } = parseHead(text);
        const id = `${under === "/" ? "" : under}/${file.slice(0, -"/bundle.md".length)}`;
        return { id, title: titleOf(properties), properties: withoutTitle(properties) };
      }),
    );
    const where = Object.entries(input.where ?? {});
    return rows
      .filter(
        (row) =>
          (input.closed === true || !CLOSED.has(String(row.properties.status))) &&
          where.every(([key, wanted]) =>
            typeof wanted === "string"
              ? matches(row.properties[key], wanted)
              : wanted.some((each) => matches(row.properties[key], each)),
          ),
      )
      .toSorted(
        (a, b) =>
          rank(a.properties) - rank(b.properties) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
      );
  });

  /** One try of an update from main's tip: written, committed and landed; a land that conflicts fails as such. */
  const updateOnce = Effect.fn("monore.tasks.update.once")(function* (
    input: Input<"tasks.update">,
    star: Star,
    key: string,
    commitMessage: string,
    dir: string,
  ) {
    const call = "monore.tasks.update";
    const root = yield* checkout(call, dir, input.id);
    const bundle = path.join(root, "bundle.md");
    const text = yield* readText(bundle);
    if (text === undefined) return yield* notTask(call, input.id);
    const head = parseHead(text);
    if (!head.plain)
      return yield* new Refused({
        call,
        message: `The task's head has a line that is not \`key: <JSON>\`; it is changed by hand.`,
      });
    const properties: Properties = withoutTitle(head.properties);
    // A head written is moved to `title`, whether or not the update gives one.
    const title = input.title ?? heldTitle(head.properties);
    if (title !== undefined) properties[TITLE] = title;
    for (const [name, value] of Object.entries(input.properties ?? {})) {
      if (name === TITLE || name === OLD_TITLE)
        return yield* new Refused({
          call,
          message: "A task's title is set by the call's `title`, not in `properties`.",
        });
      if (value === null) delete properties[name];
      else properties[name] = value;
    }
    const was = CLOSED.has(String(head.properties.status));
    const is = CLOSED.has(String(properties.status));
    if (is && !was) properties["closed-date"] = DateTime.formatIsoDateUtc(yield* DateTime.now);
    if (!is && was) delete properties["closed-date"];
    yield* fs.writeFileString(
      bundle,
      printHead({ properties, body: input.description ?? head.body }),
    );

    let comment: string | null = null;
    if (input.comment !== undefined) {
      yield* unmigrated(call, input.id, root);
      const commentsDir = path.join(root, COMMENTS);
      for (const name of yield* commentNames(commentsDir)) {
        const body = yield* fs.readFileString(path.join(commentsDir, name));
        if (parseHead(body).properties.key === key) comment = `${input.id}/${COMMENTS}/${name}`;
      }
      if (comment === null) {
        const author = yield* authorOf(call, dir, star);
        yield* conversations.ensure(commentsDir).pipe(Effect.mapError(refused(call)));
        // A comment's name is its second and its author: a second taken is passed for the next.
        let at = yield* DateTime.now;
        let name = "";
        for (;;) {
          name = `${DateTime.formatIso(at).slice(0, 19).replaceAll(":", "")}Z-${author}.md`;
          if (!(yield* fs.exists(path.join(commentsDir, name)))) break;
          at = DateTime.add(at, { seconds: 1 });
        }
        yield* fs.writeFileString(
          path.join(commentsDir, name),
          printHead({ properties: { key }, body: `${input.comment.text.trim()}\n` }),
          { flag: "wx" },
        );
        comment = `${input.id}/${COMMENTS}/${name}`;
      }
    }

    const committed = yield* cliCall(
      call,
      false,
    )(
      cli
        .write({ operation: `${call}.commit`, cwd: root, args: ["commit", "-m", commitMessage] })
        .pipe(
          Effect.as(true),
          // Nothing changed: the update is there already, as a retried handler finds it.
          Effect.catchIf(
            (error) => error._tag === "MonoreRefusal" && error.code === "nothing-to-commit",
            () => Effect.succeed(false),
          ),
        ),
    );
    if (committed)
      yield* cli.land({ operation: `${call}.land`, cwd: root }).pipe(
        Effect.catchTags({
          MonoreRefusal: (error) => Effect.fail(new Refused({ call, message: error.message })),
          GitCommandError: (error) => Effect.fail(new Refused({ call, message: error.message })),
        }),
      );
    return {
      id: input.id,
      title: titleOf(properties),
      properties: withoutTitle(properties),
      comment,
    };
  });

  const readFile = Effect.fn("monore.files.read")(function* (
    input: Input<"files.read">,
    dir: string,
  ) {
    const call = "monore.files.read";
    const log = yield* cliCall(call)(
      cli.json(
        { operation: `${call}.log`, cwd: dir, args: ["log", ...serverArgs, "-n", "1", "--json"] },
        MonoreCli.MonoreLog,
      ),
    );
    const hash = log.changesets[0]?.hash;
    if (hash === undefined)
      return yield* new NotFound({ call, message: "The tree has no changeset." });
    const show = (file: string) =>
      cliCall(call)(
        cli.run({ operation: `${call}.show`, cwd: dir, args: ["show", ...serverArgs, hash, file] }),
      ).pipe(
        Effect.flatMap((shown) =>
          shown.stdoutTruncated
            ? Effect.fail(new Refused({ call, message: `${file} is larger than a read takes.` }))
            : Effect.succeed({ path: file, text: shown.stdout }),
        ),
      );
    // A bundle is a folder, which `show` does not read: its head is.
    return yield* show(input.path).pipe(
      Effect.catchTag("NotFound", (error) =>
        show(`${input.path.replace(/\/+$/, "")}/bundle.md`).pipe(Effect.mapError(() => error)),
      ),
    );
  });

  /** The worktrees folder as `MonoreCopies` resolves it, where a thread's copy goes too. */
  const worktreesFolder = Effect.fn("Monore.watcherApi.worktreesFolder")(function* (call: string) {
    const current = yield* settings.getSettings;
    const folder = WorktreesDirectory.resolveWorktreesDirectory(
      current.worktreesDirectory,
      worktreesDir,
      path,
      home,
    );
    if (folder === null)
      return yield* new Refused({
        call,
        message: `The worktree location "${current.worktreesDirectory}" must be an absolute folder on this machine, not a drive root.`,
      });
    return folder;
  });

  /** A key's checkout's folder name, from the key as the watcher's own: `watcher-<16 hex of its sha256>`. */
  const checkoutName = (scoped: string) =>
    Effect.map(
      digest.digestHex(Digest.sha256, new TextEncoder().encode(scoped)),
      (hex) => `watcher-${hex.slice(0, 16)}`,
    );

  /** The key's folders under the worktrees folder, one per prefix's last segment: `create` makes one at most. */
  const foldersOf = Effect.fn("Monore.watcherApi.foldersOf")(function* (
    folder: string,
    name: string,
  ) {
    if (!(yield* fs.exists(folder))) return [];
    const found: Array<string> = [];
    for (const entry of (yield* fs.readDirectory(folder)).toSorted()) {
      // A file there, a `.DS_Store` say, holds no checkout, and `exists` under it fails.
      if ((yield* fs.stat(path.join(folder, entry))).type !== "Directory") continue;
      const at = path.join(folder, entry, name);
      if (yield* fs.exists(at)) found.push(at);
    }
    return found;
  });

  /** What monore says of the checkout whose root is `dir`, none where `dir` is not one's root. */
  const checkoutAt = Effect.fn("Monore.watcherApi.checkoutAt")(function* (
    call: string,
    dir: string,
  ) {
    const real = yield* fs.realPath(dir);
    // A folder inside another checkout reads as that checkout, whose root is elsewhere.
    return yield* cliCall(call)(
      cli
        .json(
          { operation: `${call}.status`, cwd: real, args: ["status", "--json"] },
          MonoreCli.MonoreStatus,
        )
        .pipe(
          Effect.map((status) => (status.dir === real ? status : undefined)),
          Effect.catchIf(
            (error) => error._tag === "MonoreRefusal" && error.code === "not-a-checkout",
            () => Effect.undefined,
          ),
        ),
    );
  });

  const createCheckout = Effect.fn("monore.checkouts.create")(function* (
    input: Input<"checkouts.create">,
    scoped: string,
  ) {
    const call = "monore.checkouts.create";
    const prefix = input.prefix.replace(/\/+$/, "");
    if (prefix === "")
      return yield* new Refused({
        call,
        message: "The whole tree is not checked out for a watcher: name a prefix under it.",
      });
    const folder = yield* worktreesFolder(call);
    const name = yield* checkoutName(scoped);
    const target = path.join(folder, path.basename(prefix), name);
    /** The key's checkout, made before: the same path where it is one of `prefix`, whole. */
    const existing = Effect.fn("monore.checkouts.create.existing")(function* (
      found: ReadonlyArray<string>,
    ) {
      // A checkout still being made answers `checkout-busy`, refused.
      const read = found.length === 1 ? yield* checkoutAt(call, found[0]!) : undefined;
      if (found[0] !== target || read?.prefix !== prefix)
        return yield* new Refused({
          call,
          message: `The key's folder ${found.join(" and ")} holds something that is not a checkout of ${prefix}.`,
        });
      // A checkout killed partway reads as one of the prefix, its files as added.
      if (read.interrupted !== null)
        return yield* new Refused({
          call,
          message: `The key's checkout ${target} stopped partway (${read.interrupted}): finish it there.`,
        });
      // A checkout of nothing, which the call that made it is about to remove.
      if ((yield* fs.readDirectory(target)).every((entry) => entry === CHECKOUT_MARKER))
        return yield* new NotFound({ call, message: `Main holds nothing under ${prefix}.` });
      return { path: target, created: false };
    });
    const found = yield* foldersOf(folder, name);
    if (found.length > 0) return yield* existing(found);
    yield* fs.makeDirectory(path.dirname(target), { recursive: true });
    // Claimed by making it: a call of the same key already running made it first.
    const claimed = yield* fs.makeDirectory(target).pipe(
      Effect.as(true),
      Effect.catchIf(
        (error) => error.reason._tag === "AlreadyExists",
        () => Effect.succeed(false),
      ),
    );
    if (!claimed) return yield* existing([target]);
    // The real path, as `checkoutAt` keys the CLI's lock, so a status waits out this checkout.
    const real = yield* fs.realPath(target);
    const inode = Option.getOrUndefined((yield* fs.stat(real)).ino);
    yield* Effect.gen(function* () {
      yield* cliCall(
        call,
        false,
      )(
        cli.write({
          operation: `${call}.checkout`,
          cwd: real,
          args: ["checkout", ...serverArgs, prefix, real],
        }),
      );
      // The CLI checks out a prefix main does not hold as an empty folder, with a warning.
      const entries = yield* fs.readDirectory(real);
      if (entries.every((entry) => entry === CHECKOUT_MARKER))
        return yield* new NotFound({ call, message: `Main holds nothing under ${prefix}.` });
    }).pipe(
      // The folder this call claimed, of a checkout that never finished or of nothing, is nobody's;
      // one a `remove` took and another call claimed again since is that call's.
      Effect.onError(() =>
        Effect.ignore(
          Effect.flatMap(fs.stat(real), (now) =>
            Option.getOrUndefined(now.ino) === inode
              ? fs.remove(real, { recursive: true, force: true })
              : Effect.void,
          ),
        ),
      ),
    );
    return { path: target, created: true };
  });

  const removeCheckout = Effect.fn("monore.checkouts.remove")(function* (scoped: string) {
    const call = "monore.checkouts.remove";
    const folder = yield* worktreesFolder(call);
    const found = yield* foldersOf(folder, yield* checkoutName(scoped));
    if (found.length === 0) return { removed: false };
    const at = found[0]!;
    const read = found.length === 1 ? yield* checkoutAt(call, at) : undefined;
    if (read === undefined)
      return yield* new Refused({
        call,
        message: `The key's folder ${found.join(" and ")} holds something that is not a monore checkout.`,
      });
    const { conflict, stack, changes, interrupted } = read;
    // A write killed partway shows its files as changes: it is named first.
    const why =
      conflict !== null
        ? "a conflict; resolve it and land"
        : interrupted !== null
          ? `a write that stopped partway (${interrupted}); finish it`
          : stack.length > 0
            ? `${stack.length} ${stack.length === 1 ? "commit" : "commits"} not landed; land them`
            : changes.length > 0
              ? `${changes.length} uncommitted ${changes.length === 1 ? "change" : "changes"}; commit and land them, or undo them,`
              : undefined;
    if (why !== undefined)
      return yield* new Refused({
        call,
        message: `${at} holds ${why} before removing the checkout.`,
      });
    // The registry prunes a checkout whose folder is gone.
    yield* fs.remove(at, { recursive: true });
    return { removed: true };
  });

  return (caller: Caller): Handlers<MonoreRpcs> => ({
    "tasks.get": (input) =>
      scratch((dir) => getTask(input, dir)).pipe(Effect.mapError(refused("monore.tasks.get"))),
    "tasks.list": (input) =>
      scratch((dir) => listTasks(input, dir)).pipe(Effect.mapError(refused("monore.tasks.list"))),
    "tasks.update": (input) => {
      const call = "monore.tasks.update";
      // A comment's key as it is written: the watcher's own.
      const key = scopedKey(caller, input.comment?.key ?? "");
      const message = `The Star ${caller.star.name.trim() || "Star"}'s watcher ${caller.watcher} updates ${input.id}`;
      return scratch((dir) => updateOnce(input, caller.star, key, message, dir)).pipe(
        Effect.retry({
          times: LAND_TRIES - 1,
          while: (error) => error._tag === "MonoreLandConflicted",
        }),
        Effect.mapError((error) =>
          error._tag === "MonoreLandConflicted"
            ? new Refused({ call, message: `Its land conflicted ${LAND_TRIES} times.` })
            : refused(call)(error),
        ),
      );
    },
    "files.read": (input) =>
      scratch((dir) => readFile(input, dir)).pipe(Effect.mapError(refused("monore.files.read"))),
    "checkouts.create": (input) =>
      createCheckout(input, scopedKey(caller, input.key)).pipe(
        Effect.mapError(refused("monore.checkouts.create")),
      ),
    "checkouts.remove": (input) =>
      removeCheckout(scopedKey(caller, input.key)).pipe(
        Effect.mapError(refused("monore.checkouts.remove")),
      ),
  });
});
