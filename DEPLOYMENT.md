# Deploying to a separate location

Two independent ways to deploy live here. **`pnpm deploy` (below) is the
recommended one**: it needs no git clone, no rebuild, and no network —
everything is produced from what this checkout already has installed and
built, in seconds to a couple of minutes depending on what it must
backfill. The clone-based approach further down remains available for a
true separate-host, separate-git-history deployment.

## Pnpm-native deploy (`scripts/pnpm-deploy.mjs`) — no clone, no rebuild, no network

Three steps, each independently useful, each runnable entirely offline on
this same machine (tested on Linux; nothing about it is Linux-specific —
the same pnpm/Node commands apply under Termux or macOS):

### 1. Deploy the vendor engine

```sh
node scripts/pnpm-deploy.mjs @deepseek-ai/dsh /path/to/prod-engine
```

This uses pnpm's own builtin `pnpm deploy` (`--legacy --offline`, `--prod`
by default) to produce a **standalone, self-contained copy** of the vendor
CLI at `/path/to/prod-engine` — every dependency is a real file
(hard-linked from the local content-addressable store, or copied by the
detach step below), not a symlink back into this checkout. Since the vendor
submodule is never edited (Article II), this is byte-for-byte what deploying
pristine `deepseek-ai/deepseek-harness` directly would produce.

**`pnpm deploy` on its own does not give you that.** It writes the vendor's
`workspace:` libraries (`@deepseek-ai/cosmokit`, `@deepseek-ai/schemastery`,
a few optional native packages) as symlinks straight back into
`packages/_vendor/deepseek-harness/vendor/`, and fills pnpm's hoist directory
(`node_modules/.pnpm/node_modules/`) with links to this repo's own packages.
At vendor pin `dsh-v0.2.3-alpha.3` that is **265 links** in a deployed engine,
and the schemastery ones are load-bearing — nearly every vendor package imports
it, so such an engine cannot boot once this checkout is moved, deleted, or
switched to another vendor pin. (An earlier version of this document said
there was a single harmless self-reference. That was wrong.)

So the script runs `scripts/detach-checkout-links.mjs` on the staged tree
right after `pnpm deploy`, before the boot probe:

- each vendor library a link points at is copied **once**, as real files, into
  the deployment, and every other link to it becomes a *relative* symlink to
  that one copy. One copy, not one per link, on purpose: the 171 schemastery
  links share a single realpath today, so Node loads schemastery once. 171
  separate copies would be 171 module instances.
- hoist links that nothing declares a dependency on (this repo's bundles,
  ~60 vendor workspace members the engine does not install) are removed rather
  than copied. For the engine the boot probe proves nothing needed them; for
  a bundle, see step 2 — there they *were* needed, and removing them
  unverified broke the bundle.
- a link that already points at nothing (`dsh-cua-windows`, whose target
  carries a peer-hash suffix no directory has) is removed.
- a copied package is taken without its own nested `node_modules` — in the
  checkout that is a farm of links into its pnpm store — and resolves its
  dependencies from the deployment's own `node_modules` instead. The script
  warns if a package has dependencies the deployment does not provide.

A final scan runs before the staged tree is promoted; a deployment that still
reaches back into this checkout is refused, not installed.

