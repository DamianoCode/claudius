#!/usr/bin/env node
// How a repository isolates work in progress, switchable per repository:
//
//   worktrees — a pool of long-lived git worktrees ("slots") for parallel sessions,
//               instead of a fresh worktree per task. A fresh worktree pays the full cost
//               every time: dependencies installed from nothing, cold build caches, missing
//               untracked env files, and a directory nobody removes once the pull request
//               merges. A slot outlives the task — only the branch changes, and what is
//               expensive to rebuild stays put.
//   branches  — one checkout, one branch per task. `take` switches the main tree, and the
//               same prepare steps run when the lockfile moves. Right for a single session
//               at a time; parallel sessions would share the checkout.
//
// In worktrees mode, "provider" says who makes the worktrees: "pool" (the slots below),
// "orca" (the Orca desktop app, through its CLI, so its sidebar and cleanup rules own them),
// or "auto" — Orca for a session Orca started, the pool for the CLI and Claude Desktop.
// With Orca, `take` creates a worktree per branch through `orca worktree create`, then runs
// the same copy and prepare steps; the edit guard, status and sweep work as with the pool.
//
// Slots live beside the repository by default, in ../<repo>-worktrees/<prefix>-N: nothing
// appears inside the working tree, and paths stay as short as the repository's own.
// A session moves into a slot with Claude Code's EnterWorktree, which asks once per entry
// for a path outside .claude/worktrees. Setting "pool" to ".claude/worktrees" trades that
// prompt for deeper paths inside the repository; the directory is then added to the
// local .git/info/exclude, never to a tracked file. Either way every slot is
// `git worktree lock`ed, so neither Claude Code's periodic worktree sweep nor
// `git worktree prune/remove` can take a warm slot away.
//
// Nothing here is imposed. Without a workspace.json a repository keeps whatever workflow
// it already has — the hooks stay silent and this CLI refuses to act. `mode off` pauses
// a configured repository without deleting its config; CLAUDIUS_WORKSPACE=off switches
// the feature off everywhere.
//
// Opt-in per repository through the private overlay, never through the working tree:
//
//   ~/.claude/context/<repo>/workspace.json
//   {
//     "main": "/path/to/my-repo",       the main tree this config belongs to — the folder above
//                                       is named only after its basename, which a clone chooses
//     "mode": "worktrees",              or "branches", or "off"; switch with `workspace.mjs mode <m>`
//     "provider": "pool",               worktrees mode: "pool", "orca" or "auto"; `workspace.mjs provider <p>`
//     "orca": { "repo": "name:EMX",     Orca's selector for this repository (default path:<main>),
//               "cli": "orca",          its CLI, and the longest worktree folder name
//               "nameMax": 24 },        (folder names come from the branch; Windows paths stop at 260)
//     "pool": "../my-repo-worktrees",   where slots live, relative to the main tree (this is the default)
//     "prefix": "slot",                 slot folders are <prefix>-1, <prefix>-2, …
//     "size": 5,                        most slots ever created
//     "base": "origin/release/*",       new branches start from the newest matching ref
//     "protect": ["apps/", "libs/"],    paths the edit guard watches
//     "protectedBranches": ["release/*", "master"],   branch mode: never edited directly
//                                       (default: the base without its remote, main, master)
//     "keep": ["node_modules", ".env*"],     survive the clean between tasks in a slot
//     "copy": [".env.local"],           copied from the main tree when a slot lacks them
//     "prepare": [                      run after every switch; `when` = only if those files (globs) changed
//       { "when": ["pnpm-lock.yaml"], "run": "pnpm install --frozen-lockfile" }
//     ]
//   }
//
// Commands (run from anywhere inside the repository or one of its worktrees):
//   workspace.mjs init [--mode m] [--pool dir] [--prefix p] [--size n] [--base ref]
//                      [--protect a/,b/] [--dry-run] [--force]
//                                  propose a config from the repository and write it
//   workspace.mjs                  status
//   workspace.mjs take <branch> [--base <ref>] [--name <folder>]
//                                  worktrees: claim a slot (or create an Orca worktree), last stdout line = its path
//                                  branches:  switch the main tree to the branch
//   workspace.mjs release [<prefix>-N] [--force]
//                                  refuses while work is uncommitted or unpushed
//   workspace.mjs prepare          run the copy and prepare steps in the current worktree —
//                                  the setup line for worktrees made in Orca's own window
//   workspace.mjs mode [worktrees|branches|off]
//                                  show or switch the mode
//   workspace.mjs provider [pool|orca|auto]
//                                  show or switch who creates worktrees
//   workspace.mjs sweep [--yes]    free slots (and remove Orca worktrees) whose PR has merged,
//                                  free slots whose session has ended
//   workspace.mjs session-end [--now]
//                                  SessionEnd hook: free the ending session's slots when safe,
//                                  in a background process; --now does it in this one
//
// A claim records the Claude Code session and process that made it. A slot whose
// session has ended is reclaimed only when nothing in it would be lost; otherwise it
// stays "orphaned" until someone takes its branch again or releases it by hand.
//
// Progress goes to stderr, so `take` can be consumed as `cd "$(node workspace.mjs take x)"`.

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { canonical, locateRepo } from '../hooks/lib/repo.mjs';
import {
  LOCK_REASON, MODES, PROVIDERS, SLOT_MARK, activeProvider, adminDir, bindingLine, configBinding,
  configPath as workspaceConfigPath, disabledEverywhere, inOrcaSession,
} from '../hooks/lib/workspace.mjs';
import { detectConfig } from './lib/detect.mjs';

const log = (...parts) => console.error(...parts);

class Refusal extends Error {}

// --- process helpers --------------------------------------------------------

