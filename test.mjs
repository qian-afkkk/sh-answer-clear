import assert from 'node:assert/strict'
import {
  apply,
  classifyBashTimeout,
  classifyIntent,
  isUnboundedBroadScan,
} from './index.js'

// 1. Intent classification tests (Chinese & English)
assert.deepEqual(classifyIntent('dsh-deck-bridge，这个插件用来干嘛'), { mode: 'qa', subType: 'purpose', explicit: false })
assert.deepEqual(classifyIntent('我是说这个东西安装了能做什么'), { mode: 'qa', subType: 'purpose', explicit: false })
assert.deepEqual(classifyIntent('What is dsh-deck-bridge for?'), { mode: 'qa', subType: 'purpose', explicit: false })
assert.deepEqual(classifyIntent('就是装好之后可以用手机控制电脑上dsh？'), { mode: 'qa', subType: 'general', explicit: false })
assert.deepEqual(classifyIntent('能不能帮我改一下这个文件的报错？'), { mode: 'dev', subType: 'dev', explicit: false })
assert.deepEqual(classifyIntent('做一个牛顿第二定律实验'), { mode: 'dev', subType: 'dev', explicit: false })
assert.deepEqual(classifyIntent('只回答：帮我修改这个配置是什么意思'), { mode: 'qa', subType: 'general', explicit: true })
assert.deepEqual(classifyIntent('直接改：dsh-deck-bridge 干嘛用'), { mode: 'dev', subType: 'dev', explicit: true })
assert.deepEqual(classifyIntent('你不是说SDXL / Anima / 本地 Qwen-Edit 2511 都加载不了'), { mode: 'qa', subType: 'clarify', explicit: false })
assert.deepEqual(classifyIntent('用不了对吗'), { mode: 'qa', subType: 'clarify', explicit: false })
assert.deepEqual(classifyIntent('你不就是说VNCCS节点没法和本地模型配合使用吗'), { mode: 'qa', subType: 'clarify', explicit: false })

// 2. Anti-blind-scan tests (built-in cross-platform roots + extraBroadDirs)
assert.equal(isUnboundedBroadScan("find ~ -name '*deck*'"), true)
assert.equal(isUnboundedBroadScan("grep -rn 'foo' /Users/alice"), true)
assert.equal(isUnboundedBroadScan("grep -rn 'foo' /home/bob"), true)
assert.equal(isUnboundedBroadScan("grep -rl 'deck-bridge' ~/DeepSeek -s --exclude-dir=node_modules", ['~/DeepSeek']), true)
assert.equal(isUnboundedBroadScan("grep -rn 'foo' /Users/ahs/DeepSeek", ['~/DeepSeek']), true)
assert.equal(isUnboundedBroadScan("grep -rl 'deck-bridge' ~/DeepSeek/sciencelab", ['~/DeepSeek']), false)
assert.equal(isUnboundedBroadScan("find ~/DeepSeek -maxdepth 2 -name '*deck*'", ['~/DeepSeek']), false)
assert.equal(isUnboundedBroadScan("grep -rn 'deck' ~/.dsh/profiles/desktop/plugin-hub/"), false)

// 3. Layered soft timeout tests
const cfg = { searchTimeoutMs: 12000, fetchTimeoutMs: 25000 }
assert.equal(classifyBashTimeout("grep -rn 'deck' ~/.dsh/profiles/desktop/", cfg)?.timeoutMs, 12000)
assert.equal(classifyBashTimeout("curl -s https://registry.npmmirror.com/dsh-deck-bridge", cfg)?.timeoutMs, 25000)
assert.equal(classifyBashTimeout("pnpm run build", cfg), undefined)
assert.equal(classifyBashTimeout("python3 train.py", cfg), undefined)
assert.equal(classifyBashTimeout("git status", cfg), undefined)
assert.equal(classifyBashTimeout("curl -s https://example.com | python3 -c 'print(1)'", cfg), undefined)

// 4. End-to-end mock Cordis lifecycle test
const handlers = new Map()
const sections = []
const ctx = {
  systemPrompt: {
    section(def) { sections.push(def) },
  },
  on(event, fn) {
    if (!handlers.has(event)) handlers.set(event, [])
    handlers.get(event).push(fn)
  },
}

apply(ctx, {
  searchTimeoutMs: 3000,
  fetchTimeoutMs: 5000,
  qaSoftStepLimit: 2,
  autoQaReasoningEffort: 'low',
  extraBroadDirs: ['~/DeepSeek'],
})
assert.equal(sections.length, 1)
assert.equal(sections[0].name, 'sh-answer-clear')

