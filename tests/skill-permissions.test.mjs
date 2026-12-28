// A skill's reference files live in the plugin's folder, outside the user's working
// directory, and Claude Code does not let a skill read them on its own: without a grant the
// read prompts, or is denied in an unattended run, and `implement` then works without its
// quality bar and review rules. Nothing fails visibly, so these tests watch for it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { REPO_ROOT } from './helpers.mjs';

const SKILLS = join(REPO_ROOT, 'skills');

const skills = readdirSync(SKILLS).map((name) => {
  const path = join(SKILLS, name, 'SKILL.md');
  const text = readFileSync(path, 'utf8').replace(/\r\n/g, '\n');
  const end = text.indexOf('\n---\n', 4);
  const frontmatter = text.slice(0, end);
  const list = frontmatter.match(/\nallowed-tools:\n((?: {2}- .+(?:\n|$))+)/)?.[1] ?? '';
  return { name, path, body: text.slice(end), grants: [...list.matchAll(/ {2}- (.+)/g)].map((m) => m[1]) };
});

const links = (body) => [...body.matchAll(/\]\((\.{1,2}\/[^)#]+\.md)(?:#[^)]*)?\)/g)].map((m) => m[1]);

test('a skill that links to reference files may read them, and they exist', () => {
  for (const { name, path, body, grants } of skills) {
    const files = links(body);
    for (const file of files) assert.ok(existsSync(resolve(dirname(path), file)), `${name} links to ${file}, which does not exist`);
    if (files.length) assert.ok(grants.includes('Read(${CLAUDE_PLUGIN_ROOT}/**)'), `${name} cannot read its own reference files`);
  }
});

test('a skill that uses the private context directory may read it', () => {
  for (const { name, body, grants } of skills) {
    if (body.includes('~/.claude/context/')) assert.ok(grants.includes('Read(~/.claude/context/**)'), `${name} cannot read the private context`);
  }
});

test('no skill grants itself anything but reading', () => {
  // Writes stay with the user's own permission mode: the context directory also holds
  // workspace.json, whose prepare steps are shell commands.
  for (const { name, grants } of skills) {
    assert.deepEqual(grants.filter((rule) => !rule.startsWith('Read(')), [], name);
  }
});

test('a plan run saves its state before it touches the code', () => {
  const run = readFileSync(join(SKILLS, 'implement', 'MILESTONES.md'), 'utf8');
  assert.match(run, /\*\*Save the state before touching the code\.\*\*/);
  assert.match(run, /If it is refused, stop there/);
});
