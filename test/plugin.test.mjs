import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { apply } from '../index.js'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const fixture = join(root, 'test', 'fixtures', 'hello.png')
const powershell = process.env.SystemRoot
  ? join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  : 'powershell.exe'

function realOcrSkipReason() {
  if (process.platform !== 'win32') return 'Windows only'
  const probe = spawnSync(
    powershell,
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      '[void][Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]; ' +
        '[Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages.Count',
    ],
    { encoding: 'utf8' },
  )
  if (probe.status !== 0) return `Windows OCR unavailable: ${probe.stderr.trim()}`
  if (Number(probe.stdout.trim()) === 0) return 'no Windows OCR language pack'
  return null
}

const realOcrSkip = realOcrSkipReason() ?? false

function setup({ hostPath, approval, workingDirectory, ...config } = {}) {
  const tools = []
  const hooks = new Map()
  const services = new Map()
  if (approval !== undefined) services.set('approval', approval)
  if (workingDirectory !== undefined) services.set('workingDirectory', workingDirectory)
  const ctx = {
    tools: { register(tool) { tools.push(tool) } },
    on(event, handler) { hooks.set(event, handler) },
    attachments: { imageHostPath: () => hostPath },
    get(name) { return services.get(name) },
  }
  apply(ctx, { language: '', timeoutMs: 30000, autoOcr: true, ...config })
  return { tools, hooks }
}

function imageMessage(name, id = 'sha256:test') {
  return createUserMessage({
    content: [
      { type: 'text', text: 'see this image' },
      {
        type: 'image',
        attachment: {
          attachmentId: id,
          mediaType: 'image/png',
          bytes: 1,
          width: 1,
          height: 1,
          name,
        },
      },
    ],
    source: { kind: 'user' },
  })
}

function preStepPayload(agent, messages) {
  return { agent, messages, turn: 1, step: 1, signal: new AbortController().signal }
}

test('registers the local_ocr tool', () => {
  const { tools } = setup()
  assert.equal(tools.length, 1)
  assert.equal(tools[0].name, 'local_ocr')
  assert.equal(typeof tools[0].execute, 'function')
})

test('validates required image_path argument', async () => {
  const { tools } = setup()
  await assert.rejects(
    tools[0].execute({}, { signal: new AbortController().signal, agent: { session: { header: { cwd: root } } } }),
    (error) => error.name === 'ToolArgsError' && error.code === 'INVALID_ARGS',
  )
})

test('passes a rejected pre-step decision through', async () => {
  const { hooks } = setup({ hostPath: fixture })
  const handler = hooks.get('agent/pre-step')
  const message = imageMessage('reject.png')
  const decision = await handler(preStepPayload({}, [message]), async () => ({ kind: 'reject' }))
  assert.equal(decision.kind, 'reject')
})

test('injects an OCR notice for images in user messages', async () => {
  const { hooks } = setup({ hostPath: fixture })
  const handler = hooks.get('agent/pre-step')
  const message = imageMessage('shot.png')
  const decision = await handler(
    preStepPayload({}, [message]),
    async () => ({ kind: 'enter', messages: [message] }),
  )

  assert.equal(decision.kind, 'enter')
  assert.equal(decision.messages.length, 2)
  assert.equal(decision.messages[0], message)
  assert.equal(decision.messages[1].role, 'user')
  assert.equal(decision.messages[1].source.kind, 'local-ocr-plus')
  assert.equal(decision.messages[1].source.form, 'notice')
  assert.match(decision.messages[1].content[0].text, /^\[local_ocr\]/)
})

test('does not OCR the same message twice', async () => {
  const { hooks } = setup({ hostPath: fixture })
  const handler = hooks.get('agent/pre-step')
  const agent = {}
  const message = imageMessage('once.png')
  const next = async () => ({ kind: 'enter', messages: [message] })

  await handler(preStepPayload(agent, [message]), next)
  const second = await handler(preStepPayload(agent, [message]), next)

  assert.equal(second.messages.length, 1)
  assert.equal(second.messages[0], message)
})

