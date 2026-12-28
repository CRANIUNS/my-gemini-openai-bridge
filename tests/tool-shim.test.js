/*
 * Unit tests for the tool calling shim.
 * Tests the normalized tool schema, prompt composition, extraction,
 * and argument validation using node:test.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const {
  normalizeTools,
  normalizeToolChoice,
  normalizeResponseFormat,
  validateStructuredOutput,
  extractSystemText,
  composePrompt,
  parseToolResponse,
  validateArguments,
  toolsSignature
} = require('../native-host/tool-shim');

// ---- normalizeTools ----
test('normalizeTools: valid tools', () => {
  const valid = [{
    type: 'function',
    function: {
      name: 'write_file',
      description: 'write a file',
      parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } } }
    }
  }];
  const n = normalizeTools(valid);
  assert.strictEqual(n.length, 1);
  assert.strictEqual(n[0].name, 'write_file');
});

test('normalizeTools: empty array', () => {
  assert.strictEqual(normalizeTools([]).length, 0);
});

test('normalizeTools: null', () => {
  assert.strictEqual(normalizeTools(null).length, 0);
});

test('normalizeTools: non-function throws', () => {
  assert.throws(() => normalizeTools([{ type: 'web_search' }]), /type 'function'/);
});

test('normalizeTools: missing name throws', () => {
  assert.throws(() => normalizeTools([{ type: 'function', function: {} }]), /function\.name/);
});

test('normalizeTools: bad name chars throws', () => {
  assert.throws(() => normalizeTools([{ type: 'function', function: { name: 'bad name!' } }]), /function\.name/);
});

test('normalizeTools: hyphenated name is allowed', () => {
  const n = normalizeTools([{ type: 'function', function: { name: 'read-file' } }]);
  assert.strictEqual(n[0].name, 'read-file');
});

test('normalizeTools: duplicate names throws', () => {
  const dup = [
    { type: 'function', function: { name: 'tool', parameters: {} } },
    { type: 'function', function: { name: 'tool', parameters: {} } }
  ];
  assert.throws(() => normalizeTools(dup), /duplicate/);
});

// ---- validateArguments ----
test('validateArguments: valid args', () => {
  assert.strictEqual(
    validateArguments({ path: '/a', content: 'hi' }, { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } } }).ok,
    true
  );
});

test('validateArguments: missing required', () => {
  assert.strictEqual(
    validateArguments({ path: '/a' }, { type: 'object', required: ['content'], properties: { path: { type: 'string' }, content: { type: 'string' } } }).ok,
    false
  );
});

test('validateArguments: wrong type', () => {
  assert.strictEqual(
    validateArguments({ path: 123 }, { type: 'object', properties: { path: { type: 'string' } } }).ok,
    false
  );
});

test('validateArguments: non-object args', () => {
  assert.strictEqual(validateArguments('not-an-object', { type: 'object' }).ok, false);
});

test('validateArguments: empty ok', () => {
  assert.strictEqual(validateArguments({}, { type: 'object', properties: {} }).ok, true);
});

test('validateArguments: invalid or overly long regex pattern returns error', () => {
  const invalid = validateArguments({ x: 'abc' }, { type: 'object', properties: { x: { type: 'string', pattern: '[unclosed' } } });
  assert.strictEqual(invalid.ok, false);
  assert.match(invalid.error, /regex pattern/i);

  const tooLong = validateArguments({ x: 'abc' }, { type: 'object', properties: { x: { type: 'string', pattern: 'a'.repeat(300) } } });
  assert.strictEqual(tooLong.ok, false);
  assert.match(tooLong.error, /overly long pattern/i);
});

test('validateArguments: enforces maximum schema depth', () => {
  let schema = { type: 'string' };
  let value = 'leaf';
  for (let i = 0; i < 40; i++) {
    schema = { type: 'object', properties: { a: schema } };
    value = { a: value };
  }
  const res = validateArguments(value, schema);
  assert.strictEqual(res.ok, false);
  assert.match(res.error, /maximum schema depth/i);
});

// ---- composePrompt ----
test('composePrompt: includes tool definitions (with default contentToText)', () => {
  const tools = [{ name: 'write_file', description: 'write a file', parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } } } }];
  const msgs = [{ role: 'user', content: 'create a file' }];
  const p = composePrompt(msgs, tools);
  assert.ok(p.includes('TOOL CALLING PROTOCOL'));
  assert.ok(p.includes('write_file'));

  const compact = composePrompt(msgs, tools, undefined, { compactProtocol: true });
  assert.ok(compact.includes('same tools as earlier in this conversation'));
  assert.ok(!compact.includes('AVAILABLE TOOLS (JSON Schema):'));
  assert.match(toolsSignature(tools), /^[a-f0-9]{64}$/);
});

// ---- parseToolResponse ----
test('parseToolResponse: valid tool call', () => {
  const tools = [{ name: 'write_file', description: 'write', parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } } } }];
  const text = '<tool_call>{"name": "write_file", "arguments": {"path": "/a", "content": "hi"}}</tool_call>';
  const result = parseToolResponse(text, tools);
  assert.ok(result);
  assert.strictEqual(result.type, 'function');
  assert.strictEqual(result.function.name, 'write_file');
  assert.deepStrictEqual(JSON.parse(result.function.arguments), { path: '/a', content: 'hi' });
});

test('parseToolResponse: no tool call', () => {
  assert.strictEqual(parseToolResponse('just plain text', []), null);
});

test('parseToolResponse: malformed tag', () => {
  assert.throws(() => parseToolResponse('<tool_call>{bad json}</tool_call>', [{ name: 'write_file' }]), /invalid tool call/);
});

test('parseToolResponse: unknown tool', () => {
  assert.throws(() => parseToolResponse('<tool_call>{"name": "unknown_tool", "arguments": {}}</tool_call>', [{ name: 'write_file' }]), /invalid tool call/);
});

test('parseToolResponse: schema violation', () => {
  const tools = [{ name: 'write_file', parameters: { type: 'object', required: ['path'], properties: { path: { type: 'string' } } } }];
  assert.throws(() => parseToolResponse('<tool_call>{"name": "write_file", "arguments": {}}</tool_call>', tools), /invalid tool call/);
});

test('normalizeToolChoice: validates none, auto, required and function', () => {
  const tools = [{ name: 'a' }, { name: 'b' }];
  assert.deepStrictEqual(normalizeToolChoice(undefined, []), { mode: 'none', name: null });
  assert.deepStrictEqual(normalizeToolChoice(undefined, tools), { mode: 'auto', name: null });
  assert.deepStrictEqual(normalizeToolChoice('none', tools), { mode: 'none', name: null });
  assert.deepStrictEqual(normalizeToolChoice('required', tools), { mode: 'required', name: null });
  assert.deepStrictEqual(
    normalizeToolChoice({ type: 'function', function: { name: 'b' } }, tools),
    { mode: 'function', name: 'b' }
  );
  assert.throws(() => normalizeToolChoice('required', []), /requires non-empty tools/);
  assert.throws(() => normalizeToolChoice({ type: 'function', function: { name: 'missing' } }, tools), /unknown tool/);
});

test('normalizeResponseFormat and validateStructuredOutput', () => {
  assert.strictEqual(normalizeResponseFormat(null), null);
  assert.strictEqual(normalizeResponseFormat({ type: 'text' }), null);
  const objFmt = normalizeResponseFormat({ type: 'json_object' });
  assert.strictEqual(validateStructuredOutput('{"a":1}', objFmt), '{"a":1}');
  assert.throws(() => validateStructuredOutput('[1,2]', objFmt), /invalid structured output/);

  const schemaFmt = normalizeResponseFormat({
    type: 'json_schema',
    json_schema: { name: 's', schema: { type: 'object', required: ['n'], properties: { n: { type: 'integer' } } } }
  });
  assert.strictEqual(validateStructuredOutput('{"n":42}', schemaFmt), '{"n":42}');
  assert.throws(() => validateStructuredOutput('{"n":"x"}', schemaFmt), /schema validation/);
  assert.throws(() => normalizeResponseFormat({ type: 'json_schema' }), /json_schema\.schema/);
});

test('extractSystemText collects system and developer messages', () => {
  const out = extractSystemText([
    { role: 'system', content: 'be concise' },
    { role: 'user', content: 'hi' },
    { role: 'developer', content: 'reply in pt-BR' }
  ]);
  assert.strictEqual(out, 'be concise\n\nreply in pt-BR');
});
