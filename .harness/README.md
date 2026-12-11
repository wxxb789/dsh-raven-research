# Harness

One command answers whether this tree passes:

```bash
pnpm run check
```

It runs `bun run .harness/check.ts`, which resolves the repository root from its own
file (`import.meta.url`), so it works from the repo root, any subdirectory, or `$TEMP`.
The harness is strict TypeScript executed by Bun; run it through Bun 1.4.5 or newer.

## Commands

| Command | Effect |
| --- | --- |
| `pnpm run check` | Run every required check in declared order. |
| `pnpm run check -- --list` | Print the registry, groups, and resolved root without executing; cannot combine with `--json` or `--group`. |
| `pnpm run check -- --json` | Emit one JSON object (`schema_version: 1`) instead of human lines. |
| `pnpm run check -- --group <name>` | Run one group's checks, still in declared order; repeating `--group` is an error. |
| `bun test` | Run the harness self-tests directly (`bunfig.toml` scopes discovery to `.harness/tests/`). |

Unknown flags or groups print usage to stderr and exit `2` before any check runs.
Exit codes: `0` pass, `1` any check failed, `2` bad invocation or harness setup error.

## Registry and groups

Declared order is execution order. `build` precedes `test` because the Vitest suite
imports `lib/client.js`; a missing build would fail those tests instead of proving behavior.

| Group | Checks |
| --- | --- |
| `static` | `lint`, `typecheck`, `eol`, `eval-integrity` |
| `build` | `build` |
| `test` | `build`, `test` |
| `harness` | `harness-self-test`, `packaging` |

The default run is all eight checks. `eol` asserts `git ls-files --eol` has zero
`i/crlf` or `i/mixed` tracked files. `packaging` runs `pnpm pack --dry-run --json`
and fails if the published tarball contains any path under `.harness/`; it also
rejects a missing, empty, broad, or `.harness`-bearing `package.json` `files` allowlist.

## Statuses and verdict

Checks report `PASS`, `FAIL`, `SKIP`, or `BOUNDARY`. Every registry check is
required: a required `SKIP` or `BOUNDARY` is rewritten to `FAIL` before the
verdict, and a run with zero executed checks is `FAIL`. There are no waivers or
optional checks in this repository.

Human output is bounded: at most 40 lines per failing check and 200 overall, with
the tail retained because most tools put the actionable error last. The final line
is `GATE: PASS`, `GATE: PASS (partial: <ids>)`, or `GATE: FAIL`. `--json` keeps
the same exit codes and emits:

```json
{"schema_version": 1, "ok": true, "partial": [], "checks": [{"id": "lint", "status": "PASS", "detail": "oxlint clean", "ms": 412}]}
```

## CI wiring

`.github/workflows/ci.yml` installs Bun with `oven-sh/setup-bun` pinned to a full
commit SHA, then runs `pnpm run check` once per Node matrix entry and does not
restate individual checks. The separate `pack` job still runs `pnpm run test:pack`
because it needs public registry access, which the development machine may not
have. `harness-self-test` (`bun test`, scoped by `bunfig.toml`) proves runner plumbing,
parses the real workflow YAML with the `yaml` devDependency to assert CI parity,
and exercises the packaging allowlist guard. The `packaging` check is the
producer-real proof: it inspects the actual dry-run tarball inventory.

## Platform notes

- The harness never uses `shell: true`: commands use argv arrays with
  `shell: false`. Windows `.cmd` shims run through an explicit
  `cmd.exe /d /s /c` argv, and executables resolve through `PATHEXT`
  (`pnpm.cmd`, not a guessed `.exe`).
- Repo root and paths are canonicalized with `realpathSync.native`, so 8.3 short
  paths (`RUNNER~1`) compare correctly. Timed-out children are killed as a tree
  (`taskkill /T /F` on Windows, process group signals elsewhere) with a bounded
  fallback deadline.
- Child `\r\n` is normalized to `\n` before output, parsing, or truncation.
- The runner has no third-party runtime dependencies; `yaml` is a devDependency
  for the CI-parity self-test and `@types/bun` supplies the `bun:test` typings.