function git(cwd, ...args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  // A cwd that no longer exists fails before git starts: no status, no stderr, only error.
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed:\n${(result.stderr || result.error?.message || '').trim()}`);
  }
  return result.stdout.trim();
}

function gitOk(cwd, ...args) {
  return spawnSync('git', args, { cwd, encoding: 'utf8' }).status === 0;
}

// Prepare steps are shell lines from the user's own config; stdout is discarded so the
// last line of `take` stays the slot path.
//
// The line is the user's, but the folder it runs in holds whatever branch was taken, and
// cmd.exe looks for a command there before PATH: a tracked go.cmd would run in place of go.
// NoDefaultCurrentDirectoryInExePath turns that lookup off, for the steps and their children.
const SHELL_ENV = process.platform === 'win32' ? { ...process.env, NoDefaultCurrentDirectoryInExePath: '1' } : process.env;

function shell(cwd, line) {
  const result = spawnSync(line, { cwd, env: SHELL_ENV, shell: true, stdio: ['ignore', 'ignore', 'inherit'] });
  if (result.status !== 0) throw new Error(`prepare step failed (${result.status}): ${line}`);
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM'; // exists, owned by someone else
  }
}

// --- repository and config --------------------------------------------------

// A pool inside the main tree sits on paths the checked-out branch can track as symlinks.
// Followed, such a link would decide where slots are created, which folder the local
// exclude hides from `git status` — and so what the next clean deletes unseen — and where
// copied secrets land. Returns the first linked component, relative to the tree, or null.
//
// Whether a step is inside the tree is decided by where it really leads, not by how the
// pool is spelled: an absolute pool written through the user's own alias of the checkout,
// or in 8.3 form, names the same folders. Above the tree, links are the user's own and are
// followed; from the tree down, every component is checked.
function linkInsideTree(main, path) {
  const { root } = parse(path);
  let current = canonical(root);
  let inside = isInsideTree(main, current);
  for (const segment of path.slice(root.length).split(sep).filter(Boolean)) {
    const next = join(current, segment);
    if (!inside) {
      current = canonical(next);
      inside = isInsideTree(main, current);
      continue;
    }
    const stat = lstatSync(next, { throwIfNoEntry: false });
    if (!stat) return null; // created later, by us, as a plain folder
    if (stat.isSymbolicLink()) return relative(main, next);
    current = next;
  }
  return null;
}

function isInsideTree(main, path) {
  const rel = relative(main, path);
  return !(rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel));
}

function loadContext(start) {
  if (disabledEverywhere()) throw new Refusal('The workspace feature is switched off (CLAUDIUS_WORKSPACE=off).');
  const repo = locateRepo(start);
  if (!repo) throw new Refusal('Not inside a git repository.');
  const configPath = workspaceConfigPath(repo.main);
  if (!existsSync(configPath)) {
    throw new Refusal(`No workspace configured for this repository — it keeps its own workflow. To opt in: workspace.mjs init`);
  }
  const raw = JSON.parse(readFileSync(configPath, 'utf8'));
  // Prepare steps run shell lines, so a config borrowed through a shared folder name must
  // never act here — a cloned repository chooses its own name.
  const binding = configBinding(raw, repo.main);
  if (binding === 'unbound') {
    throw new Refusal(
      `${configPath} does not say which repository it belongs to, so it is ignored. ` +
        `If it was made for this one (${repo.main}), add ${bindingLine(repo.main)} to it.`,
    );
  }
  if (binding === 'foreign' && !existsSync(raw.main)) {
    throw new Refusal(
      `${configPath} belongs to ${raw.main}, which no longer exists, so it is ignored. ` +
        `If this repository moved from there, change it to ${bindingLine(repo.main)}.`,
    );
  }
  if (binding === 'foreign') {
    throw new Refusal(
      `${configPath} belongs to ${raw.main}, not to this repository (${repo.main}) — they only share a folder name. ` +
        'This repository has no workspace, and two repositories with the same folder name cannot both have one.',
    );
  }
  if (raw.mode !== undefined && !MODES.includes(raw.mode)) {
    throw new Refusal(`Unknown mode "${raw.mode}" in ${configPath}. Use ${MODES.join(' or ')}.`);
  }
  // A mistake in the Orca fields is reported by every command, but never stops session-end
  // from freeing the pool's slots — the pool does not depend on them.
  const nameMax = raw.orca?.nameMax ?? 24;
  let configError = null;
  if (raw.provider !== undefined && !PROVIDERS.includes(raw.provider)) {
    configError = `Unknown provider "${raw.provider}" in ${configPath}. Use ${PROVIDERS.join(', ')}.`;
  } else if (!Number.isInteger(nameMax) || nameMax < 8) {
    configError = `"orca.nameMax" in ${configPath} must be a whole number of at least 8, got "${raw.orca?.nameMax}".`;
  }
  const prefix = raw.prefix ?? 'slot';
  if (!/^[A-Za-z0-9._]+(?:-[A-Za-z0-9._]+)*$/.test(prefix)) {
    throw new Refusal(`"prefix" must be a plain folder name (letters, digits, dots, dashes), got "${prefix}".`);
  }
  const lexicalPool = resolve(repo.main, raw.pool ?? `../${basename(repo.main)}-worktrees`);
  const linked = linkInsideTree(repo.main, lexicalPool);
  if (linked) {
    throw new Refusal(
      `"pool" ${raw.pool ?? lexicalPool} passes through ${linked}, which is a link — the checked-out branch decides where it leads. ` +
        `Use a pool outside the repository, or make ${linked} a plain folder.`,
    );
  }
  const pool = canonical(lexicalPool);
  return {
    configPath,
    raw,
    mode: raw.mode ?? 'worktrees',
    configError,
    providerSetting: PROVIDERS.includes(raw.provider) ? raw.provider : 'pool',
    provider: activeProvider(raw),
    orca: {
      repo: raw.orca?.repo ?? `path:${repo.main}`,
      cli: raw.orca?.cli ?? 'orca',
      nameMax,
    },
    prefix,
    slotName: new RegExp(`^${prefix.replace(/\./g, '\\.')}-(\\d+)$`),
    start: canonical(start),
    main: repo.main,
    pool,
    // Inside the shared .git directory: one copy for every worktree, and out of reach of a
    // `git clean -fdx` in the main tree, which would wipe a state folder kept in the pool.
    state: join(repo.main, '.git', 'claudius-slots'),
    size: raw.size ?? 5,
    base: raw.base ?? null,
    keep: raw.keep ?? [],
    copy: raw.copy ?? [],
    prepare: raw.prepare ?? [],
  };
}

// Every worktree of the repository; the first entry is always the main tree.
function worktrees(ctx) {
  return git(ctx.main, 'worktree', 'list', '--porcelain')
    .split(/\r?\n\r?\n/)
    .filter(Boolean)
    .map((block) => {
      const fields = Object.fromEntries(block.split(/\r?\n/).map((line) => {
        const [key, ...rest] = line.split(' ');
        return [key, rest.join(' ')];
      }));
      return {
        path: canonical(fields.worktree),
        branch: fields.branch?.replace('refs/heads/', '') || null,
        locked: 'locked' in fields,
        lockReason: fields.locked ?? null,
        // Its folder is gone — deleted by hand or by the tool that made it — and git keeps
        // only the entry until `git worktree prune`. Nothing can run inside it.
        missing: 'prunable' in fields || !existsSync(fields.worktree),
      };
    });
}

// A slot also carries a mark in its own folder under .git/worktrees, which goes when the
// worktree goes. The lock can be lifted by others — `git worktree unlock`, a tool that clears
// locks it did not write — and the mark is what still tells a slot from a lookalike then.
const marked = (wt) => {
  const dir = adminDir(wt.path);
  return dir !== null && existsSync(join(dir, SLOT_MARK));
};

// Name and place alone are not enough: `claude -w slot-3` lands in the same directory.
// A slot carries the pool's lock, or — once someone lifted it — the pool's mark and no
// other lock. Anything else is never cleaned.
const isSlot = (ctx, wt) => dirname(wt.path) === ctx.pool && ctx.slotName.test(basename(wt.path))
  && (wt.lockReason === LOCK_REASON || (!wt.locked && marked(wt)));
const slotNumber = (ctx, name) => Number(name.match(ctx.slotName)[1]);

function slots(ctx) {
  return worktrees(ctx)
    .filter((wt) => !wt.missing && isSlot(ctx, wt))
    .map((wt) => ({ ...wt, name: basename(wt.path) }))
    .sort((a, b) => slotNumber(ctx, a.name) - slotNumber(ctx, b.name));
}

const lockFile = (ctx, name) => join(ctx.state, `${name}.json`);

function readClaim(ctx, name) {
  const path = lockFile(ctx, name);
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return { corrupt: true };
  }
}

// A claim made outside Claude Code has no process to watch and never expires on its own.
function claimState(claim) {
  if (!claim) return 'free';
  if (claim.pid && !processAlive(claim.pid)) return 'orphaned';
  return 'claimed';
}

// Whether a claim belongs to this Claude Code session. The process counts as well as the
// session id: /clear starts a new id in the same process, and the slot is still its own.
function isOwnClaim(claim, session = process.env.CLAUDE_CODE_SESSION_ID) {
  const pid = Number(process.env.CLAUDE_PID) || null;
  return Boolean((claim?.session && claim.session === session) || (claim?.pid && claim.pid === pid));
}

function writeClaim(ctx, name, branch) {
  writeFileSync(lockFile(ctx, name), JSON.stringify({
    branch: branch ?? null,
    owner: process.env.USER ?? process.env.USERNAME ?? null,
    session: process.env.CLAUDE_CODE_SESSION_ID ?? null,
    pid: Number(process.env.CLAUDE_PID) || null,
    since: new Date().toISOString(),
  }, null, 2));
}

const isClean = (path) => git(path, 'status', '--porcelain') === '';
// Commits reachable from HEAD that no remote has — the work a deleted directory would take with it.
const unpushed = (path) => Number(git(path, 'rev-list', '--count', 'HEAD', '--not', '--remotes'));

function unsafeReason(path) {
  if (!isClean(path)) return 'uncommitted changes';
  const count = unpushed(path);
  return count > 0 ? `${count} unpushed commit(s)` : null;
}

// Claiming is check-then-write; a directory created with mkdir is the cheapest
// cross-platform mutex, so two sessions starting at once never share a slot.
function withMutex(ctx, fn) {
  mkdirSync(ctx.state, { recursive: true });
  const mutex = join(ctx.state, '.mutex');
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      mkdirSync(mutex);
      break;
    } catch {
      if (Date.now() > deadline) throw new Refusal(`Pool mutex held for over 30 s. Remove ${mutex} if nothing is running.`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    }
  }
  try {
    return fn();
  } finally {
    rmSync(mutex, { recursive: true, force: true });
  }
}

// A pool inside the main tree would show up as untracked there. The repository-local
// exclude file hides it without touching anything a teammate would pull.
function ensureExcluded(ctx) {
  const rel = relative(ctx.main, ctx.pool);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return;
  const commonDir = git(ctx.main, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  const exclude = join(commonDir, 'info', 'exclude');
  const entry = `/${rel.split(sep).join('/')}/`;
  const current = existsSync(exclude) ? readFileSync(exclude, 'utf8') : '';
  if (current.split(/\r?\n/).includes(entry)) return;
  mkdirSync(dirname(exclude), { recursive: true });
  appendFileSync(exclude, `${current === '' || current.endsWith('\n') ? '' : '\n'}# ${LOCK_REASON}\n${entry}\n`);
  log(`  added ${entry} to ${exclude}`);
}

