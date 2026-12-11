# Harness

One command answers whether this tree passes: `pnpm run check` (`bun run .harness/check.ts`).
It resolves the repo root from `import.meta.url` (works from root, subdirs, or `$TEMP`) and
runs on Bun 1.4.5+ with strict TypeScript and zero third-party harness dependencies.

## Commands

| Command | Effect |
| --- | --- |
| `pnpm run check` | Run all checks in declared order. |
| `pnpm run check -- --list` | Print registry, groups, and resolved root without running. |
| `pnpm run check -- --json` | Emit one JSON object (`schema_version: 1`) instead of human lines. |
| `pnpm run check -- --group <name>` | Run one group's checks in declared order. |
| `bun test` | Run parallel harness self-tests (`bunfig.toml` scopes to `.harness/tests/`). |

Exit codes: `0` pass, `1` check failure, `2` usage/setup error (stderr, runs nothing).

## Registry and groups

Declared order is execution order (`build` precedes `test` because Vitest loads `lib/client.js`):

| Group | Checks |
| --- | --- |
| `static` | `lint`, `typecheck`, `eol`, `lockfile-hygiene`, `secrets`, `eval-integrity` |
| `build` | `build` |
| `test` | `build`, `test` |
| `harness` | `harness-self-test`, `packaging` |

- `eol`: `git ls-files --eol -z` must report >0 tracked files and zero `i/crlf`/`i/mixed`.
- `lockfile-hygiene`: guards committed lockfiles against corporate mirrors and `sha1-` hashes.
- `secrets`: runs `gitleaks` with `.gitleaks.toml` (`SKIP` locally if missing, `FAIL` in CI).
- `packaging`: validates `package.json` `files` and runs `pnpm --config.ignore-scripts=true pack --dry-run --json` to prove `.harness/` is absent without re-running `prepack`.

## Statuses, waivers, and verdict

Statuses: `PASS`, `FAIL`, `SKIP`, `BOUNDARY`. All checks are required except `secrets` when
`CI` is unset (missing local `gitleaks` emits `GATE: PASS (partial: secrets)`). Required
`SKIP`/`BOUNDARY` rewrites to `FAIL`; zero executed checks is `FAIL`. No waivers exist.

Human output bounds failures to 40 lines/check and 200 total (tail retained). `--json` emits:

```json
{"schema_version": 1, "ok": true, "partial": [], "checks": [{"id": "lint", "status": "PASS", "detail": "oxlint clean", "ms": 412}]}
```

## CI wiring

Both `.github/workflows/ci.yml` and `.github/workflows/release.yml` SHA-pin every third-party
action, pin `bun-version: '1.4.5'`, install pinned `gitleaks` via
`bun run .github/scripts/install-gitleaks.ts`, and invoke the full `pnpm run check` once
(groups above are local developer subsets, asserted complete by `ci-parity`). The separate
`pack` job runs `pnpm run test:pack` (needs public registry access).

## Platform notes

- Spawns via `Bun.spawn` (`windowsHide: true`, no `shell: true`; `.cmd`/`.bat` wrapped via
  explicit `ComSpec /d /s /c` + `windowsVerbatimArguments`), temp-file stdio capture via
  `Bun.file().slice()`, `PATHEXT`/`Bun.which`, and `taskkill /T /F` or POSIX group `SIGKILL`.
- `secrets` requires `.gitleaks.toml` and scans git working-tree files only (no gitignored dirs).
- Paths canonicalize via `realpathSync.native` (8.3 short-path safe); CRLF normalizes to LF.
- CI runs on Linux (`ubuntu-latest`); Windows behavior is verified locally and via self-tests.
