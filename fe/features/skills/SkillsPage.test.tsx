import assert from 'node:assert/strict';
import test from 'node:test';
import { parse } from 'yaml';
import { skillInstructions, skillMarkdown } from './SkillPackageEditor.js';

function metadata(markdown: string) {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(markdown);
  assert.ok(match);
  return parse(match[1]);
}

test('new Skill metadata round-trips YAML punctuation, line breaks and numeric names as strings', () => {
  const description = 'Note: #tag\n---\n"quoted"';
  const instructions = '# Start here\n';
  const markdown = skillMarkdown('', '123', description, instructions);
  assert.deepEqual(metadata(markdown), { name: '123', description });
  assert.equal(skillInstructions(markdown), instructions);
});

test('editing preserves other frontmatter fields and the CRLF instructions', () => {
  const instructions = '\r\n# Run the tool\r\n';
  const original = '\uFEFF---\r\nname: !!int 123\r\ndescription: old\r\nlicense: MIT\r\nextra: [a, b]\r\n---\r\n' + instructions;
  const markdown = skillMarkdown(original, 'new-name', '', skillInstructions(original));
  assert.deepEqual(metadata(markdown), { name: 'new-name', description: '', license: 'MIT', extra: ['a', 'b'] });
  assert.equal(skillInstructions(markdown), instructions);
});

test('editing retains plain Markdown and malformed legacy headers in the instructions', () => {
  for (const original of ['# Plain Markdown\n', '---\nname: [broken\n---\n# Existing instructions\n']) {
    const markdown = skillMarkdown(original, 'retained', 'Description', skillInstructions(original));
    assert.deepEqual(metadata(markdown), { name: 'retained', description: 'Description' });
    assert.equal(skillInstructions(markdown), original);
  }
});
