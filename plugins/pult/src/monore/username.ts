/**
 * The username the machine's monore login acts for (`monore-login`): the person part of the author
 * `monore key self` names, `author: <name> </<username>[+<agent>]/…>`. A Star writes as
 * `<username>+<star>`, the tracker's spelling.
 */
import { Effect, ServerSettings, VcsProcess } from "../host.ts";
import * as MonoreCli from "./cli.ts";

const KEY_AUTHOR = /^author: [^\n]*<\/([^/>]+)/m;

/** The username in `key self`'s output; undefined where its author names no one. */
export const usernameOf = (keySelf: string): string | undefined => {
  const username = KEY_AUTHOR.exec(keySelf)?.[1]?.split("+")[0];
  return username === "" ? undefined : username;
};

/** Reads the username through the CLI in `cwd`, once it has been read, the same thereafter. */
export const make = Effect.fn("Monore.username")(function* (cwd: string) {
  const settings = yield* ServerSettings.ServerSettingsService;
  const cli = MonoreCli.make(
    yield* VcsProcess.VcsProcess,
    settings.getSettings.pipe(
      Effect.map((current) => current.monoreBinaryPath),
      Effect.orElseSucceed(() => ""),
    ),
  );
  let known: string | undefined;
  return Effect.suspend(() =>
    known !== undefined
      ? Effect.succeed(known)
      : cli.run({ operation: "monore.username", cwd, args: ["key", "self"] }).pipe(
          Effect.mapError((error) => ({
            message: `Pult could not read whom the monore login acts as: ${error.message}`,
          })),
          Effect.flatMap((self) => {
            const username = usernameOf(self.stdout);
            if (username === undefined)
              return Effect.fail({ message: "The monore login does not say whom it acts as." });
            known = username;
            return Effect.succeed(username);
          }),
        ),
  );
});
