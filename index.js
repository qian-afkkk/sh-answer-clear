/**
 * sh-answer-clear — DeepSeek Harness (DSH) Cordis plugin
 *
 * Solves "asked what it does, answered how it's packaged" and slow blind-scan loops:
 *  1. First-class systemPrompt section (output slots + direction check + search hygiene)
 *  2. Automatic Q&A vs Dev intent routing (with seamless qa -> dev escalation on writes)
 *  3. Anti-decay tail reminder injection on every step in Q&A turns (agent/pre-step)
 *  4. Automatic reasoningEffort downgrade on DeepSeek Q&A turns + restore on Dev turns
 *  5. Anti-blind-scan guard (tools/pre-execute) + layered cooperative soft timeout (tools/execute)
 */

import { randomUUID } from 'node:crypto'

export const name = 'sh-answer-clear'
export const inject = ['tools', 'systemPrompt']

const SOFT_TIMEOUT_CODE = 'SH_ANSWER_CLEAR_SOFT_TIMEOUT'

const SYSTEM_CONTRACT = [
  '## 回答效率与输出契约（硬规则）',
  '- 问「X 用来干嘛 / 装了能做什么 / 有什么用 / 是什么」时，第 1 句必须按 `[在哪装/谁用] → [能干成什么事] + [对当前设备有没有用]` 直接给结论。未追问前禁止以打包结构（bundle/组合包/架构拆分）开头，禁止列子模块表、版本号、仓库名或源码细节。',
  '- 问「能不能用 / 用不了对吗 / 你不是说……」时，第 1 句必须直接定性并拆清对象（例如 `能：A；不能：B` 或 `不是，实际是：A 能用，B 不能用`），严禁用「并不是全部都不能……」这类双重否定或防御式转折开头。',
  '- 涉及多个易混淆组件（如节点 vs LoRA vs 底模、本地模型 vs 外部包）时，每个分句必须写明完整对象名，禁止共用同一简称，禁止把「某组件不兼容」省写成听起来像「本地模型不能用」的歧义句。',
  '- 清晰优先于极限省字：允许比最短多写 1–2 句把主语、边界和前提说白，禁止为了凑短省略主语或堆砌括号。',
  '- 涉及两端交互（电脑 / 手机 / 服务端 / 客户端）必须用单向表述 `A 控制 B`，落笔前先核对入口代码或配置，禁止含糊简称导致方向写反。',
  '- 纯疑问句默认走只读快查，拿到核心事实立即回答，不写技术报告；出现明确改动动作（改/写/修/加/部署/导出）才进开发流程。',
  '- 查插件/工具用途优先按 `本地配置或 catalog → 入口源码/README` 顺序查；禁止对家目录、根目录或大工作区父目录做无范围全盘 `grep`/`find`。',
].join('\n')

const WRITE_TOOLS = new Set([
  'write',
  'edit',
  'apply_patch',
  'str_replace_editor',
  'delete',
  'move',
])

const EXPLICIT_QA_RE = /^\s*(?:(?:只回答|直接答|直接回答)(?:[\s:：,，]|$)|\/ask(?:\s|$))/i
const EXPLICIT_DEV_RE = /^\s*(?:(?:直接改|直接做|进入开发)(?:[\s:：,，]|$)|\/dev(?:\s|$))/i

const DEV_ACTION_RE = /(修改|改动|改一下|改下|改掉|改成|编写|写一个|写个|重写|新增|加一个|加个|添加|修复|修一下|修好|调试|重构|删除|删掉|创建|新建|生成|导出|部署|安装到|帮我装|卸载|配置一下|升级|回滚|提交|合并|打包|构建|跑一下|运行一下|做一个|做个|实现|优化|迁移|把.{1,24}改成|(?<![-/])\b(fix|edit|write|create|refactor|implement|install|uninstall|deploy|build|migrate|update|modify|patch|delete|remove|add a|make a)\b)/i