// --- preparing a slot -------------------------------------------------------

function baseRef(ctx, explicit) {
  const wanted = explicit ?? ctx.base;
  if (wanted && !wanted.includes('*')) return wanted;
  if (wanted) {
    const pattern = `refs/remotes/${wanted}`;
    const newest = git(ctx.main, 'for-each-ref', '--sort=-committerdate', '--count=1', '--format=%(refname:short)', pattern);
    if (newest) return newest;
    log(`No ref matches ${wanted}; falling back to the remote default branch.`);
  }
  return gitOk(ctx.main, 'rev-parse', '--verify', '--quiet', 'origin/HEAD') ? 'origin/HEAD' : 'HEAD';
}

// Paths relative to the main tree; `*` inside a segment matches within that directory only.
function expand(root, pattern) {
  let found = [''];
  for (const segment of pattern.split('/').filter(Boolean)) {
    if (!segment.includes('*')) {
      found = found.map((rel) => join(rel, segment)).filter((rel) => existsSync(join(root, rel)));
      continue;
    }
    const matcher = new RegExp(`^${segment.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
    found = found.flatMap((rel) => {
      try {
        return readdirSync(join(root, rel)).filter((name) => matcher.test(name)).map((name) => join(rel, name));
      } catch {
        return [];
      }
    });
  }
  return found.filter(Boolean);
}

// Untracked files a checkout cannot recreate. Only fills gaps: a slot's own copy wins.
// The parent must already exist in the slot, so a build directory inside dependencies is
// copied after the install that creates its parent, never into a half-made tree.
//
// The slot holds whatever branch was taken, and a branch can track a folder as a symlink.
// Copying through it would put the user's untracked files — usually secrets — wherever the
// branch's author pointed, so the parent must resolve to a folder inside the slot, and a
// target that is itself a link, even a dangling one, is left alone.
function copyMissing(ctx, slotPath) {
  if (slotPath === ctx.main) return; // branch mode: the main tree is the source
  const slotRoot = realpathSync(slotPath);
  for (const pattern of ctx.copy) {
    for (const rel of expand(ctx.main, pattern)) {
      const target = join(slotPath, rel);
      if (lstatSync(target, { throwIfNoEntry: false }) || !existsSync(dirname(target))) continue;
      const inSlot = relative(slotRoot, realpathSync(dirname(target)));
      if (inSlot.startsWith('..') || isAbsolute(inSlot)) {
        log(`  skipped ${rel} — its folder in this slot leads outside it`);
        continue;
      }
      cpSync(join(ctx.main, rel), target, { recursive: true });
      log(`  copied ${rel}`);
    }
  }
}

// Patterns with `*` cover every match, so a schema split over many files still has one stamp.
function fingerprint(root, patterns) {
  const hash = createHash('sha1');
  const files = patterns.flatMap((pattern) => (pattern.includes('*') ? expand(root, pattern).sort() : [pattern]));
  for (const file of files) {
    const path = join(root, file);
    hash.update(`${file}\0${existsSync(path) ? readFileSync(path) : 'absent'}\0`);
  }
  return hash.digest('hex');
}

// A slot keeps its stamps in the pool's state folder, since it outlives every task. Any other
// worktree keeps them in its own folder under .git/worktrees, which goes with the worktree —
// a later worktree that happens to get the same folder name must not inherit "already done".
const ownStamps = (path) => join(adminDir(path), 'claudius-prepared.json');

function prepare(ctx, slot, stampsPath = join(ctx.state, `${slot.name}.prepared.json`)) {
  copyMissing(ctx, slot.path);
  mkdirSync(ctx.state, { recursive: true }); // branch mode never passes through the claim mutex
  const stamps = existsSync(stampsPath) ? JSON.parse(readFileSync(stampsPath, 'utf8')) : {};

  for (const step of ctx.prepare) {
    if (step.when) {
      const current = fingerprint(slot.path, step.when);
      if (stamps[step.run] === current) continue;
      log(`  ${step.run}  (${step.when.join(', ')} changed)`);
      shell(slot.path, step.run);
      stamps[step.run] = current;
      writeFileSync(stampsPath, JSON.stringify(stamps, null, 2));
    } else {
      log(`  ${step.run}`);
      shell(slot.path, step.run);
    }
  }
  copyMissing(ctx, slot.path);
}

// --- commands ---------------------------------------------------------------

// Resuming: the branch is already checked out somewhere. Git allows one checkout per
// branch, so the only honest answers are "adopt that slot" or "it is someone else's".
function slotHoldingBranch(ctx, branch) {
  const holder = worktrees(ctx).slice(1).find((wt) => wt.branch === branch);
  if (!holder) return null;
  if (holder.missing) {
    throw new Refusal(`${branch} is still registered to ${holder.path}, whose folder is gone. Run git worktree prune in ${ctx.main}, then take it again.`);
  }
  if (!isSlot(ctx, holder)) {
    throw new Refusal(`${branch} is checked out in ${holder.path}, outside the pool. Work there, or free it first.`);
  }
  const name = basename(holder.path);
  const claim = readClaim(ctx, name);
  if (claimState(claim) === 'claimed' && !isOwnClaim(claim)) {
    throw new Refusal(`${branch} is in use in ${name} by another live session (since ${claim.since}).`);
  }
  return { path: holder.path, name, adopted: true };
}

function mark(path) {
  const dir = adminDir(path);
  if (dir && !existsSync(join(dir, SLOT_MARK))) writeFileSync(join(dir, SLOT_MARK), `${LOCK_REASON}\n`);
}

// Puts back a lifted lock, and marks slots made before the mark existed.
function lockAndMark(ctx, slot) {
  if (!slot.locked) {
    git(ctx.main, 'worktree', 'lock', '--reason', LOCK_REASON, slot.path);
    log(`  ${slot.name} had lost its pool lock — locked again.`);
  }
  mark(slot.path);
}

function pickSlot(ctx, ref) {
  const existing = slots(ctx);
  const free = existing.find((s) => claimState(readClaim(ctx, s.name)) === 'free' && isClean(s.path))
    ?? existing.find((s) => claimState(readClaim(ctx, s.name)) === 'orphaned' && !unsafeReason(s.path));
  if (free) {
    if (readClaim(ctx, free.name)) log(`Reclaiming ${free.name} — its session has ended and nothing in it is unpushed.`);
    return { path: free.path, name: free.name, fresh: false };
  }

  const used = new Set(existing.map((s) => slotNumber(ctx, s.name)));
  let n = 1;
  while (used.has(n)) n++;
  if (n > ctx.size) throw new Refusal(`All ${ctx.size} slots are claimed. Release one (release / sweep) or raise "size".`);
  const name = `${ctx.prefix}-${n}`;
  const path = join(ctx.pool, name);
  if (existsSync(path)) {
    const other = worktrees(ctx).find((wt) => wt.path === canonical(path));
    if (other?.locked) {
      throw new Refusal(`${path} is a worktree locked by something else (${other.lockReason || 'no reason given'}), so it is not a slot. Wait for it to finish, or unlock it.`);
    }
    throw new Refusal(other
      ? `${path} is a worktree without the pool's lock or mark, so it is not a slot. If it is one, lock it back: git worktree lock --reason "${LOCK_REASON}" "${path}"`
      : `${path} exists but is not a worktree of this repository. Move it away, or set another "prefix".`);
  }
  log(`Creating ${name}…`);
  ensureExcluded(ctx);
  git(ctx.main, 'worktree', 'add', '--detach', path, ref);
  git(ctx.main, 'worktree', 'lock', '--reason', LOCK_REASON, path);
  mark(path);
  return { path, name, fresh: true };
}