let currentSel = { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' }
const agent = {
  model: {
    current: () => ({ ...currentSel }),
    select: (next) => { currentSel = { ...next } },
  },
}

// Q&A turn lowers effort high -> low
const qaMsg = { role: 'user', content: [{ type: 'text', text: 'dsh-deck-bridge，这个插件用来干嘛' }], source: { kind: 'user' } }
handlers.get('agent/inbox/claimed')[0]({ agent, message: qaMsg, turn: 1 })
assert.equal(currentSel.reasoningEffort, 'low')

// Step 1 pre-step injects purpose slot reminder
const d1 = await handlers.get('agent/pre-step')[0](
  { agent, messages: [qaMsg], turn: 1, step: 1, signal: new AbortController().signal },
  async () => ({ kind: 'enter', messages: [qaMsg] }),
)
assert.equal(d1.messages.length, 2)
assert.equal(d1.messages[1].source.kind, 'sh-answer-clear')
assert.match(d1.messages[1].content[0].text, /用途询问/)

// Step 3 pre-step triggers budget reminder (> qaSoftStepLimit=2)
const d3 = await handlers.get('agent/pre-step')[0](
  { agent, messages: [], turn: 1, step: 3, signal: new AbortController().signal },
  async () => ({ kind: 'enter', messages: [] }),
)
assert.equal(d3.messages.length, 1)
assert.match(d3.messages[0].content[0].text, /已执行 2 步/)

// Broad scan denied in pre-execute
const preDeny = await handlers.get('tools/pre-execute')[0](
  { agent, name: 'bash', arguments: { command: "grep -rl 'deck' ~/DeepSeek" } },
  async () => ({ kind: 'allow' }),
)
assert.equal(preDeny.kind, 'deny')

// Write tool auto-escalates qa -> dev and restores high effort
const preWrite = await handlers.get('tools/pre-execute')[0](
  { agent, name: 'edit', arguments: {} },
  async () => ({ kind: 'allow' }),
)
assert.equal(preWrite.kind, 'allow')
assert.equal(currentSel.reasoningEffort, 'high')

// Dev turn does not inject QA reminders
const devMsg = { role: 'user', content: [{ type: 'text', text: '帮我改一下这个文件' }], source: { kind: 'user' } }
handlers.get('agent/inbox/claimed')[0]({ agent, message: devMsg, turn: 2 })
const dDev = await handlers.get('agent/pre-step')[0](
  { agent, messages: [devMsg], turn: 2, step: 1, signal: new AbortController().signal },
  async () => ({ kind: 'enter', messages: [devMsg] }),
)
assert.equal(dDev.messages.length, 1)

// Explicit timeoutMs and build commands bypass soft timeout
const upstreamAc = new AbortController()
const execExplicit = { name: 'bash', arguments: { command: 'grep -r foo ./sub', timeoutMs: 90000 }, signal: upstreamAc.signal }
const resExplicit = await handlers.get('tools/execute')[0](execExplicit, async () => ({ content: [{ type: 'text', text: 'ok' }], isError: false }))
assert.equal(resExplicit.isError, false)
assert.equal(execExplicit.signal, upstreamAc.signal)

const execBuild = { name: 'bash', arguments: { command: 'pnpm run build' }, signal: upstreamAc.signal }
const resBuild = await handlers.get('tools/execute')[0](execBuild, async () => ({ content: [{ type: 'text', text: 'built' }], isError: false }))
assert.equal(resBuild.isError, false)
assert.equal(execBuild.signal, upstreamAc.signal)

// 5. Clarify subType + disabled autoQaReasoningEffort test
const handlers2 = new Map()
const ctx2 = {
  systemPrompt: { section() {} },
  on(event, fn) {
    if (!handlers2.has(event)) handlers2.set(event, [])
    handlers2.get(event).push(fn)
  },
}
apply(ctx2, { autoQaReasoningEffort: '' })

let sel2 = { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' }
const agent2 = {
  model: {
    current: () => ({ ...sel2 }),
    select: (next) => { sel2 = { ...next } },
  },
}
const clarifyMsg = { role: 'user', content: [{ type: 'text', text: '你不是说本地模型都加载不了' }], source: { kind: 'user' } }
handlers2.get('agent/inbox/claimed')[0]({ agent: agent2, message: clarifyMsg, turn: 1 })
assert.equal(sel2.reasoningEffort, 'high')

const dClarify = await handlers2.get('agent/pre-step')[0](
  { agent: agent2, messages: [clarifyMsg], turn: 1, step: 1, signal: new AbortController().signal },
  async () => ({ kind: 'enter', messages: [clarifyMsg] }),
)
assert.equal(dClarify.messages.length, 2)
assert.match(dClarify.messages[1].content[0].text, /澄清\/核对/)

console.log('ALL TESTS PASSED')
