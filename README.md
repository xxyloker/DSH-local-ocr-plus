# dsh-local-ocr-plus

[![Listed on dsh-plugin.org](https://dsh-plugin.org/badges/listed.svg)](https://dsh-plugin.org/plugins/xxyloker/dsh-local-ocr-plus)
[![DSH Market 收录徽章](https://raw.githubusercontent.com/2BingLing/dsh-market/master/assets/readme/badge-listed-zh.svg)](https://dsh.market/)
[![开放插件市场](https://img.shields.io/endpoint?url=https%3A%2F%2Fdshopen.polang.workers.dev%2Fbadge%2Fdsh-local-ocr-plus.json)](https://dshopen.org/zh/plugins/dsh-local-ocr-plus/)
[![Awesome DSH Plugin](https://awesome-dsh-plugin.com/badge.svg)](https://awesome-dsh-plugin.com)

离线图片文字识别插件，面向 DeepSeek Harness（DSH）。它注册一个模型可见工具 `local_ocr`，调用 Windows 自带的 OCR 引擎（`Windows.Media.Ocr`），在无法使用外部多模态大模型的场景下也能读取图片中的文字。

- 完全离线：不调用任何云端视觉接口
- 开箱即用：直接调用系统内置 PowerShell + WinRT，无需 Python、pip 或虚拟环境
- 本地引擎：Windows 10/11 自带 OCR，需要安装对应语言的 OCR 语言包
- 聊天框粘贴图片：发送前自动 OCR，并把识别文本作为上下文注入给模型
- 中英文混排、数字等印刷体识别

## 目录

```
index.js            DSH 插件入口（注册 local_ocr 工具、自动 OCR 聊天图片）
cordis.patch.yml    bundle 配置层
ocr.ps1             PowerShell 5.1 + Windows.Media.Ocr 实现
```

## 环境要求

1. Windows 10 1809+ / Windows 11
2. 已安装 OCR 语言包（中文系统默认带 `zh-Hans-CN`）
3. DSH

不需要额外安装 Python 或任何 npm/pip 运行时依赖。

## 安装到 DSH profile

从 npm 安装（推荐）：

```powershell
dsh plugin --profile web add dsh-local-ocr-plus
```

从本地源码安装，在工程根目录（`DSH-local-ocr-plus`）内执行：

```powershell
dsh plugin --profile <profile> add .
```

或使用绝对路径（在任意目录执行）：

```powershell
dsh plugin --profile <profile> add D:\WorkEnv\src\DSH-local-ocr-plus
```

验证配置层已加载：

```powershell
dsh --profile <profile> --dump-config
```

> `desktop` profile 由 Electron 应用独占，无法通过 CLI 执行 `--dump-config` 或启动；安装/更新后需要重启 DeepSeek Harness。

## 工具说明

### 聊天框粘贴图片（自动 OCR）

默认开启 `autoOcr`：当用户消息包含聊天框粘贴/上传的图片附件时，插件会在该步骤进入模型前自动识别图片文字，并注入一条 `local_ocr` 上下文消息。纯文本模型无需额外操作即可读到图片内容。

识别失败时不会中断对话，会注入一条失败说明。可在配置中关闭 `autoOcr`。

### `local_ocr` 工具

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `image_path` | 是 | 图片路径，绝对路径或相对当前会话工作区的路径 |
| `language` | 否 | OCR 语言标签，如 `zh-Hans-CN`；省略时使用配置/系统语言 |

支持常见图片格式：PNG、JPEG、BMP、TIFF、GIF（由 Windows `BitmapDecoder` 决定）。

#### 文件权限

本地图片读取遵守当前会话的文件权限：

- `image_path` 相对路径按当前会话工作目录解析（工作区根优先取工作目录服务，缺失时回退到会话 `cwd`）；
- 工作区内的图片直接读取；工作区外的图片（包括通过符号链接跳出工作区的路径）会先通过 `ctx.approval` 请求用户授权；
- 授权受当前会话的审批策略约束：`ask` 会弹出确认，`never`、被拒绝、被取消或没有审批通道时按拒绝处理；
- 聊天框粘贴/上传的图片属于用户主动提交的附件，自动 OCR 时直接读取，不额外询问。

## 插件配置

可在 profile 的 `cordis.patch.yml` 中覆盖：

```yaml
- id: local-ocr-plus
  name: dsh-local-ocr-plus
  config:
    language: zh-Hans-CN
    timeoutMs: 30000
    autoOcr: true
```

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `language` | 空（使用系统用户语言） | 默认 OCR 语言 |
| `timeoutMs` | `30000` | 单次识别超时（毫秒） |
| `autoOcr` | `true` | 自动识别聊天消息中粘贴的图片附件 |

## 命令行单独测试 OCR 脚本

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File ocr.ps1 图片.png
powershell.exe -NoProfile -ExecutionPolicy Bypass -File ocr.ps1 图片.png -Language zh-Hans-CN
```

## 开发与质量阀

```powershell
pnpm install
pnpm quality
```

`pnpm quality` 依次执行：

- `oxlint`：JS 静态检查
- `node --test`：插件测试（Windows 下会跑真实 OCR 冒烟测试）

CI（GitHub Actions）对每个 PR 执行两个必需检查：`quality`（Linux）与 `quality-windows`（Windows，含真实 OCR 测试）。

## 收录声明

本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。