function take(ctx, branch, { base } = {}) {
  gitOk(ctx.main, 'fetch', '--prune', '--quiet', 'origin');
  const ref = baseRef(ctx, base);

  // A pool session going on with a task that was started in Orca: the branch is out in the
  // worktree Orca made for it, and so is the work. Any other holder outside the pool is still
  // refused below — preparing under another tool's worktree would pull the ground from under it.
  if (branch) {
    const holder = worktrees(ctx).slice(1).find((wt) => wt.branch === branch);
    if (holder && !holder.missing && !holder.locked && !isSlot(ctx, holder) && orcaWorktrees(ctx)?.has(holder.path)) {
      return resumeOrcaWorktree(ctx, holder, branch);
    }
  }

  const slot = withMutex(ctx, () => {
    for (const s of slots(ctx)) lockAndMark(ctx, s);
    const chosen = (branch && slotHoldingBranch(ctx, branch)) || pickSlot(ctx, ref);
    writeClaim(ctx, chosen.name, branch);
    return chosen;
  });

  try {
    if (slot.adopted) {
      log(`${slot.name}: resuming ${branch}`);
    } else {
      log(`${slot.name}: ${branch ?? '(detached)'} from ${ref}`);
      // Leftovers of the previous task go; what is expensive to rebuild stays.
      if (!slot.fresh) git(slot.path, 'clean', '-fdxq', ...ctx.keep.flatMap((pattern) => ['-e', pattern]));
      if (!branch) {
        git(slot.path, 'switch', '--detach', ref);
      } else if (gitOk(ctx.main, 'show-ref', '--verify', '--quiet', `refs/heads/${branch}`)) {
        git(slot.path, 'switch', branch);
      } else if (gitOk(ctx.main, 'show-ref', '--verify', '--quiet', `refs/remotes/origin/${branch}`)) {
        git(slot.path, 'switch', '-c', branch, '--track', `origin/${branch}`);
      } else {
        git(slot.path, 'switch', '-c', branch, '--no-track', ref);
      }
    }
    prepare(ctx, slot);
  } catch (error) {
    if (!slot.adopted) rmSync(lockFile(ctx, slot.name), { force: true });
    throw error;
  }

  log(`Ready. Switch the session into it with EnterWorktree (path: ${slot.path}), or work under that path.`);
  console.log(slot.path);
}

// --- Orca -------------------------------------------------------------------

// Orca's CLI, always with --json; it answers { ok, result } or { ok: false, error }. It talks
// to the running app, so a hung app must not hang status: a deadline, then "unavailable".
// Creating gets longer — Orca checks out the whole tree before it answers.
function orca(ctx, ...args) {
  const timeout = args[1] === 'create' ? 300_000 : 20_000;
  const result = spawnSync(ctx.orca.cli, [...args, '--json'], { cwd: ctx.main, encoding: 'utf8', timeout });
  if (result.error?.code === 'ETIMEDOUT') throw new Error(`orca ${args.join(' ')} did not answer within ${timeout / 1000} s — is Orca running?`);
  if (result.error?.code === 'ENOENT') {
    throw new Refusal(
      `The Orca CLI (${ctx.orca.cli}) was not found. Put Orca's bin folder on PATH, set "orca.cli" in ${ctx.configPath}, ` +
        'or switch back to the pool: workspace.mjs provider pool',
    );
  }
  let answer = null;
  try {
    answer = JSON.parse(result.stdout);
  } catch {
    /* not JSON — reported below */
  }
  if (result.status !== 0 || !answer?.ok) {
    const why = answer?.error?.message ?? (result.stderr || result.stdout || result.error?.message || '').trim();
    throw new Error(`orca ${args.join(' ')} failed:\n${why}`);
  }
  return answer.result;
}

