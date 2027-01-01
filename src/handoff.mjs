import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { atomicWrite, ensureDir, excerpt, redactSecrets } from './util.mjs'

export const COUNTED_ITEM_TYPES_DEFAULT = Object.freeze([
  'userMessage', 'agentMessage', 'functionCallOutput', 'plan', 'commandExecution',
  'fileChange', 'mcpToolCall', 'dynamicToolCall', 'collabAgentToolCall',
  'subAgentActivity', 'webSearch', 'imageView', 'sleep', 'imageGeneration',
  'enteredReviewMode', 'exitedReviewMode',
])

export function handoffPathFor(worker, cfg) {
  return path.resolve(worker.cwd, cfg.worker.handoffFile)
}

export function workerDeveloperInstructions(cfg) {
  return [
    '你是外部主控派发的有界工人，只执行本轮任务，不自行开启下一段，也不把任务转交其他会话。',
    `到达软阈值（历史项 ${cfg.worker.softItems} 或输入 ${cfg.worker.softInputTokens} tokens）时，会收到交接收口指令：请把 5 段式交接单写入工作目录下的 ${cfg.worker.handoffFile}，然后用简短文字总结并结束。`,
    '结束时请简短汇报：完成了什么、修改了哪些文件、运行了哪些验证及结果、未完成事项、下一步建议。',
    '不要在任何输出、交接单或代码样例中写入真实密钥、Token、密码或私钥。',
  ].join('\n')
}

export function buildSoftSteerPrompt({ cfg, handoffPath, metrics }) {
  const m = metrics || {}
  return [
    '【交接收口通知】本段已接近会话安全上限，必须立即收口。',
    `当前：历史项 ${m.historyItems ?? '?'}/${cfg.worker.hardItems}，最近输入上下文 ${m.inputTokens ?? '?'}/${cfg.worker.hardInputTokens} tokens。`,
    '停止开启新任务或新的探索；只在必要时完成当前这一步，把已有改动收束到可继续的状态。',
    `请立刻把交接单写入：${handoffPath}`,
    '交接单必须使用以下 5 个部分：',
    '## 1. 当前总目标与验收标准',
    '## 2. 已完成改动',
    '## 3. 已运行的验证与结果',
    '## 4. 未完成事项与下一步建议',
    '## 5. 关键约束、决定与注意事项',
    '交接单不得包含真实密钥、Token、密码或私钥（用明显的占位符）。',
    '写完交接单后，只用一段简短文字总结（文件、验证结果、未完成项），然后结束本轮；不要再调用其它工具。',
  ].join('\n')
}

export function buildResumePrompt() {
  return '【恢复继续】你之前因上游配额/限流暂停，现在额度已恢复。请从上次中断处继续完成当前任务，不要重复已完成的工作；结束时请按要求简短汇报改动与验证结果。'
}

export function collectGitInfo(cwd) {
  const run = (args) => spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8', timeout: 15000, windowsHide: true, maxBuffer: 32 * 1024 * 1024,
  })
  const inside = run(['rev-parse', '--is-inside-work-tree'])
  if (inside.status !== 0 || inside.stdout.trim() !== 'true') return { isGit: false }
  const status = run(['status', '--short'])
  const diffStat = run(['diff', '--stat'])
  let diff = run(['diff'])
  if (diff.status !== 0) diff = run(['diff', 'HEAD'])
  const statusShort = String(status.stdout || '')
  const changedFiles = statusShort.split(/\r?\n/).filter(Boolean).map((line) => {
    let f = line.slice(3).trim()
    if (f.includes(' -> ')) f = f.split(' -> ').pop()
    return f.replace(/^"|"$/g, '')
  })
  return {
    isGit: true,
    statusShort,
    diffStat: String(diffStat.stdout || ''),
    diff: String(diff.stdout || ''),
    changedFiles,
  }
}

