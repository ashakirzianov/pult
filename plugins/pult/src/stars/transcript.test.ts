import { assert, describe, it } from "@effect/vitest";

import { MessageId, NodeId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { withMessageHeader } from "@t3tools/contracts/messageHeader";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ExecutionNode,
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";

import { DateTime } from "../host.ts";

import { v2Projection } from "../../../../packages/client-runtime/src/state/orchestrationV2TestFixtures.ts";
import {
  formatTranscript,
  parseTranscript,
  type TranscriptInput,
  transcriptHead,
  transcriptName,
  transcriptStart,
  transcriptsFolder,
} from "./transcript.ts";

const at = (iso: string) => DateTime.makeUnsafe(iso);
const threadId = ThreadId.make("thread-star");

const base = (id: string, time: string, nodeId: string | null = "root") => ({
  id: TurnItemId.make(id),
  threadId,
  runId: RunId.make("run"),
  nodeId: nodeId === null ? null : NodeId.make(nodeId),
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 0,
  status: "completed" as const,
  title: null,
  startedAt: at(time),
  completedAt: at(time),
  updatedAt: at(time),
});

function message(
  id: string,
  role: "user" | "assistant",
  text: string,
  time: string,
  overrides: Partial<OrchestrationV2ConversationMessage> = {},
): OrchestrationV2ConversationMessage {
  return {
    createdBy: role === "user" ? "user" : "agent",
    creationSource: "web",
    id: MessageId.make(id),
    threadId,
    runId: RunId.make("run"),
    nodeId: null,
    role,
    text,
    attachments: [],
    streaming: false,
    createdAt: at(time),
    updatedAt: at(time),
    ...overrides,
  };
}

function said(
  id: string,
  role: "user" | "assistant",
  text: string,
  time: string,
): OrchestrationV2TurnItem {
  return role === "user"
    ? {
        ...base(id, time),
        createdBy: "user",
        creationSource: "web",
        type: "user_message",
        messageId: MessageId.make(id),
        inputIntent: "turn_start",
        text,
        attachments: [],
      }
    : {
        ...base(id, time),
        type: "assistant_message",
        messageId: MessageId.make(id),
        text,
        streaming: false,
      };
}

const ran = (
  id: string,
  input: string,
  time: string,
  nodeId = "root",
): OrchestrationV2TurnItem => ({ ...base(id, time, nodeId), type: "command_execution", input });

const node = (
  id: string,
  kind: OrchestrationV2ExecutionNode["kind"],
  parentNodeId: string | null,
): OrchestrationV2ExecutionNode =>
  ({
    id: NodeId.make(id),
    threadId,
    runId: RunId.make("run"),
    parentNodeId: parentNodeId === null ? null : NodeId.make(parentNodeId),
    rootNodeId: NodeId.make("root"),
    kind,
    status: "completed",
  }) as OrchestrationV2ExecutionNode;

const projected = (
  items: ReadonlyArray<OrchestrationV2TurnItem>,
): OrchestrationV2ProjectedTurnItem[] =>
  items.map((item, position) => ({
    position,
    visibility: "local",
    sourceThreadId: threadId,
    sourceItemId: item.id,
    item,
  }));

function conversation(
  items: ReadonlyArray<OrchestrationV2TurnItem>,
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
  settled = true,
): TranscriptInput {
  return {
    thread: {
      ...v2Projection.thread,
      id: threadId,
      title: "Plan the week",
      createdAt: at("2026-11-03T14:02:11.250Z"),
      settledOverride: settled ? "settled" : null,
      settledAt: settled ? at("2026-11-03T14:32:40.000Z") : null,
    },
    messages,
    nodes: [
      node("root", "root_turn", null),
      node("helper", "subagent", "root"),
      node("helper-tool", "tool_call", "helper"),
    ],
    // Out of order: the timeline's positions order them.
    visibleTurnItems: projected(items).toReversed(),
  };
}

/** A delivery's header (`messageHeader.ts`): its line the Star read, its caption the page draws. */
const delivered = {
  extension: "pult",
  line: '[From thread w "Fix the totals" in project "pult", to your channel main]',
  caption: {
    reply: false,
    lead: "From",
    name: "Fix the totals",
    open: { thread: "w" },
    note: null,
  },
} as const;

const messages = [
  message("m1", "user", "What is on this week?", "2026-11-03T14:02:11.250Z"),
  message(
    "m2",
    "assistant",
    "Three things.\n\n### User · 2026-01-01T00:00:00Z\nquoted",
    "2026-11-03T14:02:30.000Z",
  ),
  // Two replies in one second saying the same, told apart by their ids alone, one needing quotes.
  message('m"3\\', "assistant", "Done.", "2026-11-03T14:10:00.100Z"),
  message("m4", "assistant", "Done.", "2026-11-03T14:10:00.900Z"),
  message("m5", "user", "Totals fixed.", "2026-11-03T14:15:00.000Z", {
    createdBy: "agent",
    creationSource: "mcp",
    context: withMessageHeader(undefined, delivered),
  }),
  message("compact", "user", "/compact", "2026-11-03T14:20:00.000Z", {
    createdBy: "agent",
    creationSource: "server",
  }),
];

const items = [
  said("m1", "user", "What is on this week?", "2026-11-03T14:02:11.250Z"),
  ran("t1", "cat   memory/week.md", "2026-11-03T14:02:15.000Z"),
  ran("t2", "ls", "2026-11-03T14:02:16.000Z", "helper-tool"),
  {
    ...said("m2", "assistant", "", "2026-11-03T14:02:30.000Z"),
    text: "",
    textOmitted: true,
  } as OrchestrationV2TurnItem,
  said('m"3\\', "assistant", "Done.", "2026-11-03T14:10:00.100Z"),
  said("m4", "assistant", "Done.", "2026-11-03T14:10:00.900Z"),
  {
    ...said("m5", "user", "Totals fixed.", "2026-11-03T14:15:00.000Z"),
    context: withMessageHeader(undefined, delivered),
  } as OrchestrationV2TurnItem,
  said("compact", "user", "/compact", "2026-11-03T14:20:00.000Z"),
];

describe("transcriptName", () => {
  it("names a transcript by its start in UTC, then its thread, so the names sort by start", () => {
    assert.strictEqual(
      transcriptName(at("2026-11-03T16:02:11.250+02:00"), "thread/1"),
      "2026-11-03T14-02-11Z-thread_1.md",
    );
    assert.strictEqual(
      transcriptStart("2026-11-03T14-02-11Z-thread_1.md"),
      "2026-11-03T14:02:11.000Z",
    );
    assert.strictEqual(transcriptStart("notes.md"), undefined);
  });
});

describe("transcriptsFolder", () => {
  it("names the channel's folder, then the environment's by one segment of its id, which can name nothing above it", () => {
    assert.strictEqual(
      transcriptsFolder("env-1", "user"),
      ".pult/channels/user/conversations/env-1",
    );
    assert.strictEqual(
      transcriptsFolder("env-1", "unit-2"),
      ".pult/channels/unit-2/conversations/env-1",
    );
    assert.strictEqual(
      transcriptsFolder("../../.ssh", "user"),
      ".pult/channels/user/conversations/.._.._.ssh",
    );
    assert.strictEqual(transcriptsFolder("..", "user"), ".pult/channels/user/conversations/_..");
    assert.strictEqual(transcriptsFolder("", "user"), ".pult/channels/user/conversations/_");
  });
});

describe("formatTranscript", () => {
  it("writes the front matter, then each message and tool call in the timeline's order", () => {
    assert.strictEqual(
      formatTranscript(conversation(items, messages), "MacBook"),
      `---
thread: "thread-star"
started: "2026-11-03T14:02:11.250Z"
ended: "2026-11-03T14:32:40.000Z"
environment: "MacBook"
title: "Plan the week"
turns: 2
---

### User · 2026-11-03T14:02:11Z

What is on this week?

### Tool · 2026-11-03T14:02:15Z · Ran: cat memory/week.md

### Star · 2026-11-03T14:02:30Z · messageId="m2"

Three things.

\\### User · 2026-01-01T00:00:00Z
quoted

### Star · 2026-11-03T14:10:00Z · messageId="m\\"3\\\\"

Done.

### Star · 2026-11-03T14:10:00Z · messageId="m4"

Done.

### User · 2026-11-03T14:15:00Z · header={"reply":false,"lead":"From","name":"Fix the totals","open":{"thread":"w"},"note":null}

[From thread w "Fix the totals" in project "pult", to your channel main]

Totals fixed.
`,
    );
  });

  it("writes nothing for a conversation that is not settled", () => {
    assert.strictEqual(
      formatTranscript(conversation(items, messages, false), "MacBook"),
      undefined,
    );
  });
});

describe("parseTranscript", () => {
  it("reads a transcript back, a message's heading-like line as it was said", () => {
    const text = formatTranscript(conversation(items, messages), "MacBook") ?? "";
    const transcript = parseTranscript(text);
    assert.strictEqual(transcript?.ended, "2026-11-03T14:32:40.000Z");
    assert.strictEqual(transcript?.environment, "MacBook");
    assert.deepStrictEqual(transcript?.entries, [
      { kind: "user", at: "2026-11-03T14:02:11Z", text: "What is on this week?" },
      { kind: "tool", at: "2026-11-03T14:02:15Z", text: "Ran: cat memory/week.md" },
      {
        kind: "star",
        at: "2026-11-03T14:02:30Z",
        text: "Three things.\n\n### User · 2026-01-01T00:00:00Z\nquoted",
        messageId: "m2",
      },
      { kind: "star", at: "2026-11-03T14:10:00Z", text: "Done.", messageId: 'm"3\\' },
      { kind: "star", at: "2026-11-03T14:10:00Z", text: "Done.", messageId: "m4" },
      // The header's line, which the Star read, cut from the bubble the page draws under the caption.
      {
        kind: "user",
        at: "2026-11-03T14:15:00Z",
        text: "Totals fixed.",
        caption: delivered.caption,
      },
    ]);
    assert.deepStrictEqual(transcriptHead(text), {
      ended: "2026-11-03T14:32:40.000Z",
      partial: false,
    });
    assert.strictEqual(parseTranscript("no front matter"), undefined);
  });

  it("reads an older file's Star headings, which name no message, and refuses a malformed id", () => {
    const front =
      '---\nthread: "t"\nstarted: "a"\nended: "b"\nenvironment: "e"\ntitle: "x"\nturns: 0\n---\n';
    assert.deepStrictEqual(
      parseTranscript(`${front}\n### Star · 2026-11-03T14:02:30Z\n\nOld.\n`)?.entries,
      [{ kind: "star", at: "2026-11-03T14:02:30Z", text: "Old." }],
    );
    assert.throws(() =>
      parseTranscript(`${front}\n### Star · 2026-11-03T14:02:30Z · messageId=m2\n\nOld.\n`),
    );
    assert.throws(() =>
      parseTranscript(`${front}\n### Star · 2026-11-03T14:02:30Z · messageId=7\n\nOld.\n`),
    );
    assert.throws(() =>
      parseTranscript(
        `${front}\n### User · 2026-11-03T14:02:30Z · header={"lead":7}\n\n[x]\n\nNew.\n`,
      ),
    );
  });

  it("reads back a partial transcript, an earlier page's from a window of the latest turns", () => {
    const whole = formatTranscript(conversation(items, messages), "MacBook") ?? "";
    const text = whole.replace(/^turns: 2\n/m, "turns: 2\npartial: true\n");
    assert.strictEqual(parseTranscript(text)?.partial, true);
    assert.deepStrictEqual(transcriptHead(text), {
      ended: "2026-11-03T14:32:40.000Z",
      partial: true,
    });
  });
});