// The worktrees Orca itself made for this repository, by canonical path → the path as Orca
// spells it (its selectors want that spelling). Orca lists every worktree of the repository —
// pool slots, Claude Code's, hand-made ones it imported — and only the ones it created carry
// a creatorProvenance; nothing else may be removed through it. null when Orca cannot be
// asked: then its worktrees are treated like any other tool's, listed and never removed.
function orcaWorktrees(ctx) {
  if (ctx.providerSetting === 'pool') return null;
  try {
    const list = orca(ctx, 'worktree', 'list', '--repo', ctx.orca.repo)?.worktrees ?? [];
    const made = list.filter((wt) => !wt.isMainWorktree && wt.path && wt.creatorProvenance);
    return new Map(made.map((wt) => [canonical(wt.path), wt.path]));
  } catch (error) {
    log(`Orca is unavailable — its worktrees are listed as other tools' (${error.message.split('\n').pop()}).`);
    return null;
  }
}

// feat/it-1181-gabaryty-skrytek → it-1181-gabaryty-skrytek: the type prefix only lengthens
// every path in the worktree, and Windows stops at 260 characters.
function folderName(branch, max) {
  const tail = branch.includes('/') ? branch.slice(branch.indexOf('/') + 1) : branch;
  return tail.replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, max).replace(/[-.]+$/, '') || 'work';
}

// A branch already out in a worktree Orca made is continued there: prepared like a fresh one,
// then handed to the session. Both providers use it, so a task started in Orca can go on from
// a CLI session, and the other way round.
function resumeOrcaWorktree(ctx, holder, branch) {
  log(`${basename(holder.path)}: resuming ${branch}`);
  prepare(ctx, { path: holder.path, name: basename(holder.path) }, ownStamps(holder.path));
  log(`Ready. Switch the session into it with EnterWorktree (path: ${holder.path}), or work under that path.`);
  console.log(holder.path);
}

function takeOrca(ctx, branch, { base, name } = {}) {
  if (!branch) throw new Refusal('Name the branch: take <branch-name>. An Orca worktree is made for one branch.');
  gitOk(ctx.main, 'fetch', '--prune', '--quiet', 'origin');
  const ref = baseRef(ctx, base);

  // Resuming: git allows one checkout per branch, so a branch already out somewhere is
  // continued there, or refused when that place is not ours to enter.
  const holder = worktrees(ctx).find((wt) => wt.branch === branch);
  if (holder?.path === ctx.main) {
    throw new Refusal(`${branch} is checked out in the main tree. Switch the main tree back to its base first — a branch can be out in one place only.`);
  }
  if (holder?.missing) {
    throw new Refusal(`${branch} is still registered to ${holder.path}, whose folder is gone. Run git worktree prune in ${ctx.main}, then take it again.`);
  }
  if (holder && isSlot(ctx, holder)) {
    throw new Refusal(`${branch} is in the pool slot ${basename(holder.path)}. Work there, or release it first: workspace.mjs release ${basename(holder.path)}`);
  }
  // Only a worktree Orca made is ours to prepare: copying files and running installs under
  // another tool's worktree — a live session's, an IDE's — would pull the ground from under it.
  if (holder && (holder.locked || !orcaWorktrees(ctx)?.has(holder.path))) {
    throw new Refusal(`${branch} is checked out in ${holder.path}, which Orca did not make${holder.locked ? ' and something holds locked' : ''}. Work there, or free it first.`);
  }
  if (holder) return resumeOrcaWorktree(ctx, holder, branch);

  const local = gitOk(ctx.main, 'show-ref', '--verify', '--quiet', `refs/heads/${branch}`);
  const remote = !local && gitOk(ctx.main, 'show-ref', '--verify', '--quiet', `refs/remotes/origin/${branch}`);
  const folder = name ?? folderName(branch, ctx.orca.nameMax);
  // Orca's CLI cannot reopen a branch that already exists — it would start a suffixed one
  // from the base instead. So an existing branch goes through a placeholder Orca creates,
  // and the worktree then switches to the real branch: Orca follows the folder, not the name.
  const requested = local || remote ? `claudius-tmp/${folder}-${Date.now().toString(36)}` : branch;
  log(`Creating the Orca worktree ${folder} for ${branch}${local || remote ? '' : ` from ${ref}`}…`);
  const created = orca(
    ctx, 'worktree', 'create', '--repo', ctx.orca.repo, '--name', folder, '--branch', requested,
    '--base-branch', ref, '--no-parent', '--setup', 'skip',
  )?.worktree;
  if (!created?.path || !existsSync(created.path)) {
    throw new Error(`orca worktree create gave no usable path:\n${JSON.stringify(created ?? null)}`);
  }
  const path = canonical(created.path);
  const actual = (created.branch ?? '').replace('refs/heads/', '');
  if (actual !== branch) {
    try {
      if (local) git(path, 'switch', '--quiet', branch);
      else if (remote) git(path, 'switch', '--quiet', '-c', branch, '--track', `origin/${branch}`);
      else git(path, 'switch', '--quiet', '-c', branch, '--no-track', ref);
    } catch (error) {
      // Typically another session took the same new branch a moment earlier. The worktree
      // is Orca's and holds nothing yet; say where it is rather than leave it unexplained.
      log(`Orca made ${path} on ${actual || 'no branch'}, but switching it to ${branch} failed. ` +
        `Remove it with: orca worktree rm --worktree "path:${created.path}" --delete-branch`);
      throw error;
    }
    if (actual) gitOk(ctx.main, 'branch', '-D', actual);
  }
  // Orca's own setup was skipped so the steps run here, before the path is printed: a
  // session entering the worktree finds its dependencies in place.
  try {
    prepare(ctx, { path, name: basename(path) }, ownStamps(path));
  } catch (error) {
    log(`The worktree is made (${path}), but preparing it failed. Fix the step, then run prepare inside it.`);
    throw error;
  }
  log(`Ready. Switch the session into it with EnterWorktree (path: ${path}), or work under that path.`);
  console.log(path);
}

// `prepare` from inside a worktree: what take would have run there. Orca's setup line for
// worktrees made in its own window, and a way to catch up after a merge moved the lockfile.
function prepareHere(ctx) {
  const repo = locateRepo(ctx.start);
  if (!repo.linked) {
    if (ctx.mode !== 'branches') throw new Refusal('Run prepare inside a worktree — the main tree is where copied files come from.');
    prepare(ctx, { path: ctx.main, name: 'main' });
    return;
  }
  const path = canonical(repo.worktree);
  const slot = slots(ctx).find((s) => s.path === path);
  prepare(ctx, { path, name: basename(path) }, slot ? undefined : ownStamps(path));
  log(`Prepared ${path}.`);
}

function findSlot(ctx, arg) {
  const all = slots(ctx);
  const slot = arg
    ? all.find((s) => s.name === arg || s.path === canonical(arg))
    : all.find((s) => ctx.start === s.path || ctx.start.startsWith(s.path + sep));
  if (!slot) throw new Refusal(arg ? `No slot named ${arg}.` : `Not inside a slot — name one: release ${ctx.prefix}-N.`);
  return slot;
}

