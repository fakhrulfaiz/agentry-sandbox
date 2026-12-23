# Snapshots

A snapshot is a saved copy of a sandbox. It outlives the sandbox. Put it back into the sandbox, or start a new one from it.

On the page: **Snapshot** in a sandbox, and **Snapshots** for all of them, where you can also download one. From a program:

| Request | |
|---|---|
| `POST /v1/sandboxes/{id}/snapshots` | Answers 202; ask `GET /v1/snapshots/{id}` until it is `ready` or `failed` |
| `POST /v1/sandboxes/{id}/restore` with `{ "snapshot": "..." }` | Replaces the files of the sandbox |
| `POST /v1/sandboxes` with `snapshot` | A new sandbox from it |
| `GET /v1/snapshots`, `DELETE /v1/snapshots/{id}` | List and delete |
| `GET /v1/snapshots/{id}/download`, `POST /v1/snapshots/import` | Move one to another service |

## Three levels

| Level | Has | Where |
|---|---|---|
| `workspace` | The files of the workspace | Every place; can be put back on any other place |
| `disk` | The whole disk, with everything installed | Docker places and E2B; only on the place that made it |
| `memory` | The disk and the running programs | E2B only |

- The sandbox keeps running while its workspace is copied, so stop it first when files must match each other exactly.
- A `disk` snapshot at Docker is an image and a volume on that machine. At E2B, putting one back makes a new E2B sandbox; this was tested only against a stand-in.
- A [full virtual machine](using.md#a-full-virtual-machine) has only `workspace` snapshots.
- Deleting a sandbox keeps its snapshots. A save that was interrupted is marked failed at the next start.

## Settings

| Setting | Default | |
|---|---|---|
| `AGENTRY_SANDBOX_SNAPSHOT_DIR` | unset | folder on the service host for workspace snapshots; unset: workspace snapshots answer 400 `snapshots_off` (unless the place makes its own) |
| `AGENTRY_SANDBOX_SNAPSHOT_MAX_MB` | `2048` | a workspace snapshot larger than this fails |
| `AGENTRY_SANDBOX_SNAPSHOT_IMPORT_MAX_MB` | `2048` | the largest snapshot archive `POST /v1/snapshots/import` takes (413 beyond; also 413 when it unpacks to over four times this) |
| `AGENTRY_SANDBOX_SNAPSHOT_DAYS` | `30` | the sweep deletes older snapshots; `0` keeps them until deleted |
| `AGENTRY_SANDBOX_MAX_SNAPSHOTS_PER_OWNER` | `10` | saving or ready snapshots per owner (429 beyond) |
