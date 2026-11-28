#!/usr/bin/env node
/**
 * Make a deployed directory stand on its own: find every symlink inside it
 * that resolves back into a development checkout of this repo, and replace
 * it so nothing under the directory depends on that checkout existing.
 *
 * Why this exists. `pnpm deploy` copies a package's dependency closure as
 * real files, but a `workspace:` dependency on a vendor library that lives in
 * the submodule's `vendor/` folder (`@deepseek-ai/cosmokit`,
 * `@deepseek-ai/schemastery`, plus a few optional platform packages) is
 * written into the deployed virtual store as a symlink straight back to
 * `packages/_vendor/deepseek-harness/vendor/<name>`. Nearly every vendor
 * package imports schemastery, so a deployed engine with those links cannot
 * boot once the checkout is moved, deleted, or switched to another vendor
 * pin. (DEPLOYMENT.md used to claim a single such link; at vendor pin
 * dsh-v0.2.3-alpha.3 there are 265.)
 *
 * What it does with each link that points into the checkout:
 *
 *   - Links in a package's own `node_modules` are real dependency edges.
 *     The target is copied once, as real files, and every other link to the
 *     same target becomes a *relative* symlink inside the deployment pointing
 *     at that one copy. Copying per link would be wrong, not just wasteful:
 *     today all 171 schemastery links share one realpath, so Node loads it
 *     once. 171 separate copies would load it 171 times as distinct module
 *     instances, and anything that compares schemas by identity or keeps
 *     module-level registries would quietly stop agreeing with itself.
 *
 *   - Links that exist only in pnpm's hoist directory
 *     (`node_modules/.pnpm/node_modules/`) are fallback lookups for packages
 *     that import something they did not declare. Where a target has no real
 *     dependency edge anywhere else (this repo's own bundles, ~60 vendor
 *     workspace members the engine does not install), the link is removed:
 *     copying a workspace package there would bloat the deployment with code
 *     nothing loads. A target that does have a real edge is relinked to its
 *     copy like any other.
 *
 * A copied package is taken without its own nested `node_modules`: in the
 * checkout that folder is a farm of symlinks into the checkout's pnpm store,
 * and copying it would re-create the very coupling being removed. Its
 * dependencies resolve by walking up into the deployment's own
 * `node_modules`. The one case where that loses something real is a package
 * with a real dependency tree of its own (verified: the Windows-only
 * `dsh-cua-windows`, and the optional other-platform native addons); those
 * are copied and reported, because they cannot run on this platform anyway.
 *
 * Idempotent: a directory with no links into the checkout is left untouched.
 *
 * Usage:
 *   node scripts/detach-checkout-links.mjs <dir>            fix <dir> in place
 *   node scripts/detach-checkout-links.mjs <dir> --check    report only; exit 1 if any remain
 *   node scripts/detach-checkout-links.mjs <dir> --dry-run  say what would change
 *   --repo-root <path>   the checkout to detach from (default: the one this script lives in)
 *
 * `scripts/pnpm-deploy.mjs` calls `detachCheckoutLinks` on every deployment
 * it stages, before the boot probe, so a deployment produced by it is already
 * detached and the probe proves the result still boots.
 */
import {
  cpSync, existsSync, lstatSync, readdirSync, readlinkSync, realpathSync,
  renameSync, rmSync, symlinkSync, unlinkSync,
} from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const DEFAULT_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const isInside = (child, parent) => child === parent || child.startsWith(parent + sep)

/** Every symlink under `dir`, without following any of them. */
function* walkLinks(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isSymbolicLink()) yield path
    else if (entry.isDirectory()) yield* walkLinks(path)
  }
}

/**
 * Sort every symlink under `root` into: pointing into `repoRoot` (what this
 * module fixes), pointing somewhere else outside `root` (reported, never
 * touched — not this tool's data), or inside `root` (fine, ignored).
 */