const PURPOSE_QA_RE = /(用来干嘛|干嘛用|干嘛的|干嘛|能做什么|能干什么|能干嘛|有什么用|有啥用|什么用|干什么用|干什么|是干啥|干啥|作用是|是做什么|做什么用|装了能|安装了能|用来做什么|\bwhat(?:'s|\s+is|\s+are|\s+does)\b.{0,40}\b(for|do|used for)\b)/i

const CLARIFY_QA_RE = /(你不是说|你不就是说|用不了对吗|不能用对吗|就是说.{0,20}(不能|用不了|没法)|那不就是|也就是说|到底能|到底行不行|说人话|听不懂|没听懂|意思是.{0,20}吗)/i

const GENERAL_QA_RE = /(是什么|是啥|能不能|是不是|可不可以|有没有|为什么|为啥|怎么回事|怎么区分|怎么用|区别|哪个好|对不对|有用吗|行不行|是否|吗[？?]?$|[？?]$|\b(can it|does it|is it|why does|how does|difference between)\b)/i

const HEAVY_CMD_RE = /(?:^|[;&|]\s*)(?:env\s+\S+=\S+\s+)*(node|python3?|pnpm|npm|npx|yarn|bun|git|pytest|cargo|go|swift|xcodebuild|make|cmake|docker|ffmpeg|tar|zip|unzip|zstd|brew|pip3?|uv|tsc|vite|esbuild|open|cp|mv|rm|chmod|mkdir)\b/

const SEARCH_CMD_RE = /(?:^|[;&|]\s*)(?:env\s+\S+=\S+\s+)*(grep|egrep|fgrep|rg|find|mdfind|ls|du|locate)\b/
const FETCH_CMD_RE = /(?:^|[;&|]\s*)(?:env\s+\S+=\S+\s+)*(curl|wget)\b/

// Built-in broad roots across macOS, Linux, and Windows
const BROAD_ROOT_RE = /^['"]?(?:~|\$HOME|%USERPROFILE%|\/|\/Users\/[^/\s'"]+|\/home\/[^/\s'"]+|(?:[A-Za-z]:\\(?:Users\\[^\\\s'"]+)?))[/\\]?['"]?$/

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const v of Object.values(value)) {
      deepFreeze(v)
    }
  }
  return value
}

function createNoticeMessage(text, summary) {
  return deepFreeze({
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: `<system-reminder>\n${text}\n</system-reminder>` }],
    source: { kind: name, form: 'notice', summary },
  })
}

export function extractUserText(message) {
  if (!message) return ''
  const c = message.content
  if (typeof c === 'string') return c
  if (Array.isArray(c)) {
    return c
      .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('\n')
  }
  return ''
}

export function classifyIntent(rawText) {
  const text = String(rawText || '').trim()
  if (!text) return { mode: 'dev', subType: 'empty', explicit: false }

  if (EXPLICIT_QA_RE.test(text)) {
    const subType = PURPOSE_QA_RE.test(text)
      ? 'purpose'
      : CLARIFY_QA_RE.test(text)
        ? 'clarify'
        : 'general'
    return { mode: 'qa', subType, explicit: true }
  }
  if (EXPLICIT_DEV_RE.test(text)) {
    return { mode: 'dev', subType: 'dev', explicit: true }
  }
  if (CLARIFY_QA_RE.test(text)) {
    return { mode: 'qa', subType: 'clarify', explicit: false }
  }
  if (DEV_ACTION_RE.test(text)) {
    return { mode: 'dev', subType: 'dev', explicit: false }
  }
  if (PURPOSE_QA_RE.test(text)) {
    return { mode: 'qa', subType: 'purpose', explicit: false }
  }
  if (GENERAL_QA_RE.test(text)) {
    return { mode: 'qa', subType: 'general', explicit: false }
  }
  return { mode: 'dev', subType: 'default', explicit: false }
}

