import { expect, it } from 'vitest'
import { assertNativeDevinCatalog, assertBridgeCatalog } from '../../../scripts/devin-live-catalog.ts'
import { classifyDevinCliTool } from '../../../scripts/devin-live-cli-tool.ts'

const tools: Array<Parameters<typeof assertNativeDevinCatalog>[0][number]> = [
  {
    name: 'subagent',
    schema: {
      type: 'object',
      properties: { name: {}, description: {}, prompt: {} },
      required: ['description', 'prompt'],
    },
  },
  {
    name: 'send_message',
    schema: { type: 'object', properties: { agent: {}, message: {} }, required: ['agent', 'message'] },
  },
  ...['list_agents', 'wait_agent', 'team_task_create', 'team_task_get', 'team_task_list', 'team_task_update'].map(
    (name) => ({ name, schema: { type: 'object', properties: {} } }),
  ),
]
it('checks the native team definitions independently of ACP visibility', () => {
  expect(() => assertNativeDevinCatalog(tools)).not.toThrow()
  for (const missing of ['subagent', 'send_message']) {
    expect(() => assertNativeDevinCatalog(tools.filter((t) => t.name !== missing))).toThrow(
      'LIVE_CATALOG_REQUIRED_' + missing,
    )
  }
  const stale = structuredClone(tools)
  stale[1] = {
    name: 'send_message',
    schema: { type: 'object', properties: { target: {}, message: {} }, required: ['target', 'message'] },
  }
  expect(() => assertNativeDevinCatalog(stale)).toThrow('LIVE_CATALOG_SEND_REQUIRED')
})
it('requires the exact filtered bridge schemas and rejects additional native tools', () => {
  const allowed = [{ name: 'present', schema: { type: 'object' } }]
  expect(() => assertBridgeCatalog(allowed, structuredClone(allowed))).not.toThrow()
  expect(() => assertBridgeCatalog(allowed, [])).toThrow('LIVE_CATALOG_BRIDGE_MISMATCH')
  expect(() => assertBridgeCatalog(allowed, [...allowed, ...tools])).toThrow('LIVE_CATALOG_BRIDGE_MISMATCH')
  expect(() => assertBridgeCatalog(allowed, [{ name: 'present', schema: {} }])).toThrow('LIVE_CATALOG_SCHEMA_MISMATCH')
})
it('distinguishes exact DSH calls from discovery and private delegation without printing identifiers', () => {
  expect(classifyDevinCliTool('mcp__dsh__subagent', undefined, undefined)).toBe('dsh-subagent')
  expect(classifyDevinCliTool('call_mcp_tool', 'send_message', 'dsh')).toBe('dsh-send-message')
  expect(classifyDevinCliTool('call_mcp_tool', 'subagent', 'other')).toBe('mcp-dispatch')
  expect(classifyDevinCliTool('subagent', undefined, undefined)).toBe('native-subagent')
  expect(classifyDevinCliTool('list_mcp_tools', 'private-query', 'private-server')).toBe('mcp-discovery')
  expect(classifyDevinCliTool('private-tool-name', 'private-query', 'private-server')).toBe('other')
})