export function scanLinks(root, repoRoot = DEFAULT_REPO_ROOT) {
  const realRoot = realpathSync(root)
  const realRepo = realpathSync(repoRoot)
  const intoCheckout = []
  const elsewhere = []
  let total = 0
  for (const path of walkLinks(realRoot)) {
    total++
    const lexical = resolve(dirname(path), readlinkSync(path))
    let target
    let dangling = false
    try {
      target = realpathSync(path)
    } catch {
      target = lexical
      dangling = true
    }
    if (isInside(target, realRoot)) continue
    const link = { path, target, dangling }
    if (isInside(target, realRepo)) intoCheckout.push(link)
    else elsewhere.push(link)
  }
  return { realRoot, total, intoCheckout, elsewhere }
}

/** Real files for `source` with no nested `node_modules` and no symlinks. */
function copyPackage(source, dest) {
  rmSync(dest, { recursive: true, force: true })
  cpSync(source, dest, {
    recursive: true,
    dereference: true,
    filter: (src) => basename(src) !== 'node_modules',
  })
}

/**
 * Names in `source`'s own `node_modules` that will not resolve once the
 * package is copied to `at` without that folder — i.e. no `node_modules/<name>`
 * exists in any directory above `at` inside `root`. Dependencies the
 * deployment already provides higher up (schemastery's `cosmokit` and
 * `@standard-schema/spec`) are not a loss and are not reported.
 */
function unresolvedDependencies(source, at, root) {
  const nested = join(source, 'node_modules')
  if (!existsSync(nested)) return []
  const names = []
  for (const name of readdirSync(nested)) {
    if (name === '.bin') continue
    if (name.startsWith('@')) {
      for (const sub of readdirSync(join(nested, name))) names.push(`${name}/${sub}`)
    } else {
      names.push(name)
    }
  }
  return names.filter((name) => {
    for (let dir = dirname(at); isInside(dir, root); dir = dirname(dir)) {
      if (existsSync(join(dir, 'node_modules', name))) return false
    }
    return true
  })
}

/**
 * Detach `root` from `repoRoot`. Returns what it did (or, with `dryRun`,
 * would do): `{ copied, relinked, removed, warnings, unhandled }`.
 * `unhandled` holds links it will not touch (a target inside another
 * `node_modules`) — a non-empty list means the directory is
 * still coupled to the checkout and the caller should treat that as failure.
 */