function normalizePathToken(token) {
  return String(token || '')
    .trim()
    .replace(/^['"]|['"]$/g, '')
    .replace(/[/\\]+$/, '')
}

function matchesBroadRoot(pathToken, extraBroadDirs = []) {
  if (BROAD_ROOT_RE.test(pathToken)) return true
  if (!extraBroadDirs || extraBroadDirs.length === 0) return false
  const cleaned = normalizePathToken(pathToken)
  for (const dir of extraBroadDirs) {
    const target = normalizePathToken(dir)
    if (!target) continue
    if (cleaned === target) return true
    // Also match expanded home forms like /Users/<user>/DeepSeek when extraBroadDirs has ~/DeepSeek
    if (target.startsWith('~/')) {
      const suffix = target.slice(1) // e.g. /DeepSeek
      if (new RegExp(`^(?:/Users/[^/]+|/home/[^/]+|\\$HOME)${suffix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`).test(cleaned)) {
        return true
      }
    }
  }
  return false
}

/**
 * Detect unbounded recursive scans (`grep -r`/`rg`/`find`) over broad roots
 * (`~`, `$HOME`, `/`, `/Users/<user>`, `/home/<user>`, or user-configured `extraBroadDirs`).
 * Subdirectories and depth-bounded commands (`-maxdepth N` / `--max-depth`) are allowed.
 */
export function isUnboundedBroadScan(command, extraBroadDirs = []) {
  const cmd = String(command || '')
  if (!cmd.trim()) return false

  const segments = cmd.split(/\s*(?:&&|\|\||;|\|)\s*/)
  for (const seg of segments) {
    const tokens = seg.match(/(?:[^\s'"]+|'[^']*'|"[^"]*")+/g)
    if (!tokens || tokens.length === 0) continue

    let idx = 0
    while (idx < tokens.length && (/^[A-Za-z_]\w*=/.test(tokens[idx]) || tokens[idx] === 'command' || tokens[idx] === 'time')) {
      idx++
    }
    const bin = (tokens[idx] || '').replace(/^.*\//, '')
    const args = tokens.slice(idx + 1)

    if (bin === 'grep' || bin === 'egrep' || bin === 'fgrep') {
      const isRecursive = args.some((a) => a === '--recursive' || /^-[A-Za-z]*[rR][A-Za-z]*$/.test(a))
      if (!isRecursive) continue
      const paths = extractGrepPaths(args)
      if (paths.some((p) => matchesBroadRoot(p, extraBroadDirs))) return true
    } else if (bin === 'rg') {
      const hasDepth = args.some((a) => a === '--max-depth' || a.startsWith('--max-depth='))
      if (hasDepth) continue
      const paths = extractGrepPaths(args)
      if (paths.some((p) => matchesBroadRoot(p, extraBroadDirs))) return true
    } else if (bin === 'find') {
      const hasDepth = args.some((a) => a === '-maxdepth')
      if (hasDepth) continue
      const paths = []
      for (const a of args) {
        if (a.startsWith('-') || a === '!' || a === '(') break
        paths.push(a)
      }
      if (paths.some((p) => matchesBroadRoot(p, extraBroadDirs))) return true
    }
  }
  return false
}

function extractGrepPaths(args) {
  const valueFlags = new Set(['-e', '-f', '-m', '-A', '-B', '-C', '-g', '-t', '-T', '--include', '--exclude', '--exclude-dir', '--max-depth', '--glob', '--type'])
  const positionals = []
  let afterDoubleDash = false
  let hasExplicitPattern = false

  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (!afterDoubleDash && a === '--') {
      afterDoubleDash = true
      continue
    }
    if (!afterDoubleDash && a.startsWith('-')) {
      if (a === '-e' || a === '-f' || a.startsWith('--regexp=') || a.startsWith('--file=')) {
        hasExplicitPattern = true
      }
      if (valueFlags.has(a)) i++
      continue
    }
    positionals.push(a)
  }
  return hasExplicitPattern ? positionals : positionals.slice(1)
}

/**
 * Layered soft timeout classification for `bash` calls without explicit `timeoutMs`.
 * Returns `undefined` for builds, scripts, package managers, git, tests, etc.
 */
export function classifyBashTimeout(command, config) {
  const cmd = String(command || '').trim()
  if (!cmd) return undefined
  if (HEAVY_CMD_RE.test(cmd)) return undefined
  if (SEARCH_CMD_RE.test(cmd)) {
    const secs = Math.round(config.searchTimeoutMs / 1000)
    return {
      tier: 'search',
      timeoutMs: config.searchTimeoutMs,
      hint: `本地检索触发 ${secs}s 软超时（未禁用 bash）。请缩小到具体子目录、加 --exclude-dir=node_modules，或改查配置文件/catalog；若确需长耗时命令，请显式传 timeoutMs。`,
    }
  }
  if (FETCH_CMD_RE.test(cmd)) {
    const secs = Math.round(config.fetchTimeoutMs / 1000)
    return {
      tier: 'fetch',
      timeoutMs: config.fetchTimeoutMs,
      hint: `网络拉取触发 ${secs}s 软超时（未禁用 bash）。请换更快源、检查 URL 或缩小抓取范围；若确需长耗时下载，请显式传 timeoutMs。`,
    }
  }
  return undefined
}

function buildQaStepReminder(state, step, qaSoftStepLimit) {
  if (step <= 1) {
    if (state.subType === 'purpose') {
      return {
        summary: 'QA purpose slot contract',
        text: [
          '[问答路由：用途询问]',
          '1) 第 1 句必须直接写清：[在哪装/谁用] → [能干成什么事] + [对当前设备有没有用]。',
          '2) 未追问前禁止以打包结构（bundle/组合包/架构拆分）开头，禁止列子模块表、版本号、仓库名或实现细节。',
          '3) 涉及多端交互（电脑/手机/服务端）必须写清 A 控制 B，动笔前核对入口代码/环境变量。',
          `4) 本轮只读快查，目标 ≤${qaSoftStepLimit} 步完成，拿到结论立刻回复。`,
        ].join('\n'),
      }
    }
    if (state.subType === 'clarify') {
      return {
        summary: 'QA clarify-answer contract',
        text: [
          '[问答路由：澄清/核对]',
          '1) 第 1 句必须直接定性并拆清对象，写成「不是/是的，实际是：A 能用，B 不能用」；严禁用「并不是全部都不能…」等双重否定开头。',
          '2) 每个分句写清完整主语名称（例如「节点」「LoRA」「底模」分开写），禁止混用简称、禁止省主语。',
          '3) 说人话，清晰优先于极限省字；拿到事实直接回复，不绕弯。',
        ].join('\n'),
      }
    }
    return {
      summary: 'QA direct-answer contract',
      text: [
        '[问答路由：直接问答]',
        '1) 首句直接回答用户核心问句本身，再补 1–3 行关键依据；不科普背景或实现原理。',
        '2) 涉及多个组件或条件时写清各自全称与「能：… / 不能：…」边界，禁止省主语、混用简称或双重否定；清晰优先于极限省字。',
        `3) 本轮只读快查，目标 ≤${qaSoftStepLimit} 步完成，拿到结论立刻回复。`,
      ].join('\n'),
    }
  }

  if (step > qaSoftStepLimit) {
    return {
      summary: `QA step budget (${step - 1})`,
      text: `[问答步数提醒] 本轮已执行 ${step - 1} 步工具调用。若已明确核心答案请本步直接给出简短结论（首句直白用途 + 对当前设备有无用），勿继续发散检索；若仍缺关键方向依据，仅做最后一次精准读取入口代码。`,
    }
  }

  return {
    summary: `QA tail anchor (step ${step})`,
    text: '[问答防偏移提醒] 拿到核心结论立刻停手回复；首句必须直接回答用户问题本身（主体 → 动作 + 当前设备有无用），禁止转成架构/打包结构科普。',
  }
}

function normalizeConfig(raw) {
  const cfg = raw && typeof raw === 'object' ? raw : {}
  const validEfforts = new Set(['off', 'low', 'high', 'max', ''])
  const autoEffort = typeof cfg.autoQaReasoningEffort === 'string' && validEfforts.has(cfg.autoQaReasoningEffort)
    ? cfg.autoQaReasoningEffort
    : 'low'
  const extraBroadDirs = Array.isArray(cfg.extraBroadDirs)
    ? cfg.extraBroadDirs.filter((d) => typeof d === 'string' && d.trim().length > 0)
    : []
  return {
    enabled: cfg.enabled !== false,
    qaSoftStepLimit: Number.isInteger(cfg.qaSoftStepLimit) && cfg.qaSoftStepLimit >= 2 ? cfg.qaSoftStepLimit : 4,
    searchTimeoutMs: Number.isFinite(cfg.searchTimeoutMs) && cfg.searchTimeoutMs >= 3000 ? cfg.searchTimeoutMs : 12000,
    fetchTimeoutMs: Number.isFinite(cfg.fetchTimeoutMs) && cfg.fetchTimeoutMs >= 5000 ? cfg.fetchTimeoutMs : 25000,
    autoQaReasoningEffort: autoEffort,
    extraBroadDirs,
  }
}

function softTimeoutResult(timeoutMs, hint) {
  const message = `soft timeout after ${timeoutMs}ms: ${hint}`
  return {
    content: [{ type: 'text', text: `Error: ${message}` }],
    isError: true,
    error: { message, info: { name: 'ShAnswerClearSoftTimeoutError', code: SOFT_TIMEOUT_CODE } },
  }
}

export function apply(ctx, rawConfig = {}) {
  const config = normalizeConfig(rawConfig)
  if (!config.enabled) return

  // 1. Register first-class system prompt section
  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: 'sh-answer-clear',
      order: 25,
      interpolate: false,
      text: SYSTEM_CONTRACT,
    })
  }

  const turnStates = new WeakMap()
  const baselineEfforts = new WeakMap()

  function maybeAdjustReasoningEffort(agent, mode) {
    if (!config.autoQaReasoningEffort || !agent?.model?.current || !agent?.model?.select) return
    try {
      const cur = agent.model.current()
      if (!cur || typeof cur.provider !== 'string' || !cur.provider.startsWith('deepseek')) return

      if (mode === 'qa') {
        if (!baselineEfforts.has(agent) && cur.reasoningEffort !== undefined) {
          baselineEfforts.set(agent, cur.reasoningEffort)
        }
        if (cur.reasoningEffort === 'high' || cur.reasoningEffort === 'max') {
          agent.model.select({
            provider: cur.provider,
            model: cur.model,
            reasoningEffort: config.autoQaReasoningEffort,
          })
        }
      } else if (mode === 'dev') {
        const baseline = baselineEfforts.get(agent)
        if (baseline && cur.reasoningEffort !== baseline) {
          agent.model.select({
            provider: cur.provider,
            model: cur.model,
            reasoningEffort: baseline,
          })
        }
      }
    } catch {
      // Never block a turn if a model route does not support the effort id
    }
  }

  // 2. Intent routing synchronously when inbox claims a user message
  ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => {
    if (!agent || message?.source?.kind !== 'user') return
    const intent = classifyIntent(extractUserText(message))
    turnStates.set(agent, { turn, ...intent, escalated: false })
    maybeAdjustReasoningEffort(agent, intent.mode)
  })

  // 3. Anti-decay tail reminder injection at the end of every step in Q&A mode
  ctx.on('agent/pre-step', async ({ agent, messages, turn, step, signal }, next) => {
    const decision = await next()
    if (decision.kind === 'reject' || signal?.aborted) return decision

    let state = turnStates.get(agent)
    const userMsg = Array.isArray(messages) ? messages.find((m) => m?.source?.kind === 'user') : undefined
    if (userMsg && (!state || state.turn !== turn)) {
      const intent = classifyIntent(extractUserText(userMsg))
      state = { turn, ...intent, escalated: false }
      turnStates.set(agent, state)
    }

    if (!state || state.mode !== 'qa') return decision

    const reminder = buildQaStepReminder(state, step, config.qaSoftStepLimit)
    return {
      ...decision,
      messages: [
        ...decision.messages,
        createNoticeMessage(reminder.text, reminder.summary),
      ],
    }
  })

  // 4. Auto-escalation on writes + anti-blind-scan guard on bash
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec.agent && WRITE_TOOLS.has(exec.name)) {
      const state = turnStates.get(exec.agent)
      if (state && state.mode === 'qa') {
        state.mode = 'dev'
        state.escalated = true
        maybeAdjustReasoningEffort(exec.agent, 'dev')
      }
    }

    if (exec.name === 'bash' && exec.arguments && typeof exec.arguments === 'object') {
      const command = exec.arguments.command
      if (typeof command === 'string' && isUnboundedBroadScan(command, config.extraBroadDirs)) {
        return {
          kind: 'deny',
          reason: '已拦截对家目录/根目录或受保护父目录的无边界全盘扫描（极易卡死超时）。请改查具体子目录、加 -maxdepth/--max-depth，或直接查当前 profile 的 package.json、plugin-hub catalog 或目标包目录。',
        }
      }
    }

    return next()
  })

  // 5. Layered cooperative soft timeout for read-only search/fetch bash commands
  ctx.on('tools/execute', async (exec, next) => {
    if (exec.name !== 'bash' || !exec.arguments || typeof exec.arguments !== 'object') {
      return next()
    }
    const args = exec.arguments
    if (args.timeoutMs !== undefined || args.run_in_background === true) {
      return next()
    }
    const tier = classifyBashTimeout(args.command, config)
    if (!tier) return next()

    const ac = new AbortController()
    const timeoutToken = Symbol('sh-answer-clear-soft-timeout')
    const timer = setTimeout(() => ac.abort(timeoutToken), tier.timeoutMs)
    const upstream = exec.signal
    exec.signal = upstream ? AbortSignal.any([upstream, ac.signal]) : ac.signal

    try {
      const result = await next()
      if (ac.signal.aborted && ac.signal.reason === timeoutToken && !upstream?.aborted) {
        return softTimeoutResult(tier.timeoutMs, tier.hint)
      }
      return result
    } finally {
      clearTimeout(timer)
      exec.signal = upstream
    }
  })
}
