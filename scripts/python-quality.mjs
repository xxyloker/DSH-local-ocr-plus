import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const isWindows = process.platform === 'win32'
const binDir = join(root, '.venv', isWindows ? 'Scripts' : 'bin')

function pick(local, fallback) {
  return process.env[fallback.env] || (existsSync(join(binDir, local)) ? join(binDir, local) : fallback.cmd)
}

const python = pick(isWindows ? 'python.exe' : 'python', {
  env: 'PYTHON',
  cmd: isWindows ? 'python' : 'python3',
})
const ruff = pick(isWindows ? 'ruff.exe' : 'ruff', { env: 'RUFF', cmd: 'ruff' })

function run(command, args) {
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit' })
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
}

run(python, ['-m', 'py_compile', 'ocr.py'])
run(ruff, ['check', 'ocr.py'])
