import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { fileURLToPath } from 'node:url'
const require = createRequire(import.meta.url)
const source = new URL('../../src/server/models/brain-adapter.ts', import.meta.url)
const external = process.env.AION_TEST_ZOD_PACKAGE
let contract
if (external) {
  const esbuild = require(process.env.AION_TEST_ESBUILD_PACKAGE)
  const built = await esbuild.build({
    entryPoints: [fileURLToPath(source)], bundle: true, write: false, platform: 'node', format: 'esm',
    alias: { zod: require.resolve(external) },
  })
  contract = await import('data:text/javascript;base64,' + Buffer.from(built.outputFiles[0].text).toString('base64'))
} else {
  contract = await import(pathToFileURL(fileURLToPath(source)).href)
}
const { parseBrainStepResult } = contract
const fixture = {
  operationId: 'local-operation', status: 'COMPLETE', startedAt: '2026-12-12T15:33:00Z',
  proposals: [{ kind: 'RESPONSE', text: 'Resposta de teste', complete: true }],
  contentSegments: [], toolCalls: [],
}
test('a synthetic response retains unknown usage without inferring zero', () => {
  assert.equal(parseBrainStepResult('local-operation', fixture).usage, undefined)
  assert.deepEqual(parseBrainStepResult('local-operation', { ...fixture, usage: { output: 0 } }).usage, { output: 0 })
})
test('the response is bound to the expected operation', () => {
  assert.throws(() => parseBrainStepResult('different', fixture), /BRAIN_OPERATION_MISMATCH/)
})
test('a proposal cannot include additional authority, and nested fields are bounded', () => {
  for (const proposal of [
    { kind: 'EXECUTE', text: 'unexpected' },
    { ...fixture.proposals[0], permissions: 'unexpected' },
    { ...fixture.proposals[0], text: 'a'.repeat(16_001) },
  ]) assert.throws(() => parseBrainStepResult('local-operation', { ...fixture, proposals: [proposal] }))
})
test('uncertain results do not invent usage or a terminal provider acknowledgement', () => {
  const { usage, providerRequestId, status } = parseBrainStepResult('local-operation', { ...fixture, status: 'UNCERTAIN', proposals: [] })
  assert.equal(status, 'UNCERTAIN')
  assert.equal(usage, undefined)
  assert.equal(providerRequestId, undefined)
})
test('timestamps and invalid usage are rejected', () => {
  assert.throws(() => parseBrainStepResult('local-operation', { ...fixture, finishedAt: '2026-12-12T15:32:00Z' }))
  assert.throws(() => parseBrainStepResult('local-operation', { ...fixture, usage: { input: -1 } }))
})