test('reports OCR failures without breaking the step', async () => {
  const { hooks } = setup({ hostPath: undefined })
  const handler = hooks.get('agent/pre-step')
  const message = imageMessage('missing.png')
  const decision = await handler(
    preStepPayload({}, [message]),
    async () => ({ kind: 'enter', messages: [message] }),
  )

  assert.equal(decision.messages.length, 2)
  assert.match(decision.messages[1].content[0].text, /OCR 失败/)
})

test('does not register the pre-step hook when autoOcr is disabled', () => {
  const { hooks } = setup({ hostPath: fixture, autoOcr: false })
  assert.equal(hooks.size, 0)
})

test('runs the Windows OCR engine on the fixture image', { skip: realOcrSkip }, async () => {
  const { tools } = setup()
  const value = await tools[0].execute(
    { image_path: fixture },
    { signal: new AbortController().signal, agent: { session: { header: { cwd: root } } } },
  )
  assert.match(value, /HELLO/)
  assert.match(value, /123/)
})

test('injects real OCR text for an attached image', { skip: realOcrSkip }, async () => {
  const { hooks } = setup({ hostPath: fixture })
  const handler = hooks.get('agent/pre-step')
  const message = imageMessage('hello.png')
  const decision = await handler(
    preStepPayload({}, [message]),
    async () => ({ kind: 'enter', messages: [message] }),
  )
  assert.match(decision.messages[1].content[0].text, /HELLO/)
})

function execWithCwd(cwd) {
  return { signal: new AbortController().signal, agent: { session: { header: { cwd } } } }
}

function recordingApproval(outcome) {
  const requests = []
  const approval = {
    async request(request) {
      requests.push(request)
      return outcome
    },
  }
  return { approval, requests }
}

test('requires approval before reading an image outside the workspace', async () => {
  const { approval, requests } = recordingApproval('rejected')
  const { tools } = setup({ approval })
  const outside = join(root, '..', 'outside-image.png')
  await assert.rejects(
    tools[0].execute({ image_path: outside }, execWithCwd(root)),
    /rejected reading an image outside the session workspace/,
  )
  assert.equal(requests.length, 1)
  assert.equal(requests[0].toolName, 'local_ocr')
  assert.equal(requests[0].agent.session.header.cwd, root)
  assert.match(requests[0].displayReason.zh, /工作区外/)
  assert.match(requests[0].displayReason.en, /outside the workspace/)
})

test('denies outside-workspace images without an approval channel', async () => {
  const { tools } = setup()
  const outside = join(root, '..', 'outside-image.png')
  await assert.rejects(
    tools[0].execute({ image_path: outside }, execWithCwd(root)),
    /outside the session workspace/,
  )
})

test('does not request approval for images inside the workspace', { skip: process.platform === 'win32' && realOcrSkip }, async () => {
  const { approval, requests } = recordingApproval('rejected')
  const { tools } = setup({ approval })
  const run = tools[0].execute({ image_path: fixture }, execWithCwd(root))
  if (process.platform === 'win32') {
    assert.match(await run, /HELLO/)
  } else {
    await assert.rejects(run, /requires Windows/)
  }
  assert.equal(requests.length, 0)
})

test('proceeds after approval for images outside the workspace', { skip: process.platform === 'win32' && realOcrSkip }, async () => {
  const { approval, requests } = recordingApproval('allowed-once')
  const { tools } = setup({ approval })
  const workspace = mkdtempSync(join(tmpdir(), 'dsh-local-ocr-workspace-'))
  try {
    const run = tools[0].execute({ image_path: fixture }, execWithCwd(workspace))
    if (process.platform === 'win32') {
      assert.match(await run, /HELLO/)
    } else {
      await assert.rejects(run, /requires Windows/)
    }
    assert.equal(requests.length, 1)
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }
})

test('treats a symlink escaping the workspace as outside', { skip: process.platform === 'win32' }, async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'dsh-local-ocr-workspace-'))
  try {
    symlinkSync(fixture, join(workspace, 'link.png'))
    const { approval, requests } = recordingApproval('rejected')
    const { tools } = setup({ approval })
    await assert.rejects(
      tools[0].execute({ image_path: 'link.png' }, execWithCwd(workspace)),
      /rejected reading an image outside the session workspace/,
    )
    assert.equal(requests.length, 1)
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }
})
