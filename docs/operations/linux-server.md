# Pult's server on a Linux machine

`scripts/linux-server.sh` builds Pult's server from the checkout it sits in and runs it as a systemd user service, `pult-server`, with no desktop and nobody signed in. Nothing is published: the machine builds what it runs.

It needs systemd, [Vite+](https://viteplus.dev/guide/) (`vp`, which brings the pinned Node and pnpm), Rust's `cargo`, `python3`, `make` and `g++` for the native modules, and `curl`.

## Install

```sh
scripts/linux-server.sh install --host 127.0.0.1
```

`--host` is the address the server listens on, `127.0.0.1` when it is not given, so only the machine itself reaches it. `--port` (3773) and `--base-dir` (`~/.t3`) are the other two. To change the host or the port, run `install` again with all of them; the base dir stays the one of the first install.

The build is copied to `~/.local/share/pult-server/versions/<changeset>`, with its own Node, and the link `current` beside `versions` names the one in use, so a build in the checkout never touches the running server. The log is `journalctl --user -u pult-server`; it holds the one-time pairing link each start prints.

**Never run `t3 service install` or `t3 up` on the machine:** they install T3 Code's own release, without Pult's plugin.

## Update

```sh
monore goto && scripts/linux-server.sh update
```

`monore goto` moves the checkout to `main`'s tip, under the machine's monore login. The update builds beside the running server, then stops it, copies its database, points `current` at the new build and starts it. **The restart ends every running turn**, so pick the moment. It may be run from a thread or a terminal of the server it restarts: the switch runs in a unit of its own, `pult-server-switch`, whose log says how it ended (`journalctl --user -u pult-server-switch`).

## Go back by hand

The build before the last update stays, named by the link `previous`, and so does the database as it was then, in `database`. What the server wrote since is lost:

```sh
cd ~/.local/share/pult-server && . ./settings && ls database/statev2.sqlite && systemctl --user stop pult-server && ln -sfn "$(readlink previous)" current &&
  rm "$PULT_SERVER_BASE_DIR"/userdata/statev2.sqlite* && cp database/* "$PULT_SERVER_BASE_DIR"/userdata/ && systemctl --user start pult-server
```
