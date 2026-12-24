import { spawn } from 'node:child_process'
import { realpath } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import Schema from '@deepseek-ai/schemastery'

export const name = 'local-ocr-plus'
export const inject = ['tools', 'attachments']

const OCR_SOURCE_KIND = 'local-ocr-plus'
const pluginRoot = dirname(fileURLToPath(import.meta.url))
const scriptPath = join(pluginRoot, 'ocr.ps1')
const powershellPath = process.env.SystemRoot
  ? join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  : 'powershell.exe'

export const Config = Schema.object({
  language: Schema.string().default(''),
  timeoutMs: Schema.number().default(30_000),
  autoOcr: Schema.boolean().default(true),
})

async function resolveWorkspaceRoot(ctx, exec) {
  const agent = exec?.agent
  if (!agent) return undefined
  const workingDirectory = typeof ctx.get === 'function' ? ctx.get('workingDirectory') : undefined
  if (workingDirectory?.ensure) return workingDirectory.ensure(agent, exec.signal)
  return agent.session?.header?.cwd
}

async function canonicalize(filePath) {
  try {
    return await realpath(filePath)
  } catch {
    return resolve(filePath)
  }
}

function isWithin(root, target) {
  const rel = relative(root, target)
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))
}

async function resolveImagePath(ctx, imagePath, exec) {
  const workspaceRoot = await resolveWorkspaceRoot(ctx, exec)
  if (isAbsolute(imagePath)) return { imagePath, workspaceRoot }
  if (!workspaceRoot) {
    throw new Error('local_ocr: relative image_path requires a session workspace; pass an absolute path')
  }
  return { imagePath: resolve(workspaceRoot, imagePath), workspaceRoot }
}

/**
 * 本地图片读取遵守当前会话的文件权限：
 * 工作区内的图片直接读取；工作区外（含通过符号链接逃逸的路径）必须先经 ctx.approval 获得用户授权。
 * 审批结果受当前会话策略约束（ask 弹出确认，never 或无审批通道时拒绝）。
 */
async function authorizeRead(ctx, exec, imagePath, workspaceRoot) {
  if (workspaceRoot) {
    const [rootReal, imageReal] = await Promise.all([canonicalize(workspaceRoot), canonicalize(imagePath)])
    if (isWithin(rootReal, imageReal)) return
  }

  const approval = typeof ctx.get === 'function' ? ctx.get('approval') : undefined
  if (!approval) {
    throw new Error('local_ocr: image is outside the session workspace and no approval service is available')
  }
  if (!exec.agent) {
    throw new Error('local_ocr: image is outside the session workspace and the call has no agent to route approval through')
  }

  const outcome = await approval.request({
    agent: exec.agent,
    toolName: 'local_ocr',
    ...(exec.callId ? { callId: exec.callId } : {}),
    reason: `local_ocr read an image outside the session workspace: ${imagePath}`,
    displayReason: {
      en: `Allow local OCR to read this image outside the workspace: ${imagePath}`,
      zh: `允许本地 OCR 读取工作区外的图片：${imagePath}`,
    },
    ...(exec.signal ? { signal: exec.signal } : {}),
  })

  switch (outcome) {
    case 'allowed-once':
      return
    case 'rejected':
      throw new Error('local_ocr: the user rejected reading an image outside the session workspace')
    case 'cancelled':
      exec.signal?.throwIfAborted?.()
      throw new Error('local_ocr: approval for reading an image outside the session workspace was cancelled')
    case 'unavailable':
      throw new Error('local_ocr: reading an image outside the session workspace requires approval, but no approval channel is available')
    default:
      throw new Error(
        `local_ocr: reading an image outside the session workspace requires approval, but the outcome was ${String(outcome)}`,
      )
  }
}

function runOcr({ imagePath, language, timeoutMs, signal }) {
  return new Promise((resolvePromise, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('local_ocr aborted'))
      return
    }

    const argv = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, imagePath]
    if (language) argv.push('-Language', language)

    const child = spawn(powershellPath, argv, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    let stdout = ''
    let stderr = ''
    let settled = false
    let timer

    const settle = (fn) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      fn()
    }

    const onAbort = () => {
      child.kill()
      settle(() => reject(signal.reason ?? new Error('local_ocr aborted')))
    }

    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })

    timer = setTimeout(() => {
      child.kill()
      settle(() => reject(new Error(`local_ocr timed out after ${timeoutMs} ms`)))
    }, timeoutMs)
    signal?.addEventListener('abort', onAbort, { once: true })

    child.on('error', (error) => {
      settle(() => reject(error))
    })
    child.on('close', (code) => {
      settle(() => {
        if (code !== 0) {
          reject(new Error(stderr.trim() || `local_ocr: powershell exited with code ${code}`))
          return
        }
        resolvePromise(stdout.replace(/\r\n/g, '\n').replace(/\n$/, ''))
      })
    })
  })
}

