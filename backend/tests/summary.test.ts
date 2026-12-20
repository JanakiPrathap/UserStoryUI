import assert from 'node:assert/strict'
import { once } from 'node:events'
import { resolve } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import react from '@vitejs/plugin-react'
import express from 'express'
import { test } from 'node:test'
import { createServer } from 'vite'
import { buildPrompt } from '../src/prompt'
import { GenerateRequestSchema } from '../src/schemas'
import { createGenerateRouter } from '../src/routes/generate'

test('Summary field is optional and appears between Story Title and Description', async () => {
  const vite = await createServer({
    root: resolve(process.cwd(), '../frontend'),
    configFile: false,
    plugins: [react()],
    server: { middlewareMode: true },
    appType: 'custom'
  })

  try {
    const { default: App } = await vite.ssrLoadModule('/src/App.tsx')
    const markup = renderToStaticMarkup(createElement(App))
    const titleIndex = markup.indexOf('id="storyTitle"')
    const summaryIndex = markup.indexOf('id="summary"')
    const descriptionIndex = markup.indexOf('id="description"')
    const summaryField = markup.match(/<textarea id="summary"[^>]*>/)?.[0]

    assert.ok(titleIndex >= 0)
    assert.ok(summaryIndex > titleIndex && summaryIndex < descriptionIndex)
    assert.match(markup, /placeholder="Short summary of the story \(optional\)\.\.\."/)
    assert.ok(summaryField)
    assert.doesNotMatch(summaryField, /\brequired\b/)
  } finally {
    await vite.close()
  }
})

test('request validation accepts an optional Summary and preserves existing required fields', () => {
  const existingRequest = {
    storyTitle: 'A story',
    acceptanceCriteria: 'Criteria'
  }

  assert.equal(GenerateRequestSchema.safeParse(existingRequest).success, true)
  assert.equal(
    GenerateRequestSchema.safeParse({ ...existingRequest, summary: 'Short overview' }).success,
    true
  )
  assert.equal(GenerateRequestSchema.safeParse({ storyTitle: 'A story' }).success, false)
})

test('prompt includes a non-empty Summary and omits blank summaries', () => {
  const baseRequest = {
    storyTitle: 'A story',
    acceptanceCriteria: 'Criteria',
    description: 'Description'
  }
  const withSummary = buildPrompt({ ...baseRequest, summary: 'Short overview' })
  const withoutSummary = buildPrompt({ ...baseRequest, summary: '   ' })

  assert.match(withSummary, /Summary:\nShort overview/)
  assert.doesNotMatch(withoutSummary, /Summary:/)
  assert.match(withoutSummary, /Story Title: A story/)
  assert.match(withoutSummary, /Acceptance Criteria:\nCriteria/)
  assert.match(withoutSummary, /Description:\nDescription/)
})

test('POST /api/generate-tests forwards Summary and still accepts requests without one', async () => {
  const prompts: string[] = []
  const app = express()
  app.use(express.json())
  app.use('/api/generate-tests', createGenerateRouter(() => ({
    generateTests: async (_systemPrompt, userPrompt) => {
      prompts.push(userPrompt)
      return {
        content: JSON.stringify({
          cases: [],
          promptTokens: 1,
          completionTokens: 1
        }),
        model: 'test-model',
        promptTokens: 1,
        completionTokens: 1
      }
    }
  })))

  const server = app.listen(0)
  await once(server, 'listening')

  try {
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    const endpoint = `http://127.0.0.1:${address.port}/api/generate-tests`

    const summaryResponse = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        storyTitle: 'A story',
        summary: 'Short overview',
        acceptanceCriteria: 'Criteria'
      })
    })
    assert.equal(summaryResponse.status, 200)
    assert.match(prompts[0], /Summary:\nShort overview/)

    const existingRequestResponse = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        storyTitle: 'Existing story',
        acceptanceCriteria: 'Existing criteria'
      })
    })
    assert.equal(existingRequestResponse.status, 200)
    assert.match(prompts[1], /Story Title: Existing story/)
    assert.doesNotMatch(prompts[1], /Summary:/)
  } finally {
    server.close()
    await once(server, 'close')
  }
})
