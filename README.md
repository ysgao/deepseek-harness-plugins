# deepseek-harness-plugins

Out-of-tree [`dsh`](https://github.com/deepseek-ai/deepseek-harness) plugin
bundles, developed against a pinned `deepseek-ai/deepseek-harness` submodule
instead of a fork.

[`CONSTITUTION.md`](CONSTITUTION.md) holds the rules this repo does not
trade away — read it before a non-trivial change.
Four independent bundles live here — see [`ARCHITECTURE.md`](ARCHITECTURE.md)
for the full package inventory, the seam each package registers into, and
the design rationale:

- **`packages/workspace-git/`** — File manager sidebar (file tree, preview,
  in-app edit, side-by-side git diff) and its git status/commit/fetch/pull
  -rebase/push actions.
- **`packages/anthropic-subscription/`** — Anthropic subscription
  authorization, in the CLI and in Settings > Models.
- **`packages/terminal/`** — Bottom terminal panel (`node-pty`-backed,
  multi-tab). An in-repo fork of the third-party npm package
  `dsh-plugin-terminal`, not of `deepseek-harness` itself — see its own
  `README.md` for what was changed and why (an unauthenticated-shell-access
  bug and a broken `node-pty` prebuild in the upstream version). Optional —
  see "Running" below; `pnpm run build` does not install or reinstall it.
- **`packages/mcp-connector/`** — MCP connectors, including remote servers
  behind OAuth 2.0. A superset of `@deepseek-ai/dsh-mcp-client` (same stdio
  and static-header transports, same config, same tool names) plus an
  authorization-code flow with unattended token refresh, a durable connector
  registry, a Settings page, and a `--json` CLI an agent can drive. A server
  needing an API token names a credential rather than storing one, so the
  settings document holds no secrets; one offering dynamic client registration
  needs no console work at all.

## Getting started

```sh
git clone --recurse-submodules <this repo>
cd deepseek-harness-plugins
pnpm install
```

`pnpm install` also runs `scripts/install-git-hooks.mjs`, which points this
clone's `core.hooksPath` at the tracked `.githooks/` directory so the
Article II pre-commit gate is active without a separate setup step. It sets
one git config key and nothing else; if your clone already has a
`core.hooksPath`, it says so and leaves it alone rather than taking your
hooks over — then the gate is only `pnpm run check:vendor`, run by hand. It
never fails an install.

`packages/_vendor/deepseek-harness` is a git submodule pinned to
`deepseek-ai/deepseek-harness`, unmodified — and enforced as such, not just
asked for. `pnpm run check:vendor` fails if the vendor working tree is dirty
or if the submodule pin has moved away from `vendorPin` in
`scripts/replacement-parity.json`, `.claude/settings.json` denies
`Edit`/`Write` under `packages/_vendor/**`, and the pre-commit hook above runs
the check on every commit. [`CONSTITUTION.md`](CONSTITUTION.md) Article II
says why, and what to do instead (Article III: a replacement, in this repo's
own packages). `pnpm-workspace.yaml` folds it
into this workspace so `workspace:^` dependencies on `@deepseek-ai/dsh-*`
resolve against real upstream sources (those packages are not published to
npm). It's nested under `packages/` rather than a sibling `vendor/`
directory for a load-bearing reason — see "Dependency source" in
`ARCHITECTURE.md`.

Build the vendored submodule (host libraries, client libraries, and the
`apps/web` frontend) from the workspace root:

```sh
pnpm run build:vendor
```

That goes through `scripts/build-vendor.mjs` rather than calling `pnpm
--dir ... run build` directly. The vendor has its own workspace and
lockfile, so `pnpm run` inside it auto-installs, and that install fires the
vendor's `postinstall` lefthook installer, which aborts on any checkout
where the git dir is a submodule's (`cannot enable
extensions.worktreeConfig while core.worktree is in the common config`).
The wrapper sets `CI=true`, the installer's own early exit; the hooks it
would install have no work to do here, since nothing in this repo ever
commits to the vendor. The file explains it at length.

If `build:vendor` fails in some other way, check the submodule is actually
at the pinned commit first — a stale checkout is the usual cause:

```sh
git submodule update --init --recursive packages/_vendor/deepseek-harness
```

`build-vendor.mjs`'s preflight can also refuse with "stale local state left
over from a previous vendor pin", naming directories like
`packages/api/.claude`. `git checkout`/`submodule update` only touch tracked
files, so a `.claude` settings/session directory an agent left behind from
running with its working directory inside a vendor package folder survives
a pin bump untouched — it's git-ignored, not tracked, so nothing about
moving the pin removes it. tsdown's workspace glob (`packages/*/*`) still
finds it on disk and chokes on it (no `package.json`). The preflight prints
the exact fix, which only deletes git-ignored, untracked content and never
touches a tracked vendor file (Article II-safe):

```sh
git -C packages/_vendor/deepseek-harness clean -fdX -- <paths it lists>
```

It shouldn't recur unless something again runs an agent session with its
working directory inside `packages/_vendor/deepseek-harness/packages/*/*` —
avoid that rather than pre-emptively deleting `.claude` anywhere; this
repo's own top-level `.claude/settings.json` and the vendor's own
`.claude/skills` are tracked files, not stray state.

Then build this repo's own plugin packages:

```sh
pnpm run build   # tsc -b + tsdown, host then client, then install:plugins
```

`build` ends by running `pnpm run install:plugins`
(`scripts/install-plugins.mjs`), which adds every bundle below that the
`web` profile doesn't have yet — through the same `./dsh plugin --profile
web add <path>` documented under "Running", in the order that section
requires, and nothing else. It is idempotent (a profile that already has
all of them is a no-op), honors `DSH_HOME`, and skips itself entirely when
`CI` is set. A bundle built but never installed is invisible in the app
with nothing in the build output to say why; this closes that gap. It also
fails the build if an install drops a bundle it wasn't asked to touch —
`dsh plugin add` reconciles the whole layer list against installed state and
silently unlists anything it can't resolve. Pass `--profile <name>` or
`--dry-run` when running it directly:

```sh
node scripts/install-plugins.mjs --profile web-verify --dry-run
```

**An install only reaches a running app on its next boot.** `dsh`'s
`patchReload: "live"` covers the profile's own `cordis.patch.yml`, not its
`dsh.profile.bundles` list, so restart any live `./dsh --profile web` after
a build that installed something (the script says when it did).

## Running

**Don't rely on a bare `dsh` from your `PATH`** — a globally-linked `dsh`
(from an unrelated project, a different checkout) may exist on the same
machine, and there is no reliable way to tell which one a bare `dsh`
resolves to from the command name alone. This repo ships its own
unambiguous entry point instead: `./dsh` at the repo root always resolves
to this repo's own built CLI (`packages/_vendor/deepseek-harness/apps/cli/
lib/bin.js`) via its own script location, never via `$PATH` — run it from
anywhere as `./dsh` (repo root) or the script's full path.

Install a bundle into a profile with `./dsh plugin --profile <name> add
<path>` (nothing here is published to npm, so pass this repo's own
absolute package paths). `pnpm run build` already does exactly this for the
`web` profile; the commands below are that same install path by hand, for
any other profile name and for reading what the build does. `web` is one of
the profile names `dsh` knows how to auto-initialize from a shipped template
(already including `@deepseek-ai/dsh-base`/`@deepseek-ai/dsh-web-app`) on
first use, so the first `plugin add` against it is enough to bring the whole
profile up:

```sh
./dsh plugin --profile web add "$(pwd)/packages/workspace-git/bundle-workspace-git"
./dsh plugin --profile web add "$(pwd)/packages/anthropic-subscription/bundle-anthropic-subscription"
./dsh plugin --profile web add "$(pwd)/packages/mcp-connector/bundle-mcp-connector"
./dsh --profile web
```

`packages/terminal/` is optional and not part of this list — see below.

**Install order matters for any profile name `dsh` does *not* auto-initialize
this way.** `bundle-workspace-git` and `bundle-anthropic-subscription` each
disable a row (`ui-workspace`, `ui-conversation`, `ui-settings-models`) that
only exists once whatever bundle mounts `dsh-client-ui-workspace`/
`dsh-client-ui-conversation`/`dsh-client-ui-settings-models` (`@deepseek-ai/
dsh-web-app` for the recognized profile names) has already inserted it —
`cordis.patch.yml` operations apply in `dsh.profile.bundles` order, so that
bundle must be added first.

**`packages/terminal/dsh-plugin-terminal` is optional**, unlike the three
bundles above: it only inserts a row (`terminal-panel`), never disables one,
so no other bundle depends on it being present. `pnpm run build`/`scripts/
install-plugins.mjs` never installs or reinstalls it, precisely so that
removing it from a profile through Settings > Plugins is a decision that
sticks across rebuilds instead of being silently undone on the next `pnpm
run build`. Add it by hand where you want the bottom terminal panel:

```sh
./dsh plugin --profile web add "$(pwd)/packages/terminal/dsh-plugin-terminal"
```

The standalone CLI login profile doesn't need `dsh-web-app` at all:

```sh
./dsh plugin --profile anthropic add "$(pwd)/packages/anthropic-subscription/cli-login-app"
./dsh --profile anthropic llm-pi-ai/anthropic
```

`dsh plugin add` initializes a named profile under `~/.dsh/profiles/` if it
doesn't exist yet; pass `DSH_HOME=/some/scratch/dir` before any of the
commands above to keep a profile out of your real `~/.dsh` while trying
something out.

### Running apart from this checkout

Everything above runs the app *out of* this checkout, so a rebuild, a branch
switch, or a half-finished edit here changes what the running app loads on its
next boot. [`DEPLOYMENT.md`](DEPLOYMENT.md) covers running a copy that does
not: `node scripts/pnpm-deploy.mjs @deepseek-ai/dsh <dir>` produces a
standalone engine, with no clone, rebuild or network. Two things from it are
worth knowing before relying on one:

- A deployed engine is only standalone because `pnpm-deploy.mjs` detaches
  it afterwards — plain `pnpm deploy` leaves hundreds of symlinks back into
  this checkout, some of which the engine cannot boot without. Check any
  deployment with `node scripts/detach-checkout-links.mjs <dir> --check`
  (`--dry-run` previews, no flag fixes it in place).
- A standalone engine is not a standalone installation. A profile's plugins
  are `link:`ed into this checkout unless you also deploy each bundle and
  `plugin add` the deployed directory, so the profile (`~/.dsh/profiles/<name>`,
  shared by every engine that runs it) is audited separately; the command is
  in `DEPLOYMENT.md`.

## Development workflow

1. **One package, one seam.** Each package corresponds to exactly one thing
   it registers into upstream (a Typert Host controller, a Client Context
   service, a slot entry) — see `ARCHITECTURE.md`'s package inventory for
   the established shape.
2. **Client packages need the Host/Client entry-point split** whenever
   their real code transitively imports a CSS Module (almost anything
   importing from `@deepseek-ai/dsh-client-ui-primitives` does): the
   default `.` export stays a no-op (`export function apply(): void {}`),
   with the real `apply`/`inject` under `./client`, declared via a
   `dsh.client` field in `package.json`. Host-only packages and plain
   component libraries with no Cordis registration don't need this.
3. **Register the package** in `tsconfig.host.json` or
   `tsconfig.client.json` (`references`), and either add it to
   `tsdown.config.ts`'s `HOST_PACKAGES`/`CLIENT_PACKAGES` array or give it
   its own `tsdown.config.ts` for a real browser bundle — see an existing
   Client package for the pattern. `pnpm-workspace.yaml` already globs
   `packages/workspace-git/*` and `packages/anthropic-subscription/*`, so a
   new package inside either existing group needs no separate workspace
   edit; a genuinely new bundle group needs its own line there, plus its
   bundle package in `scripts/install-plugins.mjs`'s `BUNDLES` array — at
   the position its `cordis.patch.yml` layer has to apply in — so
   `pnpm run build` installs it like every other bundle.
4. **Verify with a real boot, not just typecheck.** A clean typecheck does
   not catch a missing entry-point split or a missing peer service at
   boot; `--dump-config` alone doesn't either (it resolves config, never
   imports plugin modules). See `ARCHITECTURE.md`'s "Testing procedures"
   for the full verification and fault-injection routine.
5. **Update `ARCHITECTURE.md`** — the package inventory table, and a short
   subsection for any real design decision (why this seam, not that one).
6. **Bumping the submodule pin:** `git submodule update --remote` inside
   `packages/_vendor/deepseek-harness`, then `pnpm install`, rebuild both
   faces (Getting started, above), and re-run verification. It is *not*
   like any other dependency bump in one respect: three packages here
   disable a vendor plugin row and stand in for it, so a pin bump that adds
   a slot, a locale key or a config field upstream silently leaves those
   replacements registering last release's surface — with a clean
   typecheck. Run `pnpm run check:parity`, re-fork whatever it names, and
   only then record the new hashes; see `ARCHITECTURE.md`'s "Replacement
   parity" and [`CONSTITUTION.md`](CONSTITUTION.md) Article III–IV.

   A bump does not reach a deployed engine (`DEPLOYMENT.md`) by itself: it
   keeps the vendor it was deployed from until you rerun `node
   scripts/pnpm-deploy.mjs @deepseek-ai/dsh <dir>` and restart it. The
   rerun detaches the result from this checkout automatically and replaces
   the old tree only after the new one boots.

   Move `vendorPin` in `scripts/replacement-parity.json` to the new commit
   **in the same change**. `pnpm run check:vendor` — and therefore the
   pre-commit hook — fails while the submodule and that field disagree,
   which is deliberate: that disagreement is precisely the window in which
   every fork hash in the file still describes the previous release.

7. **Never append a Session event.** `SessionEventMap` is
   declaration-merge-extensible and `Session.append()` will happily take an
   out-of-tree type, but `KNOWN_SESSION_EVENT_TYPES` is generated from the
   *harness* repo, so every reader refuses the whole stored log on restart —
   the conversation keeps its title and loses its entire history. See
   `ARCHITECTURE.md`'s "A plugin in this repo cannot write a Session event".
   `pnpm run repair:sessions` (add `--apply`) repairs logs already written
   that way; it skips any session a running harness holds the write lock on,
   so quit the app before using it.

Every package here targets `deepseek-ai/deepseek-harness` upstream
directly.