export function apply(ctx, config) {
  const defaultLanguage = config?.language?.trim() ?? ''
  const timeoutMs = config?.timeoutMs ?? 30_000
  const autoOcr = config?.autoOcr ?? true

  function ocr(imagePath, language, signal) {
    if (process.platform !== 'win32') {
      throw new Error('local_ocr requires Windows (Windows.Media.Ocr)')
    }
    return runOcr({ imagePath, language, timeoutMs, signal })
  }

  ctx.tools.register(defineTool({
    name: 'local_ocr',
    description:
      'Extract text from a local image using the offline Windows OCR engine (Windows.Media.Ocr). ' +
      'Use it to read screenshots or scanned text when no multimodal model is available. ' +
      'Images pasted into the conversation are OCR\'d automatically; use this tool for image files on disk. ' +
      'Images outside the session workspace require user approval before they are read. ' +
      'Supported formats include PNG, JPEG, BMP, TIFF and GIF.',
    parameters: {
      image_path: {
        type: 'string',
        required: true,
        description: 'Path to the image file. Absolute, or relative to the current workspace.',
      },
      language: {
        type: 'string',
        description: 'Windows OCR language tag such as zh-Hans-CN. Omit to use the plugin/system default.',
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [
        { type: 'text', text: value.length > 0 ? value : 'No text recognized.' },
      ],
    },
    timeoutMs,
    async execute(args, exec) {
      const { imagePath, workspaceRoot } = await resolveImagePath(ctx, args.image_path, exec)
      await authorizeRead(ctx, exec, imagePath, workspaceRoot)
      const language = (args.language ?? defaultLanguage).trim()
      return ocr(imagePath, language, exec.signal)
    },
  }))

  if (!autoOcr) return

  const processed = new WeakMap()

  ctx.on('agent/pre-step', async ({ agent, messages, signal }, next) => {
    const decision = await next()
    if (!decision || decision.kind !== 'enter' || !Array.isArray(decision.messages)) return decision

    const seen = processed.get(agent) ?? new Set()
    processed.set(agent, seen)

    const entries = collectImageBlocks(decision.messages).filter(
      ({ messageId, block }) => !seen.has(`${messageId}:${block.attachment.attachmentId}`),
    )
    if (entries.length === 0) return decision

    const sections = []
    for (const [index, { messageId, block }] of entries.entries()) {
      const ref = block.attachment
      const key = `${messageId}:${ref.attachmentId}`
      const label = ref.name ? `（${ref.name}）` : ''
      try {
        const imagePath = ctx.attachments.imageHostPath(ref)
        if (!imagePath) throw new Error('attachment is not backed by a local host file')
        const text = await ocr(imagePath, defaultLanguage, signal)
        sections.push(`图片 ${index + 1}${label}：\n${text.length > 0 ? text : '（未识别到文字）'}`)
      } catch (error) {
        if (signal?.aborted) throw error
        sections.push(`图片 ${index + 1}${label}：OCR 失败：${error.message}`)
      }
      seen.add(key)
    }

    const notice = createUserMessage({
      content: [{
        type: 'text',
        text: `[local_ocr] 用户消息中的图片 OCR 结果：\n\n${sections.join('\n\n')}`,
      }],
      source: { kind: OCR_SOURCE_KIND, form: 'notice', summary: '图片 OCR 结果' },
    })

    const claimed = new Set(messages)
    const lastClaimed = decision.messages.findLastIndex((message) => claimed.has(message))
    const insertAt = lastClaimed >= 0 ? lastClaimed + 1 : decision.messages.length
    return { ...decision, messages: decision.messages.toSpliced(insertAt, 0, notice) }
  })
}

function collectImageBlocks(messages) {
  const entries = []
  for (const message of messages) {
    if (message?.role !== 'user') continue
    for (const block of message.content ?? []) {
      if (block?.type === 'image' && block.attachment?.attachmentId) {
        entries.push({ messageId: message.id ?? block.attachment.attachmentId, block })
      }
    }
  }
  return entries
}
