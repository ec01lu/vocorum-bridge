import assert from 'node:assert/strict'
import { test } from 'node:test'
import { draftOf, inputBox } from '../src/draft.js'
import { screen } from './helpers/fake-herdr.js'

test('an empty input line is empty, not a draft', () => {
  assert.deepEqual(inputBox(screen()), { kind: 'empty' })
})

test('half-typed text is a draft and is returned whole', () => {
  const box = inputBox(screen({ draft: 'hold on, do not send this' }))
  assert.equal(box.kind, 'draft')
  assert.equal(box.text, 'hold on, do not send this')
})

test('several typed rows come back as several lines', () => {
  const box = inputBox(screen({ draft: 'first line\nsecond line' }))
  assert.equal(box.kind, 'draft')
  assert.equal(box.text, 'first line\nsecond line')
})

test('a screen without the editor rules is unknown, never a send', () => {
  assert.deepEqual(inputBox('no rules here\njust output'), { kind: 'unknown' })
  assert.deepEqual(inputBox(''), { kind: 'unknown' })
  assert.deepEqual(inputBox(null), { kind: 'unknown' })
})

test('a one-character rule is not a rule', () => {
  assert.deepEqual(inputBox('╭─╮\ntyped\n╰─╯'), { kind: 'unknown' })
})

test('draftOf returns text only for a draft', () => {
  assert.equal(draftOf(screen({ draft: 'x' })), 'x')
  assert.equal(draftOf(screen()), null)
})
