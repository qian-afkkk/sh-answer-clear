# 直答守卫 (`sh-answer-clear`)

> 专治 Coding Agent 的“答非所问综合征”——**问你在吃什么，别反手科普这菜是怎么做的。**

在 DeepSeek Harness（DSH）里问一句日常问题，Agent 经常会**绕一大圈，就是不直接回答**——花 1–2 分钟全盘盲扫、堆出一堆架构组成和实现细节，却没在一开始说清结论。

`sh-answer-clear` 是一个零依赖的 DSH Cordis 插件，在**框架层**而不是仅靠脆弱的 `AGENTS.md` 提示词解决回答效率问题。

## 核心能力

1. **System Prompt 级硬契约**：将“直白用途槽位”“能/不能二元拆清与禁双重否定”“主语完整禁简称混用”与“多端交互方向核对（`A 控制 B`）”直接注册到系统提示词，不再被 `AGENTS.md` 的弱提醒权重压过。
2. **自动问答 / 澄清 / 开发分流（零手动切换）**：
   - 纯疑问句自动走**问答轨**；「你不是说 / 用不了对吗 / 说人话」类追问自动走**澄清轨**，强制第一句二元定性并拆清组件对象。
   - 含明确改动动作（改 / 写 / 修 / 加 / 部署 / 导出等）走**开发轨**（修复 `Qwen-Edit` 等带连字符产品名误触发 `edit` 动作词的问题），自动恢复原有 `reasoningEffort`。
   - 问答轨一旦触发写文件工具，自动无缝升级回开发轨。
   - 支持手动前缀覆盖：`只回答：...`（或 `/ask`）、`直接改：...`（或 `/dev`）。
3. **防长上下文规则衰减（Pre-Step 尾注）**：在问答轮的每一步工具调用之后，把短契约锚定在上下文最末尾，防止跑完多轮工具输出后忘记直答原则；超过软步数上限（默认 4 步）自动提醒收口。
4. **防全盘盲扫 + 分层软超时（不误杀开发工具）**：
   - 毫秒级拦截对 `~` / `$HOME` / `/` 及自定义大父目录的无边界递归 `grep`/`rg`/`find`。
   - 仅对未显式指定 `timeoutMs` 的只读检索（默认 12s）和网络拉取（默认 25s）加协作式软超时；构建、脚本、测试、包管理、git 等开发命令完全放行，且超时只中止当次坏查询，绝不禁用 `bash`。

## 安装

### 方式一：通过 GitHub Release 安装（推荐，无需 npm 即可使用）

在终端运行（将 `desktop` 替换为你实际的 profile 名称）：

```bash
dsh plugin --profile desktop add https://github.com/qian-afkkk/sh-answer-clear/releases/download/v0.1.1/sh-answer-clear-0.1.1.tgz
```

然后在 `~/.dsh/profiles/desktop/package.json` 的 `dsh.profile.bundles` 中加入 `"sh-answer-clear"`，重启 DSH 即可生效。

### 方式二：直接从 GitHub 仓库安装

```bash
dsh plugin --profile desktop add github:qian-afkkk/sh-answer-clear
```

同样在 `dsh.profile.bundles` 中加入 `"sh-answer-clear"`，重启 DSH 生效。

### 方式三：本地克隆安装（适合二次修改）

```bash
git clone https://github.com/qian-afkkk/sh-answer-clear.git
dsh plugin --profile desktop add link:./sh-answer-clear
```

在 `dsh.profile.bundles` 中加入 `"sh-answer-clear"`，重启 DSH 生效。

> 若后续同步发布到 npm / DSH 插件广场，也可以在插件广场直接搜索 `sh-answer-clear` 一键安装。

## 可选配置

在 profile 的 `cordis.patch.yml` 中按需覆写：

```yaml
- id: sh-answer-clear
  config:
    enabled: true
    qaSoftStepLimit: 4          # 问答轮超过该工具步数后触发收口提醒
    searchTimeoutMs: 12000      # 只读检索软超时（毫秒）
    fetchTimeoutMs: 25000       # 网络抓取软超时（毫秒）
    autoQaReasoningEffort: low  # 问答轮自动切换的 DeepSeek 思考档位（设 "" 关闭）
    extraBroadDirs:             # 额外禁止无边界全盘盲扫的父目录（如多项目大目录）
      - ~/Projects
```

## 开源协议

MIT