function freeSlot(ctx, slot, { discard = false } = {}) {
  git(slot.path, 'switch', '--detach', '--quiet', ...(discard ? ['--discard-changes'] : []));
  rmSync(lockFile(ctx, slot.name), { force: true });
}

function release(ctx, arg, { force = false } = {}) {
  if (!arg) {
    const here = worktrees(ctx).slice(1)
      .find((wt) => !wt.missing && (ctx.start === wt.path || ctx.start.startsWith(wt.path + sep)));
    // Not a slot — an Orca worktree, Claude Code's own: there is nothing to give back, only
    // the check that leaving loses nothing.
    if (here && !isSlot(ctx, here)) {
      const name = basename(here.path);
      const reason = unsafeReason(here.path);
      if (reason) throw new Refusal(`${name}: ${reason}. Push first.`);
      log(`${name} is clean and pushed. It is not a pool slot, so nothing is freed: it stays for review follow-ups, ` +
        'and once its pull request merges, sweep or the tool that made it removes it. Leave it with ExitWorktree (action: keep).');
      return;
    }
  }
  const slot = findSlot(ctx, arg);
  const reason = unsafeReason(slot.path);
  if (reason && !force) throw new Refusal(`${slot.name} not released: ${reason}. Push first, or pass --force.`);
  freeSlot(ctx, slot, { discard: force });
  const onRemote = slot.branch && gitOk(ctx.main, 'show-ref', '--verify', '--quiet', `refs/remotes/origin/${slot.branch}`);
  const kept = slot.branch ? ` — branch ${slot.branch} kept locally${onRemote ? ' and on origin' : ''}` : '';
  log(`${slot.name} released${kept}. If the session is inside it, leave with ExitWorktree (action: keep).`);
}

// SessionEnd: the ending session's slots go back to the pool when nothing would be lost.
// Never refuses anything and never prints to stdout — a session must always be able to end.
// Under the mutex, because another session may be taking a slot at the same moment: a claim
// read here must still be the ending session's when it is removed.
function sessionEnd(ctx, sessionId) {
  withMutex(ctx, () => {
    for (const slot of slots(ctx)) {
      if (!isOwnClaim(readClaim(ctx, slot.name), sessionId)) continue;
      const reason = unsafeReason(slot.path);
      if (reason) {
        log(`${slot.name} stays claimed: ${reason}. Resume with take ${slot.branch ?? '<branch>'}.`);
        continue;
      }
      freeSlot(ctx, slot);
      log(`${slot.name} released at session end.`);
    }
  });
}

// Read from the claim files alone, so the hook spends no git process on the usual answer: no.
function holdsClaim(ctx, sessionId) {
  if (!existsSync(ctx.state)) return false;
  return readdirSync(ctx.state)
    .filter((file) => file.endsWith('.json') && !file.endsWith('.prepared.json'))
    .some((file) => isOwnClaim(readClaim(ctx, file.slice(0, -'.json'.length)), sessionId));
}

// Claude Code gives all SessionEnd hooks 1.5 seconds together, and a timeout declared by a
// plugin does not raise it. Checking and freeing a few slots of a large repository takes
// longer, so the hook only decides whether there is anything to do and leaves it to a
// process of its own. It runs in the main tree: a process inside a slot would hold its folder.
function detachSessionEnd(ctx, input) {
  spawn(process.execPath, [fileURLToPath(import.meta.url), 'session-end', '--now'], {
    cwd: ctx.main,
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
    env: { ...process.env, CLAUDIUS_SESSION_END: JSON.stringify({ session_id: input.session_id, cwd: ctx.main }) },
  }).unref();
}

// One GitHub query for every branch instead of one per worktree. Without gh the PR
// column stays empty and sweep does nothing, which is the safe failure.
//
// A pull request from a fork names a branch in the fork, chosen by whoever opened it, so
// only pull requests from this repository can speak for a local branch of the same name.
function pullRequestsByBranch(ctx) {
  const fields = 'headRefName,headRefOid,isCrossRepository,number,state';
  const result = spawnSync('gh', ['pr', 'list', '--state', 'all', '--limit', '300', '--json', fields], {
    cwd: ctx.main, encoding: 'utf8',
  });
  if (result.status !== 0) {
    log('gh is unavailable — pull request state skipped.');
    return new Map();
  }
  const byBranch = new Map();
  for (const pr of JSON.parse(result.stdout)) {
    if (pr.isCrossRepository || byBranch.has(pr.headRefName)) continue;
    byBranch.set(pr.headRefName, pr);
  }
  return byBranch;
}

// A merged pull request covers a local branch only when everything on the branch was in
// it: the branch tip is the head the PR merged, or an ancestor of it. A branch name can be
// reused after a merge, and its new commits are not upstream just because the old PR was.
// A head this clone never fetched cannot be checked, so it covers nothing.
//
// 'covers' | 'diverged' | 'unfetched'
function mergedCoverage(ctx, pr, branch) {
  if (typeof pr.headRefOid !== 'string' || !gitOk(ctx.main, 'cat-file', '-e', `${pr.headRefOid}^{commit}`)) {
    return 'unfetched';
  }
  return gitOk(ctx.main, 'merge-base', '--is-ancestor', `refs/heads/${branch}`, pr.headRefOid) ? 'covers' : 'diverged';
}

// --- branch mode ------------------------------------------------------------

