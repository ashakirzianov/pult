// Where a saved environment's server answers once its address is dead, apart
// from the workbench so `node --test src/connection/movedServer.test.ts` can run it.
import { isLoopbackHost } from "./pairingLink.ts";

export interface ServerAddress {
  readonly httpBaseUrl: string;
  readonly wsBaseUrl: string;
}

/**
 * The loopback address of an environment whose saved address stopped
 * answering, when its server runs on this machine. A pairing link names the
 * server's address on the network, which the network may change, and a page on
 * the server's own machine (another login's Pult) would dial the old one for
 * ever. None for a server elsewhere, or while the saved address answers, so a
 * restart of the server moves nothing. `identify` names the environment an
 * address serves, sending no credential, or none when nothing answers.
 */
export async function movedToLoopback(
  saved: ServerAddress & { readonly environmentId: string },
  identify: (httpBaseUrl: string) => Promise<string | undefined>,
): Promise<ServerAddress | undefined> {
  const url = new URL(saved.httpBaseUrl);
  // A server reached over https is behind a proxy or a tunnel, whose port is not its own.
  if (url.protocol !== "http:" || isLoopbackHost(url.hostname)) return undefined;
  const loopback = {
    httpBaseUrl: onLoopback(saved.httpBaseUrl),
    wsBaseUrl: onLoopback(saved.wsBaseUrl),
  };
  if ((await identify(loopback.httpBaseUrl)) !== saved.environmentId) return undefined;
  if ((await identify(saved.httpBaseUrl)) === saved.environmentId) return undefined;
  return loopback;
}

function onLoopback(address: string): string {
  const url = new URL(address);
  url.hostname = "127.0.0.1";
  return url.toString();
}
