/** Published Loader + real ACP subprocess + native browser UI; no model credentials. */
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import type { SubagentActivation } from '@deepseek-ai/dsh-subagent'
import type { AcpNativeUserQuestionService } from '../../src/domain/policy/elicitation.ts'
import type { Locator } from 'playwright'
import { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { connectFreshWorkspace, writeComposerDraft } from '#host-support'
import { parentPermissionMarker } from '../mock-agent/parent-permission-options-turn.ts'
import { launchAdapterWorld, root } from './scaffold.ts'
import { launchBrowser, newEnglishPage } from './browser.ts'
import { required } from './required.ts'
import { acpPermissionAudit } from './acp-permission-audit.ts'

const directory =
  process.env.DSH_E2E_PARENT_APPROVAL_EVIDENCE_DIRECTORY ??
  process.env.DSH_E2E_EVIDENCE_DIR ??
  join(root, '.local/parent-approval-20261021', 'after')
mkdirSync(directory, { recursive: true })

class NativeParent extends LlmAdapter {
  constructor(
    private readonly beforeStream: (request: GenerateOptions) => Promise<void>,
    private readonly locale: 'en' | 'zh',
  ) {
    super()
  }
  providerInfo(id: string) {
    return { id, name: 'Parent permission control' }
  }
  async listModels(provider: string) {
    return [{ provider, id: 'fixture', name: 'Fixture' }]
  }
  async *stream(request: GenerateOptions): ReturnType<LlmAdapter['stream']> {
    if (request.purpose === undefined) await this.beforeStream(request)
    const text =
      this.locale === 'zh'
        ? '评审工作区已准备好。子 Agent 会在这里请求批准受限操作。'
        : 'The review workspace is ready. Child Agents will request approval here before restricted operations.'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

async function fixture(parentKind: 'native' | 'acp' = 'native', locale: 'en' | 'zh' = 'en') {
  const host = await launchAdapterWorld({
    adapterDirectory: process.env.DSH_E2E_ADAPTER_DIRECTORY ?? root,
  })
  const browser = await launchBrowser({ headless: true })
  const page = await newEnglishPage(browser)
  await page.setViewportSize({ width: 1600, height: 1000 })
  page.setDefaultTimeout(15_000)
  const activations: SubagentActivation[] = []
  const children: Agent[] = []
  const holdMiddle = Promise.withResolvers<void>()
  const ownQuestionStarted = Promise.withResolvers<void>()
  const ownAnswers: unknown[] = []
  const questions: { agentId: string | undefined; questions: unknown }[] = []
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  const log = join(host.workspaceCwd, 'parent-permission-wire.log')
  let askOwnQuestion = false
  let delayAnswer: ((questionText: string) => Promise<void>) | undefined
  const service = host.ctx.get('userQuestions') as AcpNativeUserQuestionService
  const originalAsk = service.ask.bind(service)
  vi.spyOn(service, 'ask').mockImplementation(async (request) => {
    questions.push({
      agentId: host.ctx.agents.list().find((agent) => agent === request.agent)?.id,
      questions: request.questions,
    })
    const answer = await originalAsk(request)
    await delayAnswer?.(JSON.stringify(request.questions))
    return answer
  })
  try {
    await host.ctx.settings.replace('locale', { preference: 'en' })
    await host.ctx.settings.replace('dsh-acp-adapter', {
      agents: {
        'parent-options': {
          name: 'Parent permission fixture',
          command: process.execPath,
          args: [join(root, 'test/mock-agent/mock-agent.ts')],
          env: {
            HOME: host.workspaceCwd,
            MOCK_SCENARIO: 'regression',
            MOCK_PROFILE: 'generic',
            MOCK_MCP_HTTP: '1',
            MOCK_LOG: log,
          },
        },
      },
    })
    await vi.waitFor(() =>
      expect(host.ctx.llm.listProviders().some((provider) => provider.id === 'acp-parent-options')).toBe(true),
    )
    host.ctx.effect(() =>
      host.ctx.llm.registerAdapter(
        ['parent-native'],
        new NativeParent(async (request) => {
          if (JSON.stringify(request.messages).includes('E2E_HOLD_NATIVE_MIDDLE')) {
            const signal = required(request.signal)
            await Promise.race([
              holdMiddle.promise,
              new Promise<void>((resolve) => {
                if (signal.aborted) resolve()
                else signal.addEventListener('abort', () => resolve(), { once: true })
              }),
            ])
          } else if (askOwnQuestion) {
            askOwnQuestion = false
            const owner = required(host.ctx.agents.get(required(request.sessionId)))
            const answer = service.ask({
              agent: owner,
              questions: [
                {
                  id: 'parent-own-question',
                  question: 'PARENT_OWN_QUESTION',
                  options: [{ label: 'PARENT_ONLY_ALPHA' }, { label: 'PARENT_ONLY_BETA' }],
                },
              ],
              signal: request.signal,
            })
            ownQuestionStarted.resolve()
            ownAnswers.push(await answer)
          }
        }, locale),
      ),
    )
    await host.ctx.agentDefaultModel.saveSelection({
      provider: parentKind === 'native' ? 'parent-native' : 'acp-parent-options',
      model: parentKind === 'native' ? 'fixture' : 'mock-model-a',
    })
    await page.goto(host.authenticatedUrl)
    await connectFreshWorkspace(page, host.workspaceCwd)
    await host.ctx.settings.replace('locale', { preference: locale })
    await writeComposerDraft(
      page,
      page.locator('[data-composer-input]').first(),
      parentKind === 'acp'
        ? 'E2E_MESSAGE'
        : locale === 'zh'
          ? '请让子 Agent 检查工作区，涉及受限操作时在当前页面请求审批。'
          : 'Have the child Agents review this workspace and request approval here for restricted operations.',
    )
    const ready = host.whenTurnSettled(30_000)
    await page.getByRole('button', { name: locale === 'zh' ? '发送消息' : 'Send message', exact: true }).click()
    const parent = required(host.ctx.agents.get(await ready))
    expect(host.ctx.agentTeams.isEnabled(parent)).toBe(false)
    const url = page.url()
    const marker = (key: string) => join(required(parent.session.header.cwd), parentPermissionMarker(key))
    const effects = (key: string): { key: string; sessionId: string; optionId: string }[] =>
      existsSync(marker(key))
        ? readFileSync(marker(key), 'utf8')
            .trim()
            .split('\n')
            .filter(Boolean)
            .map((line) => JSON.parse(line))
        : []
    const spawn = async (key: string, owner = parent, native = false) => {
      const name = native ? 'review-parent' : `permission-${key}`
      const activation = await host.ctx.subagents.startActivation({
        provider: 'spawn',
        name,
        label: native ? 'Nested direct parent' : `Permission worker ${key}`,
        delivery: 'caller',
        parent: owner,
        prompt: [{ type: 'text', text: native ? 'E2E_HOLD_NATIVE_MIDDLE' : `E2E_PARENT_PERMISSION_OPTIONS:${key}` }],
        agentOptions: {
          provider: native ? 'parent-native' : 'acp-parent-options',
          model: native ? 'fixture' : 'mock-model-a',
        },
        signal: new AbortController().signal,
      })
      activations.push(activation)
      const child = required(host.ctx.agents.get(activation.childId))
      const parentName = host.ctx.subagents.namesOf(owner).self
      expect(host.ctx.subagents.namesOf(child).self).toBe(parentName === 'lead' ? name : `${parentName}/${name}`)
      children.push(child)
      return { activation, child }
    }
    const card = (key: string): Locator =>
      page.locator('section[data-question-key]').filter({ hasText: parentPermissionMarker(key) })
    const save = async (name: string, details: unknown = {}) => {
      await page.screenshot({ path: join(directory, `${name}.png`), fullPage: true, animations: 'disabled' })
      writeFileSync(
        join(directory, `${name}.json`),
        JSON.stringify(
          {
            viewport: page.viewportSize(),
            parentKind,
            locale,
            parentId: parent.id,
            details,
            questions,
            asked: acpPermissionAudit(host, 'asked'),
            decided: acpPermissionAudit(host, 'decided'),
            children: children.map((child) => ({
              id: child.id,
              parentId: child.session.header.parentSession,
              nativePolicy: host.ctx.approval.overrideOf(child.session),
            })),
            wire: existsSync(log) ? readFileSync(log, 'utf8') : '',
            errors,
          },
          null,
          2,
        ),
      )
    }
    const close = async () => {
      holdMiddle.resolve()
      for (const child of children) child.cancel({ kind: 'user' })
      parent.cancel({ kind: 'user' })
      const outcomes = await Promise.allSettled([...activations].reverse().map((activation) => activation.dispose()))
      try {
        await browser.close()
      } finally {
        await host.close()
      }
      const failed = outcomes.find((outcome) => outcome.status === 'rejected')
      if (failed?.status === 'rejected') throw failed.reason
    }
    return {
      ...host,
      parent,
      browser,
      page,
      url,
      card,
      spawn,
      marker,
      effects,
      save,
      close,
      questions,
      ownAnswers,
      errors,
      locale,
      detailsLabel: locale === 'zh' ? '请求详情' : 'Request details',
      submitLabel: locale === 'zh' ? '提交选择' : 'Submit',
      delayAnswer: (callback: typeof delayAnswer) => {
        delayAnswer = callback
      },
      async startOwnQuestion() {
        askOwnQuestion = true
        parent.followup(
          createUserMessage({ content: [{ type: 'text', text: 'E2E_PARENT_OWN_QUESTION' }], source: { kind: 'user' } }),
        )
        await ownQuestionStarted.promise
      },
    }
  } catch (error) {
    holdMiddle.resolve()
    await browser.close()
    await host.close()
    throw error
  }
}

type World = Awaited<ReturnType<typeof fixture>>

async function finish(world: World, label: string) {
  try {
    await world.save(`${label}-final`)
  } finally {
    await world.close()
  }
}

it.each([
  { parentKind: 'native', locale: 'en', key: 'seven-native' },
  { parentKind: 'acp', locale: 'en', key: 'seven-acp' },
  { parentKind: 'native', locale: 'zh', key: 'seven-zh' },
  { parentKind: 'native', locale: 'en', key: 'binary-owner' },
  { parentKind: 'native', locale: 'en', key: 'nested' },
] as const)(
  'rejects an unattended child request once without executing or delegating to the parent ($key)',
  async ({ parentKind, locale, key }) => {
    const world = await fixture(parentKind, locale)
    try {
      const owner = key === 'nested' ? (await world.spawn('middle', world.parent, true)).child : world.parent
      const { activation, child } = await world.spawn(key, owner)
      expect((await activation.result).stopReason).toBe('completed')
      const asked = acpPermissionAudit(world, 'asked')
      const decided = acpPermissionAudit(world, 'decided')
      expect(asked).toHaveLength(1)
      expect(asked[0]?.sessionId).toBe(child.id)
      expect(asked[0]?.data.toolCall.toolCallId).toBe('parent-scope-' + key)
      expect(decided).toMatchObject([
        {
          sessionId: child.id,
          data: {
            requestId: asked[0]?.data.requestId,
            outcome: 'selected',
            optionId: 'reject_once',
            decisionVia: 'unattended-delegation',
          },
        },
      ])
      expect(world.effects(key)).toEqual([])
      expect(await world.card(key).count()).toBe(0)
      expect(world.questions).toHaveLength(0)
      await world.page.reload()
      await world.page.locator('[data-composer-input]').first().waitFor()
      expect(world.effects(key)).toEqual([])
      expect(acpPermissionAudit(world, 'decided')).toHaveLength(1)
      expect(world.errors).toEqual([])
    } finally {
      await finish(world, key)
    }
  },
)