// The local name of a remote base: origin/release/2026-w36 → release/2026-w36.
function localBase(ctx, ref) {
  const remote = ref === 'origin/HEAD' ? git(ctx.main, 'rev-parse', '--abbrev-ref', 'origin/HEAD') : ref;
  return remote.replace(/^origin\//, '');
}

function takeBranch(ctx, branch, { base } = {}) {
  if (!branch) throw new Refusal('Name the branch: take <branch-name>.');
  const current = git(ctx.main, 'branch', '--show-current');
  if (current !== branch && !isClean(ctx.main)) {
    throw new Refusal('The checkout has uncommitted changes — commit them first, or they would travel to the new branch. '
      + 'Several sessions at once need worktrees mode: workspace.mjs mode worktrees');
  }
  gitOk(ctx.main, 'fetch', '--prune', '--quiet', 'origin');
  const ref = baseRef(ctx, base);
  if (current === branch) {
    log(`Already on ${branch}.`);
  } else if (gitOk(ctx.main, 'show-ref', '--verify', '--quiet', `refs/heads/${branch}`)) {
    git(ctx.main, 'switch', '--quiet', branch);
  } else if (gitOk(ctx.main, 'show-ref', '--verify', '--quiet', `refs/remotes/origin/${branch}`)) {
    git(ctx.main, 'switch', '--quiet', '-c', branch, '--track', `origin/${branch}`);
  } else {
    git(ctx.main, 'switch', '--quiet', '-c', branch, '--no-track', ref);
  }
  prepare(ctx, { path: ctx.main, name: 'main' });
  log(`Ready on ${branch}, in ${ctx.main}.`);
  console.log(ctx.main);
}

function releaseBranch(ctx) {
  const reason = unsafeReason(ctx.main);
  if (reason) throw new Refusal(`Not leaving the branch: ${reason}. Push first.`);
  const target = localBase(ctx, baseRef(ctx));
  const left = git(ctx.main, 'branch', '--show-current');
  git(ctx.main, 'switch', '--quiet', target);
  gitOk(ctx.main, 'merge', '--ff-only', '--quiet', '@{u}');
  prepare(ctx, { path: ctx.main, name: 'main' });
  log(`Back on ${target}${left && left !== target ? ` — ${left} kept locally and on origin` : ''}.`);
}

function setMode(ctx, wanted) {
  if (!wanted) {
    log(`Mode: ${ctx.mode}  (${ctx.configPath})`);
    return;
  }
  if (!MODES.includes(wanted)) throw new Refusal(`Unknown mode "${wanted}". Use ${MODES.join(' or ')}.`);
  if (wanted === ctx.mode) {
    log(`Already in ${wanted} mode.`);
    return;
  }
  if (wanted === 'branches') {
    const busy = slots(ctx).filter((s) => claimState(readClaim(ctx, s.name)) !== 'free');
    for (const s of busy) log(`Note: ${s.name} (${s.branch ?? 'detached'}) is still claimed — finish or release it there.`);
  }
  writeFileSync(ctx.configPath, `${JSON.stringify({ ...ctx.raw, mode: wanted }, null, 2)}\n`);
  const next = {
    branches: 'take <branch> now switches this checkout; slots stay on disk for later.',
    worktrees: 'take <branch> now claims a worktree slot.',
    off: 'the hooks are silent and take/release refuse; the config and any slots are kept.',
  };
  log(`Mode: ${wanted} — ${next[wanted]}`);
}

const SESSION_KIND = () => (inOrcaSession() ? 'this session was started by Orca' : 'this session was not started by Orca');

function describeProvider(ctx) {
  return ctx.providerSetting === 'auto' ? `auto → ${ctx.provider} (${SESSION_KIND()})` : ctx.provider;
}

function setProvider(ctx, wanted) {
  if (!wanted) {
    log(`Provider: ${describeProvider(ctx)}  (${ctx.configPath})`);
    return;
  }
  if (!PROVIDERS.includes(wanted)) throw new Refusal(`Unknown provider "${wanted}". Use ${PROVIDERS.join(', ')}.`);
  if (wanted === ctx.providerSetting) {
    log(`Already ${wanted}.`);
    return;
  }
  writeFileSync(ctx.configPath, `${JSON.stringify({ ...ctx.raw, provider: wanted }, null, 2)}\n`);
  const next = {
    pool: 'take claims a slot of the pool.',
    orca: 'take creates an Orca worktree through the orca CLI.',
    auto: 'take uses Orca in sessions Orca started, the pool in the CLI and Claude Desktop.',
  };
  log(`Provider: ${wanted} — ${next[wanted]}`);
  if (ctx.mode !== 'worktrees') log(`Note: the provider applies in worktrees mode; this repository is in ${ctx.mode} mode.`);
}

function status(ctx) {
  if (ctx.mode === 'branches') {
    const branch = git(ctx.main, 'branch', '--show-current') || '(detached)';
    log(`Mode: branches — ${ctx.main} on ${branch}, ${unsafeReason(ctx.main) ?? 'clean and pushed'}.`);
  } else if (ctx.mode === 'worktrees') {
    log(`Mode: worktrees — provider ${describeProvider(ctx)}.`);
  }
  const orcaPaths = orcaWorktrees(ctx);
  const prs = pullRequestsByBranch(ctx);
  const rows = worktrees(ctx).slice(1).map((wt) => {
    const name = basename(wt.path);
    if (wt.missing) {
      return {
        worktree: `(gone) ${relative(ctx.main, wt.path) || wt.path}`,
        state: 'missing — git worktree prune',
        branch: wt.branch ?? '(detached)',
        changes: '',
        unpushed: '',
        pr: '',
        since: '',
      };
    }
    const slot = isSlot(ctx, wt);
    const claim = slot ? readClaim(ctx, name) : null;
    const pr = wt.branch ? prs.get(wt.branch) : null;
    return {
      worktree: slot ? name : orcaPaths?.has(wt.path) ? `(orca) ${name}` : `(other) ${relative(ctx.main, wt.path) || wt.path}`,
      state: slot ? claimState(claim) : (wt.locked ? 'locked' : ''),
      branch: wt.branch ?? '(detached)',
      changes: git(wt.path, 'status', '--porcelain').split(/\r?\n/).filter(Boolean).length,
      unpushed: unpushed(wt.path),
      pr: pr ? `${pr.number} ${pr.state}` : '',
      since: claim?.since?.slice(0, 16).replace('T', ' ') ?? '',
    };
  });
  if (rows.length === 0) log('No worktrees besides the main tree.');
  else console.table(rows);
}

function sweep(ctx, { yes = false } = {}) {
  const prs = pullRequestsByBranch(ctx);
  const orcaPaths = orcaWorktrees(ctx);
  let planned = 0;
  let gone = 0;
  for (const wt of worktrees(ctx).slice(1)) {
    const name = basename(wt.path);
    if (wt.missing) {
      gone++;
      log(`GONE ${name} (${wt.branch ?? 'detached'}): its folder no longer exists — ${yes ? 'pruned unless locked' : 'git worktree prune drops the entry'}.`);
      continue;
    }
    const slot = isSlot(ctx, wt);
    const claim = slot ? readClaim(ctx, name) : null;
    const pr = wt.branch ? prs.get(wt.branch) : null;
    const orphaned = slot && claimState(claim) === 'orphaned';

    if (slot && !claim) continue;
    if (!slot && wt.locked) continue; // someone's live session — Claude Code locks those
    const coverage = pr?.state === 'MERGED' ? mergedCoverage(ctx, pr, wt.branch) : null;
    const merged = coverage === 'covers';
    // Another tool's worktree — Claude Code's, an IDE's — is listed, never removed: that
    // tool keeps its own record of it, and a folder deleted underneath it leaves the tool
    // pointing at nothing. Orca's are the exception once Orca is a provider: Orca itself
    // removes them, so its record goes with the folder.
    if (!slot && merged && orcaPaths?.has(wt.path)) {
      const reason = unsafeReason(wt.path);
      if (reason) {
        log(`SKIP ${name} (${wt.branch}, PR ${pr.number} merged): ${reason} — check by hand.`);
        continue;
      }
      planned++;
      log(`${yes ? '' : '[dry run] '}remove Orca worktree ${name} — ${wt.branch}, PR ${pr.number} merged`);
      if (!yes) continue;
      try {
        orca(ctx, 'worktree', 'rm', '--worktree', `path:${orcaPaths.get(wt.path)}`);
        git(ctx.main, 'branch', '-D', wt.branch);
      } catch (error) {
        log(`FAILED ${name}: ${error.message.split('\n').pop()}`);
      }
      continue;
    }
    if (!slot) {
      if (merged) log(`LEAVE ${name} (${wt.branch}, PR ${pr.number} merged): not a slot of this pool — remove it with the tool that created it.`);
      continue;
    }
    if (coverage && !merged && !orphaned) {
      log(coverage === 'unfetched'
        ? `SKIP ${name} (${wt.branch}, PR ${pr.number} merged): its head is not in this clone — git fetch origin, then sweep again.`
        : `SKIP ${name} (${wt.branch}, PR ${pr.number} merged): the branch has commits that PR did not contain — check by hand.`);
      continue;
    }
    if (!merged && !orphaned) continue;

    const reason = unsafeReason(wt.path);
    const why = merged ? `PR ${pr.number} merged` : 'its session has ended';
    if (reason) {
      log(`SKIP ${name} (${wt.branch ?? 'detached'}, ${why}): ${reason} — check by hand.`);
      continue;
    }
    planned++;
    log(`${yes ? '' : '[dry run] '}release slot ${name} — ${wt.branch ?? 'detached'}, ${why}`);
    if (!yes) continue;
    try {
      freeSlot(ctx, { ...wt, name });
      // Squash merges leave the branch "unmerged" to git although its content is upstream.
      if (merged) git(ctx.main, 'branch', '-D', wt.branch);
    } catch (error) {
      log(`FAILED ${name}: ${error.message.split('\n').pop()}`);
    }
  }
  if (yes) git(ctx.main, 'worktree', 'prune');
  if (planned === 0 && gone === 0) log('Nothing to sweep.');
  else if (!yes) log('\nNothing changed. Run with --yes to apply.');
}

// --- init -------------------------------------------------------------------

function init(start, opts) {
  if (disabledEverywhere()) throw new Refusal('The workspace feature is switched off (CLAUDIUS_WORKSPACE=off).');
  const repo = locateRepo(start);
  if (!repo) throw new Refusal('Not inside a git repository.');
  const path = workspaceConfigPath(repo.main);
  if (existsSync(path) && !opts.force && !opts.dryRun) {
    throw new Refusal(`${path} already exists. Edit it, switch with "mode", or pass --force to replace it.`);
  }

  const { config, reasons, hints } = detectConfig(repo.main);
  if (opts.mode !== undefined) {
    if (!MODES.includes(opts.mode)) throw new Refusal(`Unknown mode "${opts.mode}". Use ${MODES.join(', ')}.`);
    config.mode = opts.mode;
  }
  if (opts.provider !== undefined) {
    if (!PROVIDERS.includes(opts.provider)) throw new Refusal(`Unknown provider "${opts.provider}". Use ${PROVIDERS.join(', ')}.`);
    config.provider = opts.provider;
  }
  if (opts.pool !== undefined) { config.pool = opts.pool; reasons.pool = 'given'; }
  if (opts.prefix !== undefined) config.prefix = opts.prefix;
  if (opts.size !== undefined) {
    const size = Number(opts.size);
    if (!Number.isInteger(size) || size < 1) throw new Refusal(`--size must be a whole number of at least 1, got "${opts.size}".`);
    config.size = size;
  }
  if (opts.base !== undefined) { config.base = opts.base; reasons.base = 'given'; }
  if (opts.protect !== undefined) {
    config.protect = opts.protect.split(',').map((p) => p.trim()).filter(Boolean);
    reasons.protect = 'given';
  }
  if (!/^[A-Za-z0-9._]+(?:-[A-Za-z0-9._]+)*$/.test(config.prefix)) {
    throw new Refusal(`"prefix" must be a plain folder name (letters, digits, dots, dashes), got "${config.prefix}".`);
  }
  if (config.mode === 'branches') {
    for (const key of ['pool', 'prefix', 'size', 'keep', 'copy', 'provider']) delete config[key];
  }

  for (const [key, why] of Object.entries(reasons)) if (key in config) log(`  ${key.padEnd(8)} ${why}`);
  for (const hint of hints) log(`  hint     ${hint}`);
  const text = `${JSON.stringify({ main: repo.main, ...config }, null, 2)}\n`;
  if (opts.dryRun) {
    log(`\nDry run — nothing written. Would create ${path}:`);
  } else {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    log(`\nWrote ${path} — a starting point: edit it freely, or remove it to opt out again.`);
  }
  process.stdout.write(text);
}

// --- entry ------------------------------------------------------------------

function readHookInput() {
  try {
    return JSON.parse(process.env.CLAUDIUS_SESSION_END ?? readFileSync(0, 'utf8'));
  } catch {
    return {};
  }
}

const [command = 'status', ...rest] = process.argv.slice(2);
const flag = (name) => rest.includes(name);
const option = (name) => (rest.includes(name) ? rest[rest.indexOf(name) + 1] : undefined);
const VALUED = new Set(['--base', '--name', '--mode', '--provider', '--pool', '--prefix', '--size', '--protect']);
const positional = rest.find((arg, i) => !arg.startsWith('--') && !VALUED.has(rest[i - 1]));

if (command === 'session-end') {
  // A hook: silent without a pool, and never a failing exit.
  try {
    const input = readHookInput();
    // After /clear the same process goes on working in the same slot.
    if (input.session_id && input.reason !== 'clear') {
      const ctx = loadContext(input.cwd || process.cwd());
      if (ctx.mode !== 'off' && holdsClaim(ctx, input.session_id)) {
        if (flag('--now')) sessionEnd(ctx, input.session_id);
        else detachSessionEnd(ctx, input);
      }
    }
  } catch (error) {
    if (!(error instanceof Refusal)) log(`session-end: ${error.message}`);
  }
  process.exit(0);
}

if (command === 'init') {
  try {
    init(process.cwd(), {
      mode: option('--mode'), provider: option('--provider'), pool: option('--pool'), prefix: option('--prefix'), size: option('--size'),
      base: option('--base'), protect: option('--protect'), dryRun: flag('--dry-run'), force: flag('--force'),
    });
    process.exit(0);
  } catch (error) {
    log(error.message);
    process.exit(error instanceof Refusal ? 2 : 1);
  }
}

try {
  const ctx = loadContext(process.cwd());
  // `provider <valid>` is how a bad value gets fixed, so it alone may run past one.
  if (ctx.configError && !(command === 'provider' && PROVIDERS.includes(positional))) throw new Refusal(ctx.configError);
  if (ctx.mode === 'off' && ['take', 'release'].includes(command)) {
    throw new Refusal('The workspace is off for this repository. Turn it on with: workspace.mjs mode worktrees (or branches)');
  }
  switch (command) {
    case 'status': status(ctx); break;
    case 'take':
      if (ctx.mode === 'branches') takeBranch(ctx, positional, { base: option('--base') });
      else if (ctx.provider === 'orca') takeOrca(ctx, positional, { base: option('--base'), name: option('--name') });
      else take(ctx, positional, { base: option('--base') });
      break;
    case 'prepare': prepareHere(ctx); break;
    case 'provider': setProvider(ctx, positional); break;
    case 'release':
      if (ctx.mode === 'branches' && !positional) releaseBranch(ctx);
      else release(ctx, positional, { force: flag('--force') });
      break;
    case 'mode': setMode(ctx, positional); break;
    case 'sweep': sweep(ctx, { yes: flag('--yes') }); break;
    default: throw new Refusal(`Unknown command: ${command}. Use init, status, take, release, prepare, mode, provider or sweep.`);
  }
} catch (error) {
  log(error.message);
  process.exit(error instanceof Refusal ? 2 : 1);
}