export function renderFallbackHandoff({ worker, cfg, trigger, git, metrics }) {
  const promptExcerpt = redactSecrets(excerpt(worker.prompt || '', 1800))
  const status = git.isGit ? excerpt(redactSecrets(git.statusShort || '(无改动)'), 1800) : '(不是 git 仓库，无法生成改动清单)'
  const stat = git.isGit ? excerpt(redactSecrets(git.diffStat || '(无 diff 统计)'), 1600) : ''
  return [
    '# HANDOFF（自动生成的兜底交接单）',
    '',
    `> 本文件由 handoffctl 生成：工人在触发条件（${trigger}）之前没有自己写出交接单。请主控以 git diff 与实际测试为准。`,
    '',
    '## 1. 当前总目标与验收标准',
    '',
    '原始任务（已截断并脱敏）：',
    '```text',
    promptExcerpt || '(未保存原始提示词)',
    '```',
    '',
    '## 2. 已完成改动',
    '',
    '```text',
    status,
    '```',
    ...(stat ? ['', '```text', stat, '```'] : []),
    '',
    '## 3. 已运行的验证与结果',
    '',
    '- 未记录可靠结果；主控应自行运行相关测试，或在下一次派发中要求验证。',
    '',
    '## 4. 未完成事项与下一步建议',
    '',
    '- 请主控根据当前 git diff 与测试结果决定：继续、返工或结束。',
    '',
    '## 5. 关键约束、决定与注意事项',
    '',
    `- 触发原因：${trigger}；历史项 ${metrics?.historyItems ?? '?'}/${cfg.worker.hardItems}，输入上下文 ${metrics?.inputTokens ?? '?'}/${cfg.worker.hardInputTokens} tokens。`,
    '- 不依赖本交接单原话；以文件、diff、测试输出为事实。',
    '',
  ].join('\n')
}

export function fallbackHandoffPath(workerDir) {
  const dir = path.join(workerDir, 'artifacts')
  ensureDir(dir)
  return path.join(dir, 'handoff.fallback.md')
}

/** Collects durable artifacts for a finished segment. Returns result + artifact locations. */
export function collectArtifacts({ worker, cfg, store, trigger, outcomeStatus, errorMessage, lastMessage }) {
  const dir = store.artifactsDir(worker.id)
  const handoffPath = handoffPathFor(worker, cfg)
  const git = collectGitInfo(worker.cwd)
  if (git.isGit) {
    try { atomicWrite(path.join(dir, 'diff.patch'), git.diff.slice(0, 2 * 1024 * 1024)) } catch {}
  }
  if (lastMessage) {
    try { atomicWrite(path.join(dir, 'last-message.txt'), String(lastMessage)) } catch {}
  }

  let handoffExists = fs.existsSync(handoffPath)
  if (!handoffExists && cfg.worker.fallbackHandoff && ['item_threshold', 'token_threshold', 'hard_interrupt', 'timeout'].includes(trigger)) {
    try {
      const fallback = renderFallbackHandoff({ worker, cfg, trigger, git, metrics: worker.metrics })
      atomicWrite(handoffPath, fallback)
      handoffExists = true
    } catch {}
  }
  let handoffSnapshot = null
  if (handoffExists) {
    try {
      const snap = path.join(dir, 'handoff.snapshot.md')
      fs.copyFileSync(handoffPath, snap)
      handoffSnapshot = snap
    } catch {}
  }

  let handoffExcerpt = null
  if (handoffExists) {
    try { handoffExcerpt = excerpt(redactSecrets(fs.readFileSync(handoffPath, 'utf8')), 1200) } catch {}
  }

  const assistantMessages = Number(worker.metrics?.assistantMessages || 0)
  const userTurns = Number(worker.metrics?.turnsStarted || 0)
  const calls = Number(worker.metrics?.apiCalls || 0)
  const qualified = assistantMessages >= cfg.session.minAssistantMessages && userTurns >= cfg.session.minUserTurns
  const atMaximum = assistantMessages >= cfg.session.maxAssistantMessages || calls >= cfg.session.maxAssistantCalls
  const result = {
    status: outcomeStatus,
    trigger: trigger || null,
    summary: redactSecrets(excerpt(lastMessage || '', 1200)),
    error: errorMessage ? redactSecrets(String(errorMessage)).slice(0, 1000) : null,
    changedFiles: git.isGit ? git.changedFiles.slice(0, 200) : [],
    diffStat: git.isGit ? redactSecrets(git.diffStat || '').slice(0, 4000) : null,
    tests: {
      note: 'handoffctl 不会自动执行项目测试；请主控依据 lastMessage、diff 与自行运行的测试验收。',
    },
    handoff: {
      exists: handoffExists,
      path: handoffPath,
      snapshot: handoffSnapshot,
      excerpt: handoffExcerpt,
    },
    artifacts: {
      dir,
      diff: git.isGit ? path.join(dir, 'diff.patch') : null,
      lastMessage: lastMessage ? path.join(dir, 'last-message.txt') : null,
      workerLog: path.join(dir, 'worker.log'),
    },
    session: {
      assistantMessages,
      agentMessages: Number(worker.metrics?.agentMessages || 0),
      userTurns,
      calls,
      minAssistantMessages: cfg.session.minAssistantMessages,
      maxAssistantMessages: cfg.session.maxAssistantMessages,
      minUserTurns: cfg.session.minUserTurns,
      maxAssistantCalls: cfg.session.maxAssistantCalls,
      qualified,
      belowMinimum: !qualified,
      atMaximum,
    },
    finishedAt: new Date().toISOString(),
  }
  store.saveResult(worker.id, result)
  return result
}
