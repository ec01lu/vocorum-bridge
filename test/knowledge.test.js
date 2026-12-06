import assert from 'node:assert/strict'
import { test } from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { knowledgeView, skillOf, skillsFor, skillsText } from '../src/knowledge.js'

function makeHome() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcb-know-'))
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true })
  fs.mkdirSync(path.join(dir, '.agents', 'skills', 'home-skill'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'data', 'captain.md'), '# Captain\n\n- Short answers.\n')
  fs.writeFileSync(path.join(dir, 'data', 'learnings.md'), '# Learnings\n\n- Check first.\n')
  fs.writeFileSync(
    path.join(dir, '.agents', 'skills', 'home-skill', 'SKILL.md'),
    '---\nname: home-skill\ndescription: A home skill.\n---\n\nBody.\n',
  )
  return dir
}

test('knowledgeView mirrors preferences, memories and skills, read-only', () => {
  const dir = makeHome()
  const home = { name: 'lab', path: dir }
  const view = knowledgeView(home)
  assert.deepEqual(
    view.items.map((i) => i.id),
    ['captain', 'learnings', 'skills'],
  )
  assert.match(view.items[0].title, /Preferences - data\/captain\.md \(lab\)/)
  assert.match(view.items[0].body, /Short answers/)
  assert.match(view.items[1].body, /Check first/)
  assert.match(view.items[2].body, /home-skill - A home skill\./)
})

test('the stamp changes when a source file changes and not otherwise', () => {
  const dir = makeHome()
  const home = { name: 'lab', path: dir }
  const a = knowledgeView(home)
  const b = knowledgeView(home)
  assert.equal(a.stamp, b.stamp)
  fs.writeFileSync(path.join(dir, 'data', 'learnings.md'), '# Learnings\n\n- Changed.\n')
  const c = knowledgeView(home)
  assert.notEqual(a.stamp, c.stamp)
  assert.match(c.items[1].body, /Changed/)
})

test('a missing captain.md or learnings.md is said plainly, not faked', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcb-know-'))
  const view = knowledgeView({ name: 'lab', path: dir })
  assert.match(view.items[0].body, /\(no data\/captain\.md\)/)
  assert.match(view.items[1].body, /\(no data\/learnings\.md\)/)
  assert.match(view.items[2].body, /none found|^- /m)
})

test('skillOf reads front matter and skips files without a name or description', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcb-know-'))
  const file = path.join(dir, 'SKILL.md')
  fs.writeFileSync(file, '---\nname: x\ndescription: does x\n---\n')
  assert.deepEqual(skillOf(file), { name: 'x', description: 'does x', file })
  fs.writeFileSync(file, 'no front matter')
  assert.equal(skillOf(file), null)
  assert.equal(skillOf(path.join(dir, 'nope.md')), null)
})

test('skillsFor dedupes by name with the home skill winning', () => {
  const dir = makeHome()
  const skills = skillsFor(dir)
  assert.ok(skills.some((s) => s.name === 'home-skill' && s.description === 'A home skill.'))
  const names = skills.map((s) => s.name)
  assert.equal(new Set(names).size, names.length)
  assert.match(skillsText(dir), /Available skills \(read-only\)/)
})
