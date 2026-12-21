import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import Schema from '@deepseek-ai/schemastery'

export const name = 'local-ocr-plus'
export const inject = ['tools', 'attachments']

const OCR_SOURCE_KIND = 'local-ocr-plus'
const pluginRoot = dirname(fileURLToPath(import.meta.url))
const scriptPath = join(pluginRoot, 'ocr.py')

export const Config = Schema.object({
  pythonPath: Schema.string().default(''),
  language: Schema.string().default(''),
  timeoutMs: Schema.number().default(30_000),
  autoOcr: Schema.boolean().default(true),
})

function defaultPythonPath() {
  return process.platform === 'win32'
    ? join(pluginRoot, '.venv', 'Scripts', 'python.exe')
    : join(pluginRoot, '.venv', 'bin', 'python')
}

function resolveImagePath(imagePath, exec) {
  if (isAbsolute(imagePath)) return imagePath
  const cwd = exec?.agent?.session?.header?.cwd
  if (!cwd) {
    throw new Error('local_ocr: relative image_path requires a session workspace; pass an absolute path')
  }
  return resolve(cwd, imagePath)
}

function runOcr({ pythonPath, imagePath, language, timeoutMs, signal }) {
  return new Promise((resolvePromise, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('local_ocr aborted'))
      return
    }

    const argv = [scriptPath, imagePath]
    if (language) argv.push('--language', language)

    const child = spawn(pythonPath, argv, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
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
          reject(new Error(stderr.trim() || `local_ocr: python exited with code ${code}`))
          return
        }
        resolvePromise(stdout.replace(/\r\n/g, '\n').replace(/\n$/, ''))
      })
    })
  })
}

export function apply(ctx, config) {
  const pythonPath = config?.pythonPath?.trim() || defaultPythonPath()
  const defaultLanguage = config?.language?.trim() ?? ''
  const timeoutMs = config?.timeoutMs ?? 30_000
  const autoOcr = config?.autoOcr ?? true

  function ocr(imagePath, language, signal) {
    if (process.platform !== 'win32') {
      throw new Error('local_ocr requires Windows (Windows.Media.Ocr)')
    }
    if (!existsSync(pythonPath)) {
      throw new Error(
        `local_ocr: Python runtime not found at ${pythonPath}. ` +
        'Create the plugin\'s .venv and install requirements.txt, or set config.pythonPath.',
      )
    }
    return runOcr({ pythonPath, imagePath, language, timeoutMs, signal })
  }

  ctx.tools.register(defineTool({
    name: 'local_ocr',
    description:
      'Extract text from a local image using the offline Windows OCR engine (Windows.Media.Ocr). ' +
      'Use it to read screenshots or scanned text when no multimodal model is available. ' +
      'Images pasted into the conversation are OCR\'d automatically; use this tool for image files on disk. ' +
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
      const imagePath = resolveImagePath(args.image_path, exec)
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
