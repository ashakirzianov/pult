// The drafts' routes under `/api/plugins/pult`, the page's (`drafts.ts`): `GET drafts`, and a
// draft's `create` (New Thread's, by an id the page picks, so it knows the draft before the answer),
// save (`POST drafts/<id>`), `start` and `discard`, POSTs as the Stars' writes, since the server's
// CORS lets a page send only GET and POST. An unknown id answers 404, a started draft 409.
import { Effect, HttpServerRequest, HttpServerResponse, Schema } from "../host.ts";
import {
  DraftChange,
  type DraftRefused,
  type Drafts,
  ID_PATTERN,
  isStarted,
  PageDraft,
} from "./drafts.ts";

const decodeChange = Schema.decodeUnknownEffect(DraftChange);
const decodeCreate = Schema.decodeUnknownEffect(PageDraft);
const decodeStart = Schema.decodeUnknownEffect(Schema.Struct({ threadId: Schema.String }));

const json = (body: unknown, status = 200) => HttpServerResponse.jsonUnsafe(body, { status });

const refused = (error: DraftRefused) =>
  json(
    { error: error.message },
    error.reason === "not-found" ? 404 : error.reason === "started" ? 409 : 500,
  );

/** The routes' answers, by method and path below `/drafts`; undefined for a path of no route. */
export const draftsRoute = (
  drafts: Drafts,
  request: HttpServerRequest.HttpServerRequest,
  path: string,
): Effect.Effect<HttpServerResponse.HttpServerResponse> | undefined => {
  const segments = path.split("/").slice(1).map(decodeURIComponent);
  if (segments[0] !== "drafts") return undefined;
  const [, id, sub] = segments;
  const method = request.method;
  const answer = (effect: Effect.Effect<HttpServerResponse.HttpServerResponse, DraftRefused>) =>
    effect.pipe(Effect.catch((error) => Effect.succeed(refused(error))));
  const body = <A>(decode: (input: unknown) => Effect.Effect<A, unknown>) =>
    request.json.pipe(Effect.flatMap(decode), Effect.option);

  if (segments.length === 1 && (method === "GET" || method === "HEAD"))
    return answer(
      Effect.map(drafts.list, (all) =>
        json({ directory: drafts.directory, drafts: all.filter((draft) => !isStarted(draft)) }),
      ),
    );
  if (id === undefined) return undefined;
  if (segments.length === 2 && method === "POST")
    return answer(
      Effect.gen(function* () {
        const change = yield* body(decodeChange);
        if (change._tag === "None")
          return json({ error: "The body must be a draft's change." }, 400);
        return json(yield* drafts.update(id, change.value));
      }),
    );
  if (segments.length === 3 && sub === "create" && method === "POST")
    return answer(
      Effect.gen(function* () {
        const draft = yield* body(decodeCreate);
        if (draft._tag === "None" || !ID_PATTERN.test(id))
          return json({ error: "The body must be a draft, its id one path segment." }, 400);
        // Made again with the same id, it is the draft already there (a retried create).
        return json(yield* drafts.create({ ...draft.value, id, snoozedUntil: null }));
      }),
    );
  if (segments.length === 3 && sub === "discard" && method === "POST")
    return answer(Effect.map(drafts.remove(id), () => json({})));
  if (segments.length === 3 && sub === "start" && method === "POST")
    return answer(
      Effect.gen(function* () {
        const start = yield* body(decodeStart);
        if (start._tag === "None")
          return json({ error: "The body must be JSON: { threadId }." }, 400);
        return json(yield* drafts.start(id, start.value.threadId));
      }),
    );
  return undefined;
};
