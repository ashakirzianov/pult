// Run with `node --test src/connection/movedServer.test.ts`.
import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import { movedToLoopback } from "./movedServer.ts";

const saved = {
  environmentId: "env-a",
  httpBaseUrl: "http://192.168.1.114:3773/",
  wsBaseUrl: "ws://192.168.1.114:3773/",
};
const loopback = {
  httpBaseUrl: "http://127.0.0.1:3773/",
  wsBaseUrl: "ws://127.0.0.1:3773/",
};

/** What answers at each address, by the environment it serves; an address not listed is dead. */
const network = (serving: Record<string, string>) => (httpBaseUrl: string) =>
  Promise.resolve(serving[httpBaseUrl]);

NodeTest.test(
  "a dead address moves to loopback only when this machine serves its environment",
  async () => {
    const moved = (serving: Record<string, string>, from = saved) =>
      movedToLoopback(from, network(serving));

    NodeAssert.deepEqual(await moved({ [loopback.httpBaseUrl]: "env-a" }), loopback);
    // The network gave the old address to another machine's server.
    NodeAssert.deepEqual(
      await moved({ [loopback.httpBaseUrl]: "env-a", [saved.httpBaseUrl]: "env-b" }),
      loopback,
    );

    // The server runs elsewhere, and this machine has none, or one of its own on the port.
    NodeAssert.equal(await moved({}), undefined);
    NodeAssert.equal(await moved({ [loopback.httpBaseUrl]: "env-b" }), undefined);
    // The server was only restarting: its address answers again.
    NodeAssert.equal(
      await moved({ [loopback.httpBaseUrl]: "env-a", [saved.httpBaseUrl]: "env-a" }),
      undefined,
    );
    // Over https the port is a proxy's, and on loopback already there is nowhere to move.
    NodeAssert.equal(
      await moved(
        { "https://127.0.0.1/": "env-a", "http://127.0.0.1/": "env-a" },
        {
          ...saved,
          httpBaseUrl: "https://mac.tail.ts.net/",
          wsBaseUrl: "wss://mac.tail.ts.net/",
        },
      ),
      undefined,
    );
    NodeAssert.equal(await moved({}, { ...saved, ...loopback }), undefined);
  },
);
