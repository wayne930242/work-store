# @weihung1017/work-store

The local work store that sb's pool and ttt share: one JSON record per piece of work on this computer. A record holds what the work is, its state and holder, what it waits on and until when, its links, and the remote ticket it is bound to. sb and ttt never read each other's files; they meet only here.

Zero runtime dependencies, ESM, Node 18 or newer.

## Where the data lives

```
<configHome>/projects/<sha256(project root)>/work/
  store.json  counter.json  records/<uid>.json  archive/<uid>.json  tombs.json  locks/
```

`configHome` is ttt's own: `TTT_CONFIG_HOME`, else `%APPDATA%\ttt` on Windows, else `$XDG_CONFIG_HOME/ttt`, else `~/.config/ttt`. The project root is the main checkout. Every linked worktree, every submodule checkout and every submodule worktree maps to the superproject, so they all share one store. The exception is a submodule whose main checkout holds its own `.ttt/` folder, which is a separate ttt workspace. That checkout is the root, and the submodule's linked worktrees map to it, even though they have no `.ttt/` of their own (it is often gitignored). The checkout is found from `core.worktree`, read from `config.worktree` first and then `config`, or else from the path the superproject's `.gitmodules` gives the module. It is found from files alone, without spawning `git`. Set `TTT_CONFIG_HOME` in your login environment, not just one shell: the sb server and ttt must see the same value, or they find different stores.

Folders are mode 0700 and files 0600. Writes go to a temporary file and are renamed into place. Each record has its own lock folder, and a lock is taken over only from a dead owner, never because it is old.

An owner is dead when its pid is gone, or when the pid now belongs to another process. The second case is not checked by the sync store at `waitMs: 0`. It compares the start recorded in the lock with the start of the process there now. On Linux that is the boot id and start tick from `/proc`, which a wall-clock correction does not move. On macOS it is the start time `ps` prints. Windows has no reading. A start that cannot be read, or that is of another kind, never makes an owner dead.

On Linux, a lock left by a crashed 0.2.2 or older process holds a `ps` time, which is not trusted. If another process has reused that pid, the lock stays held until that process ends. The `StoreBusy` message names the lock's folder: once you know that no process of the older version is still using the store, remove the folder by hand, and `<lock>.break` beside it if there is one.

The other way round, a 0.2.2 or older process on Linux never takes over a newer version's lock while its pid runs, even if another process has reused the pid. A call from the newer version that waits clears it.

## API

```ts
import { openStore, storeDirFor } from "@weihung1017/work-store";
import { claimOp, blocks, claimable, linkStateFrom, isRefusal } from "@weihung1017/work-store/rules";

const { root, dir } = storeDirFor(process.cwd());
const store = openStore(dir, { waitMs: 2000 });
store.init({ root });
const r = store.create("pool", { local: { state: "open", title: "Port the parser" } });
store.transact(r.uid, "pool", (rec) => {
  const next = claimOp(rec, { kind: "session", session: "01a2…" }, { now: Date.now(), link: linkStateFrom(store.list().records, store.tombs()) });
  return isRefusal(next) ? undefined : next;
});
```

- `.` exports everything: `openStore` / `openStoreAsync` (`info`, `init`, `setPrefix` (with `{ realias: true }` to re-alias every record; that run holds every record's lock, so a `waitMs: 0` caller gets `StoreBusy` until it ends. Its counter and second-pass locks wait at least 2 s whatever `waitMs` is. If it still throws `StoreBusy` after the prefix has switched, run it again: the rerun re-aliases the records left on the old prefix), `setRemoteKeys`, `setBinding`, `setExt`, `updateExt` (its callback may not write `store.json`), `list`, `tombs`, `linkStates`, `get`, `create` (with an optional `before(uid)` hook), `exclusive` (a synchronous callback under the store lock; a migration uses the sync store with an explicit `waitMs`, and the lock does not block other processes' `create` or `transact`), `transact`, `transactSteps`, `sweep`), the location helpers (`configHome`, `projectRoot`, `storeKey`, `storeDirFor`), `procStart` (the start time `ps` prints; on Linux it changes with a clock correction, so do not use it to tell a reused pid), and the errors (`StoreBusy`, `OwnershipError`, `BadRecordError`, `StoreRefused`, `StepRefused`).
- `./rules` is the pure part. Nothing it imports touches a `node:` module: the types, `validate`, `allowed` (field ownership), `blocks`/`claimable`/`linkStateFrom`, the ops (`claimOp`, `releaseOp`, `untilOp`, `bindOp`, `shelveOp`, `reopenOp`, `handOp`), the time-block machine (`phase`, `step`, `TIME_BLOCK`), the ids (`parseLink`, `resolveBare`, `refuseCrossSource`), and the sources (`SOURCES`, `targetProblem`).
- A remote ticket's `source` is `linear`, `github`, `gitlab`, `trello` or `itsaplan` (It's a Plan, 0.3.0). An `itsaplan` target, in a record's `remote` and in a binding, names the site and the project as `<site>/<project>`: the API root without its scheme, then the project ref (`plan.example.com/api/acme.MKT`), with ticket ids `<KEY>-<number>`. `validate` and `setBinding` refuse an `itsaplan` target of any other shape; other sources' targets are any non-empty string.
- `transact(uid, writer, fn)` hands `fn` a deep clone and writes nothing when `fn` changed a field that the writer (`pool`, `mirror`, `watch`, `ttt`, `sync`) does not own. Unknown fields at any level pass through unchanged.
- `local.reach: "offered"` (0.2.1) marks work offered to named sessions only, not to the board. `list()` and `get()` leave such a record out unless the caller passes `reach: true`. `blocks` gives `reach` to every claimant except a session in `ctx.offered`; a person or device is always blocked, and `approvedBy` never lifts it. Only `pool` sets it, at create or on an open record, and nobody removes it. It cannot sit with a `remote`, a `for {user}` or a user holder. To `ttt` and `sync` such a record is absent (`transact` returns `undefined`), only the session the ctx names may claim it, and it is handed only to a session. `linkStates()` gives every reader the link states of all records, offered ones included, without their content.
- `transactSteps(uid, writer, steps)` runs a chain of ops (say, unshelve and then claim) under one lock. It checks every intermediate record and writes only the last one; if any step is refused, it writes nothing and names that step.
- The sync API never sleeps. A busy lock is retried until `waitMs` (default 0) runs out, then `StoreBusy` is thrown. The async API sleeps 50 ms between tries, for up to `waitMs` (default 10 000). It retries only the store's own busy locks: a `StoreBusy` thrown inside a `transact` callback is passed through, and the callback is not run again.

The design is in pi-straw-boss `docs/specs/2026-12-11-work-store.md`.

## Development

```bash
npm ci
npm run check   # typecheck, all tests (node:test), and test:package against the packed tarball
```

MIT License.
