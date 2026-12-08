# Writing a watcher

A watcher is a Star's TypeScript handlers of events: it declares the events it listens to, and Pult calls one of its handlers with each event, giving it the Pult and monore calls and the watcher's own state. A watcher keeps nothing between calls but that state, so a restart, a crash or an edit loses nothing: the next event goes to whatever version is loaded.

## Where a watcher lives

A watcher is a folder `<name>.watcher/` at the top of a bundle Star's folder, `<star>.star/` in the Stars directory. The folder's name is the watcher's name, which names its state and its record too.

```
<star>.star/
  bundle.md               the Star's head
  <name>.watcher/
    bundle.md             the watcher's head: a description; `enabled: false` switches it off
    main.ts               its default export is the watcher
    helpers.ts, main.test.ts, …   its own files and tests
  lib/                    the Star's own utilities, shared by its watchers, with their tests
```

A watcher runs as the Star whose folder holds it: every thread it launches carries the Star's tag. Its monore calls act as this machine's monore login.

Pult reads the folder again two seconds after its files stop changing. It typechecks the files, copies them into its own state as a version named by their hash, with the Star's `lib/` beside them, and loads the copy. So an edit to `lib/` loads every watcher of the Star again, and each whose new version does not load keeps its last good one. Each version holds its own copy of `lib/`: what a module of `lib/` keeps in memory is that watcher's alone, and an edit starts it afresh. A version that does not load changes nothing: the last one that loaded keeps running, after a restart too, and a `pult.watchers.loadFailed` event says why. A handler in flight finishes on the version it started on.

So a save in place goes live at once. Write a new version in a scratch folder, run `pult_watcher_check` on its absolute path, and move the files into the Star's folder once the typecheck and the tests pass. The check takes the `lib/` beside the folder as the Star's, so a watcher that imports from `lib/` is written in a scratch folder with a copy of `lib/` beside it; an edit to `lib/` is made in such a copy, beside a copy of each watcher of the Star, and moved in once every one of them passes. `pult_watcher_list` then shows the version running, or why the newest files did not load.

An empty file `watchers-off` in the Pult plugin's state folder switches off every watcher of the server; `pult_watcher_list` says when it is there.

## What a watcher may import

Its own files and its Star's `lib/`, by relative paths with their `.ts` extension (`../lib/model.ts`), and `@pult/watcher`; nothing else: no npm packages and no Node built-ins. A file of `lib/` imports only other files of `lib/` and `@pult/watcher`, never a watcher's. The typecheck has no Node or DOM types, so `console`, `setTimeout` and `process` are not there either. A handler touches only its arguments.

## Declaring the watcher

```ts
import { on, pult, watcher } from "@pult/watcher";

export default watcher({ deadline: "5 minutes" }, [
  on(pult.threads.runEnded({ outcome: "completed" }), async (event, { pult, state }) => {
    // …
  }),
]);
```

- `watcher(handlers)` or `watcher(options, handlers)`. The only option is `deadline`, how long a handler may run before it is ended, 60 seconds where unset.
- `on(source, handler)` is one handler on one event source. An extension's sources hang off its object, `pult` or `monore`, imported from `@pult/watcher`, each taking a filter: `pult.time({ timezone: "Europe/Lisbon", every: "1h" })`, `monore.changed({ under: "/me/project/tasks/" })`. The reference below lists every source with its filter and its event's `data`. A filter is checked when the watcher loads.
- A handler is plain async TypeScript: `async (event, context) => void`. Effect stops at its edge.
- A data shape a watcher declares itself is an Effect `Schema`, which `@pult/watcher` re-exports as `Schema`.

## The event

Every event has the same envelope: `id`, unique per source; `source`, the extension and its environment; `type`, the declared event, `pult.threads.runEnded`; `subject`, what it is about, a path or a thread's id; `time`, an ISO instant; and `data`, typed by the source. The runtime checks `data` against the source's declaration before it calls the handler.

Delivery is at least once and by cursor: each `on` remembers the last event its handler finished with, returned or threw, and after a restart gets what came after, in its source's order. A new `on`, or one whose filter changed, starts from now. Time fires only its latest missed occurrence. Thread events older than about a day are no longer kept: a subscription whose cursor is that old gets one `pult.watchers.missed` event, then events from now. A source may tell the same thing twice, `threads.runEnded` once for each update of a stopped run, so a handler checks its state before it acts.

## Calls

The context holds one object per extension, `pult` and `monore`. Each call is a function that takes one input object and returns a promise: `await pult.threads.launch({ … })`. Its input is checked on the way in. A call's declared failure is thrown as a tagged error the handler can catch by kind, `NotFound` or `Refused`, both exported from `@pult/watcher`:

```ts
try {
  await pult.threads.send({ key, threadId, message });
} catch (error) {
  if (error instanceof NotFound) return; // the thread is gone
  throw error;
}
```

A monore read that fails in passing is tried again inside the call; no other call is retried, so a handler that wants another try throws, and a handler of its failure event redelivers it.

**Keys.** A call that creates something takes a `key` the watcher chooses. Made again with the same key, the call creates nothing and answers as the first did, so a handler that runs twice creates once. The key states the intent: `build:<task>` is one builder per task ever, and a rebuild is `build:<task>:<attempt>`.