export function detachCheckoutLinks({ root, repoRoot = DEFAULT_REPO_ROOT, dryRun = false, log = () => {} }) {
  const { realRoot, intoCheckout } = scanLinks(root, repoRoot)
  const hoistDir = join(realRoot, 'node_modules', '.pnpm', 'node_modules') + sep
  const result = { copied: [], relinked: 0, removed: 0, warnings: [], unhandled: [] }

  const byTarget = new Map()
  for (const link of intoCheckout) {
    if (link.dangling) {
      // Already resolves to nothing (verified case: `dsh-cua-windows`, whose
      // target carries a peer-hash suffix that no directory has), so removing
      // it changes no behaviour and drops the reference to the checkout.
      result.warnings.push(`${relative(realRoot, link.path)}: dangling link into the checkout removed`)
      if (!dryRun) unlinkSync(link.path)
      result.removed++
      continue
    }
    if (link.target.split(sep).includes('node_modules')) {
      result.unhandled.push(link)
      continue
    }
    if (!byTarget.has(link.target)) byTarget.set(link.target, [])
    byTarget.get(link.target).push(link)
  }

  for (const [target, links] of byTarget) {
    const real = links.filter((link) => !link.path.startsWith(hoistDir))
    if (real.length === 0) {
      // Hoist-only: nothing declares a dependency on it, so nothing needs it.
      for (const link of links) {
        if (!dryRun) unlinkSync(link.path)
        result.removed++
      }
      continue
    }
    // The shallowest real edge becomes the one copy, so a package that every
    // consumer reaches through the top level keeps its natural home.
    const depth = (link) => link.path.split(sep).length
    const [canonical, ...others] = [...real].sort((a, b) => depth(a) - depth(b) || (a.path < b.path ? -1 : 1))
      .concat(links.filter((link) => link.path.startsWith(hoistDir)))
    const unresolved = unresolvedDependencies(target, canonical.path, realRoot)
    if (unresolved.length > 0) {
      result.warnings.push(
        `${relative(realRoot, canonical.path)}: copied without ${unresolved.length} dependencies of its own `
        + `(${unresolved.slice(0, 4).join(', ')}${unresolved.length > 4 ? ', …' : ''}) that the deployment does not provide — `
        + `fine for a package that cannot run on this platform, not otherwise`,
      )
    }
    log(`${dryRun ? 'would copy' : 'copying'} ${relative(repoRoot, target)} -> ${relative(realRoot, canonical.path)} (+${others.length} links)`)
    if (!dryRun) {
      const stage = `${canonical.path}.detach-tmp`
      const original = readlinkSync(canonical.path)
      try {
        copyPackage(target, stage)
        unlinkSync(canonical.path)
        renameSync(stage, canonical.path)
      } catch (error) {
        rmSync(stage, { recursive: true, force: true })
        // Put the original link back if the swap got as far as removing it.
        try {
          lstatSync(canonical.path)
        } catch {
          symlinkSync(original, canonical.path)
        }
        throw error
      }
      for (const link of others) {
        unlinkSync(link.path)
        symlinkSync(relative(dirname(link.path), canonical.path), link.path)
      }
    }
    result.copied.push({ target, at: canonical.path })
    result.relinked += others.length
  }
  return result
}

function printSummary(result, realRoot, dryRun) {
  const verb = dryRun ? 'would' : 'did'
  console.log(`detach-checkout-links: ${verb}: copy ${result.copied.length} package(s), relink ${result.relinked}, remove ${result.removed} unused or dangling link(s)`)
  for (const warning of result.warnings) console.warn(`  warning: ${warning}`)
  for (const link of result.unhandled) {
    console.error(`  unhandled: ${relative(realRoot, link.path)} -> ${link.target}`)
  }
}

async function main() {
  const args = process.argv.slice(2)
  const flag = (name) => args.includes(name)
  const option = (name) => {
    const i = args.indexOf(name)
    return i === -1 ? undefined : args[i + 1]
  }
  const dir = args.find((arg, i) => !arg.startsWith('--') && args[i - 1] !== '--repo-root')
  if (!dir) {
    console.error('Usage: node scripts/detach-checkout-links.mjs <dir> [--check | --dry-run] [--repo-root <path>]')
    process.exit(1)
  }
  const root = resolve(process.cwd(), dir)
  const repoRoot = resolve(process.cwd(), option('--repo-root') ?? DEFAULT_REPO_ROOT)

  const scan = scanLinks(root, repoRoot)
  console.log(`detach-checkout-links: ${scan.total} symlinks under ${scan.realRoot}; ${scan.intoCheckout.length} point into ${repoRoot}`)
  for (const link of scan.elsewhere) {
    console.warn(`  note: ${relative(scan.realRoot, link.path)} -> ${link.target} (outside the checkout; left alone)`)
  }
  if (flag('--check')) process.exit(scan.intoCheckout.length === 0 ? 0 : 1)

  const dryRun = flag('--dry-run')
  const result = detachCheckoutLinks({ root, repoRoot, dryRun, log: (line) => console.log(`  ${line}`) })
  printSummary(result, scan.realRoot, dryRun)
  if (!dryRun) {
    const after = scanLinks(root, repoRoot)
    console.log(`detach-checkout-links: ${after.intoCheckout.length} link(s) into the checkout remain`)
    if (after.intoCheckout.length > 0) process.exit(1)
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main()