`pnpm deploy`'s own closure computation misses some packages — verified
here: dozens, all the same shape (a peer dependency satisfied in the source
workspace by a hoist local to one package's own `node_modules`, which
`--legacy` deploy doesn't replicate). The script closes every one of these
mechanically: it boots the deployed copy for real, and on every
"missing module" or "failed to import" it finds, copies that package's real
source directory in and retries — however many rounds that takes (verified:
up to 10, ~30 packages, cascading three levels deep). The result is
verified end to end here: a real listening server, `curl` gets a real HTTP
response, zero warnings.

### 2. Deploy each of this repo's own plugin bundles

```sh
node scripts/pnpm-deploy.mjs dsh-plugins-bundle-workspace-git          /path/to/prod-engine/plugins/workspace-git
node scripts/pnpm-deploy.mjs dsh-plugins-bundle-anthropic-subscription /path/to/prod-engine/plugins/anthropic-subscription
node scripts/pnpm-deploy.mjs dsh-plugins-bundle-mcp-connector          /path/to/prod-engine/plugins/mcp-connector
node scripts/pnpm-deploy.mjs dsh-plugin-terminal                       /path/to/prod-engine/plugins/terminal  # optional, see README.md
```

Same tool, same guarantee, applied to this repo's own bundle packages
instead of the vendor engine — each becomes its own standalone directory,
no dependency on this checkout remaining.

**Deploy the engine first, and put the bundles under it** (`<engine>/plugins/
<name>`). A bundle has no CLI of its own to boot, so the script boot-verifies
it the way step 3 wires it: it seeds a scratch profile on a deployed engine,
`plugin add`s the staged bundle, boots, and backfills whatever the boot says is
missing into the bundle's own `node_modules`. It finds the engine as the
nearest ancestor of the target that is a deployed `@deepseek-ai/dsh`; elsewhere
pass `--engine /path/to/prod-engine`. With no engine to boot against it
warns that the bundle was **not** verified and carries on, since it cannot know.
Re-deploying the engine replaces everything under it, `plugins/` included, so
redo step 2 after redoing step 1.

This is not optional polish. `pnpm deploy --legacy` does not install a
bundle's peer dependencies, and in the checkout those resolve through pnpm's
hoist links; verified at vendor pin `dsh-v0.2.3-alpha.3`, the backfills are
`workspace-git` 5 packages (`dsh-workspace`, `dsh-storage`, `dsh-storage-domain`,
`dsh-native-command`, `dsh-client-ui-sidebar-documentpreview`), `mcp-connector`
1 (`dsh-credentials`), `anthropic-subscription` 1 (`dsh-authorization`),
terminal 0. Bundles deployed before the verification existed "worked" only
because those hoist links still pointed at this checkout — each also carried
79–82 links into it, despite the "no dependency" claim above — so they were
never standalone.

### Troubleshooting: `ERR_PNPM_NO_OFFLINE_META` on a fresh real dependency

Every `@deepseek-ai/*` package in this workspace is a `workspace:*` link
except one: `@deepseek-ai/libreoffice-kit`, a real npm-published package
`packages/_vendor/deepseek-harness/packages/bundle/web-app` depends on. As
of vendor pin `841f76d3` that dependency reads `0.2.4` — an exact pin, where
an earlier vendor release (`477b4f42`) had it as the range `^0.1.1`; the
version number and the range-vs-exact shape both move with upstream, so
treat both as current-pin facts rather than assuming either stays put
through the next bump. If a vendor pin bump ever adds another real
(non-workspace) dependency under a scope that has so far been 100%
workspace links, step 1 or 2 above can fail even though nothing in this
repo changed and the package is already sitting in this checkout's own
`node_modules` — fully installed, nothing missing:

```
[ERR_PNPM_NO_OFFLINE_META] Failed to resolve @deepseek-ai/libreoffice-kit@0.2.4 in package mirror
  /Users/you/Library/Caches/pnpm/v11/metadata/registry.npmjs.org/@deepseek-ai/libreoffice-kit.jsonl

This error happened while installing a direct dependency of .../packages/bundle/web-app
pnpm-deploy: `pnpm --filter=<whatever you asked for> deploy ... --legacy --offline --prod` exited 1
```

Note the message names `web-app` even when you asked to deploy a package
that has no dependency on `web-app` at all (verified case: deploying
`dsh-plugins-bundle-workspace-git` hit this). That's not a bug in the
filter — `--legacy` deploy on a *shared* workspace lockfile (the `[WARN]
Shared workspace lockfile detected but configuration forces legacy deploy
implementation` line right above it is the tell) resolves the **entire**
lockfile across all ~364 projects in this monorepo before carving out just
the one package's closure to copy, so any one project's unresolvable
dependency anywhere in the workspace blocks every `--offline` deploy, not
just deploys of that project.

The actual cause, as diagnosed against vendor pin `477b4f42` (where the
manifest read the range `^0.1.1` against the lockfile's exact pinned
`0.1.1`): resolving a semver *range* offline needs pnpm's local
registry-metadata mirror —
one `.jsonl` file per package under `~/Library/Caches/pnpm/v11/metadata/
registry.npmjs.org/<scope>/<name>.jsonl` — and that scope has never needed
one before, so the file has never been created. A plain `pnpm install` in
this checkout never fills it either: the lockfile already has everything
pinned, so a frozen install never needs to query the registry (confirmed:
a normal `pnpm install` here prints "Lockfile is up to date, resolution
step is skipped" and touches no network at all).

**Fix — a one-time cache warm-up, from a real terminal with real internet
access** (this will not work from a network-sandboxed shell; it genuinely
needs to reach `registry.npmjs.org`): rerun the exact deploy command that
failed, once, without `--offline`, against a throwaway target, then discard
it and rerun the real command normally:

```sh
pnpm --filter=<the package that failed> deploy /tmp/warm-pnpm-cache --legacy --prod
rm -rf /tmp/warm-pnpm-cache
# now the normal, fully-offline command succeeds:
node scripts/pnpm-deploy.mjs <the package that failed> /path/to/target
```

Verified end to end: this writes
`~/Library/Caches/pnpm/v11/metadata/registry.npmjs.org/@deepseek-ai/
libreoffice-kit.jsonl` (a two-line file — a `{"etag":...,"modified":...}`
cache header, then the full package packument on one line — the same
format every other cached scope already has), and every subsequent
`--offline` deploy in this checkout, for any package, succeeds from then
on. This is a one-time, per-machine, per-newly-introduced-package fix, not
something to repeat per deploy — the cache persists in `~/Library/Caches/
pnpm` across runs and across which package you're deploying.

If step 1/2 still fails the same way after that, check that the warm-up
command actually ran with network reachable (no proxy/VPN blocking
`registry.npmjs.org`) and that it named the *same* package the real error
blamed, not the package you asked to deploy — re-read the "direct
dependency of ..." line, since (per above) it can legitimately be a
different, unrelated project in the workspace.

### 3. Wire the bundles into a running `dsh` (optional, manual)

The deployed engine from step 1 and the deployed bundles from step 2 are
both plain directories now — nothing about them is specific to a particular
`$DSH_HOME`. Add them to any profile the normal way:

```sh
/path/to/prod-engine/dsh plugin --profile <name> add /path/to/prod-engine/plugins/workspace-git
/path/to/prod-engine/dsh plugin --profile <name> add /path/to/prod-engine/plugins/anthropic-subscription
/path/to/prod-engine/dsh plugin --profile <name> add /path/to/prod-engine/plugins/mcp-connector
/path/to/prod-engine/dsh --profile <name>
```

(there's no `./dsh` wrapper script inside a `pnpm deploy` output the way
there is in this checkout — invoke `<prod-engine>/lib/bin.js` directly with
`node`, or `<prod-engine>/node_modules/.bin/dsh` if `pnpm deploy` produced
one.) `$DSH_HOME` defaults to your own real `~/.dsh`, so this is a genuine
choice, not a limitation of the tool: point a **new** profile name at these
deployed directories to keep it fully separate from whatever profile your
day-to-day dev checkout's own `./dsh` already runs under the same
`~/.dsh` — or add them to that same existing profile if you specifically
want the two to converge. Either way, **this step touches shared,
possibly-live state** (a running `dsh` process reads its profile's
`node_modules` at boot, so `plugin add` against a profile something is
currently serving needs a restart to take effect, same as any other install
— see `README.md`'s "An install only reaches a running app on its next
boot"), so it deliberately isn't automated by this tool the way steps 1–2
are; do it by hand, or through Settings > Plugins in a running `dsh` Web UI.

### Auditing, and fixing a deployment made before the detach step

Is this directory really independent of the checkout? Ask, rather than assume:

```sh
node scripts/detach-checkout-links.mjs /path/to/prod-engine --check    # exit 1 if any link points into this checkout
node scripts/detach-checkout-links.mjs /path/to/prod-engine --dry-run  # what it would change
node scripts/detach-checkout-links.mjs /path/to/prod-engine            # fix it in place
```

The in-place form edits only the directory you name, and is idempotent. It is
how an engine deployed before the detach step existed (the `~/dsh-app` this
document's examples use was one) is brought up to date without redeploying it.
A running `dsh` keeps what it already loaded, so restart it afterwards to be
sure it boots from the new layout. Links that point outside the checkout are
reported and left alone — they are not this tool's data.

**A standalone engine is not a standalone installation.** The engine
directory and a profile's plugins are separate things. A profile under
`~/.dsh/profiles/<name>` lists its bundles in its own `package.json`, and a
bundle added with `dsh plugin add <path-to-this-checkout's-package>` (or by
`pnpm run build`'s `install:plugins`) is a `link:` straight into this
checkout's `packages/**`. Audit a profile the same way:

```sh
find ~/.dsh/profiles/<name>/node_modules -maxdepth 2 -type l -exec readlink {} \;
```

Every path that comes back under this checkout is code that a rebuild, a
branch switch, or a half-finished edit here changes underneath the running
app. Only steps 2 and 3 make a profile independent: deploy each bundle,
then `plugin add` the deployed directory.

### Worked example: share `$DSH_HOME`, use a new profile name, run on another port

(Mechanically sound and verified end-to-end below — but see the caveat right
after it before choosing this over the simpler alternative there.)

A common shape of "the two" from the paragraph above: you already have a
day-to-day dev checkout serving `dsh --profile web` against your real
`~/.dsh` (its bundles `link:`ed straight to this checkout's `packages/**`,
live-editable), and you now want the *deployed*, standalone engine +
bundles from steps 1–2 running alongside it — sharing the same
credentials/sessions/storages/settings under `~/.dsh`, but on a different
port, and without the deployed instance's bundle code being your live dev
source. Reusing the profile name `web` for this does not get you that: it
is the *same* `package.json`/`node_modules` the live instance already
reads, so wiring deployed bundles into it rewrites the live instance's
dependencies too (and needs that instance restarted to notice — see
above). Use a second profile **name** instead; `$DSH_HOME` stays shared,
only the bundle wiring is separate:

```sh
# 1. Deploy the vendor engine once (step 1 above), e.g. to ~/dsh-app, and
#    the three bundles into their own standalone copies (step 2 above),
#    e.g. under ~/dsh-app/plugins/<name> — real files, not `link:`s back
#    to this checkout.

# 2. Seed a new profile (any name other than "web") from the shipped "web"
#    template, so it gets `@deepseek-ai/dsh-base` + `@deepseek-ai/dsh-web-app`
#    without touching the existing "web" profile. `--dump-config` performs
#    the same initialize-and-write a real boot does, but never starts
#    listening — it's the way to seed a profile without booting it:
~/dsh-app/lib/bin.js webprod --from-default-profile web --dump-config >/dev/null

# 3. Wire in the deployed (non-symlinked) bundle copies:
~/dsh-app/lib/bin.js plugin --profile webprod add ~/dsh-app/plugins/workspace-git
~/dsh-app/lib/bin.js plugin --profile webprod add ~/dsh-app/plugins/anthropic-subscription
~/dsh-app/lib/bin.js plugin --profile webprod add ~/dsh-app/plugins/mcp-connector

# 4. Boot on a different port — `--port` (and `--host`, `--no-open`) are the
#    web app's own flags, shown by `dsh web --help`, not launcher flags:
~/dsh-app/lib/bin.js webprod --port 3081
```

Why the profile *name* matters here: a brand-new profile normally
auto-initializes with only `@deepseek-ai/dsh-base` (verified — a fresh
profile named e.g. `customname` gets just that plus whatever bundle you
`add`). Only a profile literally named `web` auto-seeds
`@deepseek-ai/dsh-web-app` too, because that name matches a shipped
template of the same name (also verified). `--from-default-profile web`
is how any *other* profile name gets that same base+web-app pair without
colliding with the actual `web` profile on disk.

What you get: `~/.dsh` is still the one shared home — same
credentials/sessions/storages/settings the existing `web` profile (and
whatever's already running against it) uses — but `webprod`'s
`package.json` holds `link:`s to `~/dsh-app/plugins/*` (real, deployed
files) instead of to this checkout's `packages/**`. Editing source here no
longer affects what the `webprod`/3081 instance runs; that only changes
when you re-deploy (step 2 above, rerun) and restart it. The `web` profile
and whatever's already serving it are untouched throughout.

### A real configuration: a desktop launcher on the deployed engine and the `web` profile

The setup this document's examples came from is the "reuse `web` itself"
option described in the caveat after this, deliberately: a launcher (`DSH.app`, a Chrome app-mode window) starts
`~/dsh-app/lib/bin.js --profile web --port 3088` against the real
`$DSH_HOME` (`~/.dsh`), so it is the same `web` profile as this checkout's
own `./dsh --profile web`, with every Setting, MCP connector and plugin that
profile has accumulated. With the detach step, the *engine* in that setup
no longer depends on this checkout. The profile's plugins still do — they are
`link:`ed to `packages/**` here — and because the profile is one directory
shared by both entry points, swapping them for deployed copies would also
stop this checkout's `./dsh` from seeing live edits to them. That is the
trade, and it is a fair one to leave as it is provided this checkout is on a
built `main` (CONSTITUTION.md Article VI) when the app next boots: running
code is unaffected by edits, and only a boot reads the checkout's state. Take
the deploy-each-bundle route (steps 2 and 3) when the app has to survive this
checkout being unusable, moved or wiped.

### Caveat: a freshly-seeded profile starts blank — reusing `web` itself may be simpler

The worked example above is mechanically sound (verified end-to-end here:
the bundles wire in, the profile boots, it serves on the chosen port), but
seeding a *new* profile name only gives it the bundle list — not anything
else accumulated in the real `web` profile over time. Its
`cordis.patch.yml` (everything Settings > Models, Settings > Plugins, and
MCP connector registration write) starts empty, and any plugin installed
into `web` beyond this repo's three README bundles (a terminal plugin, a
web-search plugin, anything added ad hoc) has to be identified and
re-`add`ed by hand — it does not carry over automatically. Diffing a real
`web` profile against a freshly-seeded one is the fastest way to see what's
missing before you rely on the new one:

```sh
diff ~/.dsh/profiles/web/package.json ~/.dsh/profiles/webprod/package.json
wc -l ~/.dsh/profiles/web/cordis.patch.yml ~/.dsh/profiles/webprod/cordis.patch.yml
```

If what you actually want is "the exact same configured app, reachable on a
different port" rather than "an isolated deployment that happens to share
credentials," it's simpler to skip the second profile entirely and boot the
*existing* `web` profile through the deployed engine directly:

```sh
~/dsh-app/lib/bin.js web --port 3081
```

Same shared `$DSH_HOME`, same profile, same Settings, every plugin you've
ever installed into it — at the cost of the deployed instance's bundle code
still being `link:`ed to this dev checkout (not the standalone copies from
step 2), and the same "don't run `plugin add`/`remove` or Settings >
Plugins from two instances of the same profile at once" care already noted
under step 3 above. Two processes booting the identical profile
concurrently is safe for just *serving*: each boot recomposes `cordis.yml`
from the same bundle list + patch file, so the write is deterministic and
idempotent — confirmed by running exactly this, on this machine, alongside
an already-live `web` instance on another port, with no ill effects.

### What this mechanically proves, and one caveat

Every claim above (self-contained, boots clean, real HTTP response, no
registry access) was verified by actually running it, not asserted — see
`scripts/pnpm-deploy.mjs`'s own header for the full account of what failed
first and why the final approach (`--legacy --offline` deploy + a
boot-probe-and-backfill loop) is what it is.

Step 3 itself was verified too, on a scratch `$DSH_HOME` (never the real
`~/.dsh` — see above for why that stays manual): a deployed engine had
`dsh-plugin-terminal` and `dsh-plugins-bundle-workspace-git` (deployed the
same way, standalone) each `plugin add`ed into a fresh profile and booted.
Both activated for real, not just "didn't crash": the terminal plugin logs
its own `[dsh-plugin-terminal] host half active` line, and
`--dump-config` on the workspace-git run shows vendor's `ui-workspace` row
correctly `disabled: true` ("patched by dsh-plugins-bundle-workspace-git")
with its replacement `workspace-enhanced` row present — genuine
row-replacement composition, not merely an absence of errors.

What this does **not** prove is that a deployment is independent of this
checkout *by default*: before the detach step, `pnpm deploy` left 265 symlinks
into it, two of them (cosmokit, schemastery) load-bearing — see step 1. That
was found by auditing a deployed engine rather than trusting this document,
which previously described the whole matter as one unused self-reference. Use
the audit commands above on anything you are about to rely on.

Fixed alongside it, two defects in the boot probe that made it unreliable. First:
it could report a clean boot as a failure.
On success it sent the process `SIGTERM` and waited 500 ms to collect output,
but a process that exits faster than that reached the `exit` handler first,
which resolved `ok: false` — so a deploy whose boot printed `dsh web: http://…`
would "give up" with zero missing modules. The probe now keeps the outcome a
terminal line already decided, and prints the boot's own output when it gives
up without naming a missing module. Second: it matched only "entries did not
activate", but dsh prints "1 entry did not activate" when exactly one plugin
fails, so a boot with a single broken plugin passed — which is how
`anthropic-subscription`'s missing `dsh-authorization` went unseen until a
combined boot found it.

## Clone-based deploy (`scripts/deploy.mjs`) — a separate host, separate git history

This checkout (wherever it lives — `.` if you're reading this in it) is a
**development** checkout: source, branches, in-progress edits, an
occasionally-broken `lib/`. Nothing about "the app" should ever run *out of*
it in a way that a mid-edit source tree can take down. CONSTITUTION.md
Article VI already gives the tool for this — `main` only ever holds a state
that has actually been built and booted — so deployment is just: **a second,
independent clone of this same repo, pinned to `main`, built and run from
its own directory, with its own profile.** Nothing here patches the vendor
or adds a second installation path (Article I/II still apply); this is only
"clone, build, install a profile" — the exact steps in `README.md`'s
"Getting started"/"Running" — run against a directory that is not this one,
repeatably.

`scripts/deploy.mjs` automates that. It never writes into the checkout it is
invoked from; every operation targets `<target-dir>`, a directory you choose
that is not this one.

## One-time setup

```sh
node scripts/deploy.mjs deploy /opt/dsh-app
```

This:

1. Clones this repo (`git clone --recurse-submodules`, following whatever
   `origin` *this* checkout is configured with) into `/opt/dsh-app`, or, if
   something is already cloned there, fetches and fast-forwards it — either
   way landing on `main` (override with `--ref <branch|tag|commit>`).
2. Runs `pnpm install`, `pnpm run build:vendor`, `pnpm run build` **inside
   `/opt/dsh-app`** — a completely separate `node_modules` and set of
   compiled `lib/` outputs from this checkout's.
3. Installs the three bundles into a profile named `web` (`--profile` to
   change it) that lives at `/opt/dsh-app/.dsh-home/profiles/web` — **not**
   this machine's real `~/.dsh`, and not this checkout. Every symlink that
   profile's `node_modules` holds resolves inside `/opt/dsh-app`, never back
   to this development checkout.
4. Starts `./dsh --profile web` inside `/opt/dsh-app`, detached, logging to
   `/opt/dsh-app/.deploy/dsh.log`, pid tracked in
   `/opt/dsh-app/.deploy/dsh.pid`.

From this point on, editing source here — even leaving it mid-refactor with
a broken build — has no effect on the running instance at `/opt/dsh-app`.
The two are separate git working trees, separate `node_modules`, separate
compiled output, separate profile.

## Rolling out a change

Once you've finished a feature on a branch here and merged it to `main` per
Article VI's checkpoint (built + boot-tested on the branch first), ship it:

```sh
node scripts/deploy.mjs deploy /opt/dsh-app
```

Re-running `deploy` is always safe: it fetches the latest `main`, rebuilds,
and only *then* restarts the running instance (stop, then start — a few
seconds of downtime, not a rolling/blue-green swap). Pass `--no-restart` to
fetch and rebuild without touching the running process (e.g. to pre-warm a
build during a maintenance window before flipping it over by hand with
`restart`).

You can also run this same command **from inside** the deployed copy itself
— `scripts/deploy.mjs` is part of the repo, so `/opt/dsh-app/scripts/
deploy.mjs` exists too:

```sh
cd /opt/dsh-app
node scripts/deploy.mjs update .   # fetch + rebuild only, no restart
node scripts/deploy.mjs restart .  # then flip over by hand
```

## Operating it

```sh
node scripts/deploy.mjs status  /opt/dsh-app
node scripts/deploy.mjs stop    /opt/dsh-app
node scripts/deploy.mjs start   /opt/dsh-app
node scripts/deploy.mjs restart /opt/dsh-app
```

For a real host you'd normally hand this off to `systemd`/`pm2`/your
process supervisor of choice instead of the pid-file tracking above — the
supervisor would run `./dsh --profile web` directly (with `DSH_HOME=/opt/
dsh-app/.dsh-home` in its environment) and call `node scripts/deploy.mjs
update <target>` as its pre-deploy hook, letting the supervisor own
start/stop/restart/crash-recovery instead.

## What this buys you, concretely

- **A broken edit here never reaches the deployment.** The deployment only
  ever moves when you explicitly run `deploy`/`update` against it, and that
  pulls `main` — which Article VI already promises is always a state that
  built and booted.
- **A build in progress here never corrupts a running app's files.** The
  deployment has its own `lib/`/bundle output on disk, produced by its own
  `pnpm run build` run in its own directory; this checkout's `tsc`/`tsdown`
  output is a different set of files entirely.
- **No shared `~/.dsh`.** The deployment's profile, credentials, and
  installed bundle list live under `<target-dir>/.dsh-home`, never under
  this machine's real `~/.dsh` (which your own day-to-day `./dsh --profile
  web` here still uses, untouched).

## A gap this script closes that `README.md`'s own steps don't

`README.md`'s "Getting started" says `pnpm install` then `pnpm run
build:vendor`. That works in *this* checkout because
`packages/_vendor/deepseek-harness/node_modules` already exists here from
past work — but the vendor submodule carries its own separate, nested pnpm
workspace and lockfile (its root package is not itself a member of this
repo's top-level `pnpm-workspace.yaml`), so a genuinely fresh clone's vendor
`node_modules` does not exist yet, and `build:vendor`'s own preflight
(`scripts/build-vendor.mjs`, CONSTITUTION.md Article VII) correctly refuses
to build against it rather than failing deep inside `tsc` later. `deploy.mjs`
runs `pnpm --dir packages/_vendor/deepseek-harness install --frozen-lockfile`
(with `CI=true`, same reasoning as `build-vendor.mjs`'s own wrapper) before
`build:vendor`, so a fresh clone succeeds unattended. Confirmed by actually
cloning into a scratch directory and watching it hit, and clear, exactly this.

## Limits worth knowing

- This is a single-host, single-instance deploy — one running `dsh`
  process, restarted in place. It is not a rolling/blue-green setup; a
  `restart` has a short gap where nothing is listening.
- `scripts/deploy.mjs restart`/`start` back the process with a plain
  detached child + pid file, not a supervisor: it will not come back on its
  own after a host reboot or an out-of-band crash. Wire it into `systemd`
  (or similar) for that, per "Operating it" above.
- `packages/terminal/dsh-plugin-terminal` is optional and intentionally
  never auto-installed by `pnpm run build`/`install:plugins` (see
  `README.md`); add it to the deployment by hand if you want the terminal
  panel there too:
  `/opt/dsh-app/dsh plugin --profile web add /opt/dsh-app/packages/terminal/dsh-plugin-terminal`.