**A checkout for a thread.** ``monore.checkouts.create({ key: `build:${task}`, prefix: "/me/project/code" })`` makes a fresh checkout of the prefix at main's tip in the worktrees folder and answers its `path`, which the watcher hands to the thread it launches, as `pult.threads.launch`'s `path`, which for now also makes a project there that stays after the checkout goes, or in its first message; the same key answers the same path with `created: false`. The first checkout of a large prefix on a cold cache takes minutes, so a handler that creates one sets `deadline`. No call runs the codebase's setup in it: the thread does, as its first step. The checkout stays until the watcher removes it, on the thread's settle say, with `monore.checkouts.remove({ key })`, which refuses, naming why, a checkout that holds an edit, a commit not landed, a conflict or a write that stopped partway.

Each call is named after the tool it mirrors, so what you know of the tools carries over: `pult.threads.launch` is `t3_thread_launch`, `pult.limits.get` is `pult_usage_limits`. The reference below lists every call there is. A tool with no call has none: when a watcher needs one, file a task for it rather than working around it.

## A launched thread's tools

`pult.threads.launch` requires `tools`, the server's tools the thread gets; the thread lists and calls those alone:

- `[]`: none of the server's tools. A thread keeps its harness's own, its shell and file edits, whatever the list.
- A list naming them: `["t3_thread_list", "pult_usage_limits"]`, and the watcher's inline tools.
- `"all"`: every tool of the server's, as a thread started by hand gets, the inline tools of watchers left out.

Name what the thread needs: a thread that only reports back needs nothing but its inline tool.

## Inline tools

A watcher declares a tool of its own at its top level, names it on a launch, and answers its calls with a handler; the worked example below is one.

- `tool(name, { description, input, bound? })`. `input` is what the calling thread passes, a `Schema.Struct`, which is also the JSON Schema its provider is told. The name is letters, digits, `_` and `-`, at most 64, and no tool of the server's has it; two watchers may declare one name only with the same definition.
- `tool.with(value)` binds what a closure would have captured. It travels as data on the launch and comes back with each of that thread's calls, so a restart or an edit loses nothing. `bound` is its shape; where unset, `with` takes any JSON object whose keys are not the input's. A launch names the tool as `reportBack.with(…)`, or as `reportBack` with nothing bound where its `bound` allows none, never by its name as a string.
- Only the thread a launch named the tool for can call it.
- `on(tool, handler)` gets each call as an event of type `pult.tool.<name>`, its `subject` the calling thread's id and its `data` the input with what the launch bound. The handler's return, a JSON object, is the tool's result; nothing returned answers `{}`.
- The call is answered while the thread waits: at most the watcher's deadline, plus the rest of a handler of the watcher already running. It is recorded under `tool <name>` with its result and never redelivered. A handler that throws, runs past its deadline or returns no JSON object answers the thread with the error and raises `pult.watchers.failed`; the thread may call again.

## State

`state` is the watcher's own map from a string key to a JSON value: `get(key)`, `set(key, value)`, `delete(key)` and `values()`, each returning a promise. Its type is the watcher's own and is not checked at run time; values an older version wrote are the watcher's to handle. Type it on the handler's context:

```ts
import { type Context, on, pult, watcher } from "@pult/watcher";

interface Item { readonly task: string; readonly stage: "building" | "reviewing" }

on(pult.threads.settled({}), async (event, { state }: Context<Item>) => {
  const item = (await state.values()).find((each) => each.task === event.subject);
});
```

One handler of a watcher runs at a time. The state lives in a JSON file on the server, never in the Star's folder; `pult_watcher_list` gives its path, and the path of the record.

## The record

For each handled event the runtime keeps the event, the version, the outcome, and every call with its input and its answer, `state` calls included. It keeps the last 1,000 events, one JSON line each.

## Failures

A handler that throws, or runs past its deadline, raises a `pult.watchers.failed` event carrying the watcher, the version, the event, the error and the attempt. The runtime retries nothing: it records the failure and carries on with the next event. Any watcher of the Star may handle failures, the failing one included, and may hand the event back with `pult.events.redeliver({ failure: event.id })`, which delivers it again, out of order:

```ts
on(pult.watchers.failed({ watcher: "charge-builds" }), async (event, { pult }) => {
  if (event.data.attempt < 3) await pult.events.redeliver({ failure: event.id });
});
```

A failure nobody handles is still recorded, and `pult_watcher_list` shows a watcher's last ones. A failure while handling a failure event raises no further event. A version that does not load raises `pult.watchers.loadFailed`, and a lost cursor `pult.watchers.missed`.

## Tests

A watcher's tests are its `*.test.ts` files, anywhere in its folder, and `lib/`'s are its own, which run with each watcher checked beside it. They run only under `pult_watcher_check`, after the typecheck passes, each test with a deadline of a minute. They import the watcher and `@pult/watcher`'s test helpers:

- `test(name, body)` declares a test at the file's top level. It passes unless its body throws; there is no assertion library, so a test throws its own `Error`.
- `fake(answers)` makes a handler's context whose calls act on nothing: each call is answered by its function in `answers.pult` or `answers.monore`, keyed by the call's name (`"threads.launch"`); a call with no answer returns nothing where its result may be empty and throws otherwise. `answers.state` is where its state starts. After the handlers ran, `calls` holds every call made, `state` calls included, as the record keeps them, and `stored` the state's values by key.
- `deliver(watcher, source, data, context, event?)` hands the watcher one event of that source, with that filter, to each of its handlers on it, and throws what a handler throws; `event` sets the envelope's other fields, its `subject` say. Given an inline tool, it calls the tool's handler as a thread's call would, `data` the input with what the launch bound, checked by their shapes, and answers its result, which must be a JSON object.

The worked example below, on a time event, launches a thread with no server tools and one inline tool, and keeps what the thread reports; its tests deliver both.
