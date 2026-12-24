import { afterEach, describe, expect, it, vi } from 'vitest'
import { SlotCore } from '@deepseek-ai/dsh-client-ui-slots'
import { ManagedAcpRouteCatalog } from '../../../src/client/data/managed-routes.ts'
import {
  installNativePermissionControl,
  NativeCommandPopup,
  NativePermissionControl,
  openAcpModeMenuTrigger,
} from '../../../src/client/ui/native-permission-control.ts'

const testState = vi.hoisted(() => ({ fallback: undefined as string | null | undefined }))
vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useMemo: (create: () => unknown) => create(),
  useLayoutEffect: (effect: () => void) => effect(),
  useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read(),
}))
vi.mock('../../../src/client/ui/composer-provider.ts', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useComposerDefault: () => testState.fallback,
}))

type FakeButton = {
  isConnected: boolean
  disabled: boolean
  hidden: boolean
  attrs: Record<string, string>
  visible: boolean
  getAttribute: (name: string) => string | null
  closest: (selector: string) => null | object
  checkVisibility: () => boolean
  focus: ReturnType<typeof vi.fn>
  click: ReturnType<typeof vi.fn>
}

function fakeButton(options: Partial<FakeButton> = {}): FakeButton {
  const attrs: Record<string, string> = { ...(options.attrs ?? {}) }
  return {
    isConnected: options.isConnected ?? true,
    disabled: options.disabled ?? false,
    hidden: options.hidden ?? false,
    attrs,
    visible: options.visible ?? true,
    getAttribute: (name: string) => (name in attrs ? attrs[name]! : null),
    closest: options.closest ?? (() => null),
    checkVisibility: () => options.visible ?? true,
    focus: vi.fn(),
    click: vi.fn(),
  }
}

function fakeDocument(sessions: Record<string, FakeButton[]>, globalTriggers: FakeButton[] = []): Document {
  const sessionElements = Object.entries(sessions).map(([id, buttons]) => ({
    dataset: { conversationSession: id },
    querySelectorAll: (selector: string) => (selector === '[data-acp-agent-menu-trigger]' ? buttons : []),
  }))
  const allTriggers = [...Object.values(sessions).flat(), ...globalTriggers]
  return {
    querySelectorAll: (selector: string) => {
      if (selector === '[data-conversation-session]') return sessionElements
      if (selector === '[data-acp-agent-menu-trigger]') return allTriggers
      return []
    },
  } as unknown as Document
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('DSH permission controls follow each composer’s selected model', () => {
  const Native = () => null
  const defaults = { getDefaultProvider: async () => undefined, watchDefaultProvider: () => () => {} }
  const fixture = async (providers?: readonly string[]) => {
    const routes = new ManagedAcpRouteCatalog(async () => providers && { providers, historicalProviders: [] })
    if (providers) await routes.refresh()
    const props = (
      provider: string | undefined,
      command: string | null = 'permission',
      proven = false,
      sessionId = 'session-1',
    ) => {
      const state = { command }
      const popup = {
        state: { getSnapshot: () => state },
        dismiss: vi.fn(() => {
          state.command = null
        }),
      }
      const useProjection = (key: string) =>
        key === 'modelSelection'
          ? { lastUsed: provider && { provider } }
          : { ownModelRequest: proven ? 'acp' : undefined }
      return { Native, nativeProps: { popup, useProjection, sessionId }, routes, defaults, explain: vi.fn() }
    }
    return props
  }

  it('keeps the native controls in a neighboring native session and falls back to explain when no trigger exists', async () => {
    const props = await fixture(['acp-managed'])
    testState.fallback = 'acp-managed'
    expect(NativePermissionControl(props(undefined))).toBeNull()
    expect(NativePermissionControl(props('acp-managed'))).toBeNull()
    expect(NativePermissionControl(props('deepseek'))).toMatchObject({ type: Native })
    expect(NativePermissionControl(props('acp-foreign'))).toMatchObject({ type: Native })
    const active = props('acp-managed')
    const neighbor = props('deepseek')
    expect(NativeCommandPopup(active)).toBeNull()
    expect(active.nativeProps.popup.dismiss).toHaveBeenCalledWith({ focusComposer: true })
    await Promise.resolve()
    expect(active.explain).toHaveBeenCalledOnce()
    expect(NativeCommandPopup(neighbor)).toMatchObject({ type: Native })
    expect(neighbor.nativeProps.popup.dismiss).not.toHaveBeenCalled()
    const otherCommand = props('acp-managed', 'model')
    expect(NativeCommandPopup(otherCommand)).toMatchObject({ type: Native })
    expect(otherCommand.nativeProps.popup.dismiss).not.toHaveBeenCalled()
  })

  it('opens the current session ACP mode menu trigger directly on /permission without showing fallback toast', async () => {
    const otherTrigger = fakeButton()
    const currentTrigger = fakeButton()
    vi.stubGlobal('document', fakeDocument({ 'session-other': [otherTrigger], 'session-current': [currentTrigger] }))
    const props = await fixture(['acp-codex'])
    testState.fallback = 'acp-codex'
    const active = props('acp-codex', 'permission', false, 'session-current')
    expect(NativeCommandPopup(active)).toBeNull()
    expect(active.nativeProps.popup.dismiss).toHaveBeenCalledWith({ focusComposer: true })
    await Promise.resolve()
    expect(currentTrigger.focus).toHaveBeenCalledOnce()
    expect(currentTrigger.click).toHaveBeenCalledOnce()
    expect(otherTrigger.click).not.toHaveBeenCalled()
    expect(active.explain).not.toHaveBeenCalled()
  })

  it('handles already-expanded triggers, disabled/hidden triggers, and global fallback cleanly', () => {
    const expanded = fakeButton({ attrs: { 'aria-expanded': 'true' } })
    expect(openAcpModeMenuTrigger(fakeDocument({ s1: [expanded] }), 's1')).toBe(true)
    expect(expanded.click).not.toHaveBeenCalled()

    const disabled = fakeButton({ disabled: true })
    const hidden = fakeButton({ visible: false })
    const globalBtn = fakeButton()
    expect(openAcpModeMenuTrigger(fakeDocument({ s1: [disabled, hidden] }, [globalBtn]), 's1')).toBe(true)
    expect(disabled.click).not.toHaveBeenCalled()
    expect(hidden.click).not.toHaveBeenCalled()
    expect(globalBtn.focus).toHaveBeenCalledOnce()
    expect(globalBtn.click).toHaveBeenCalledOnce()

    expect(openAcpModeMenuTrigger(fakeDocument({ s1: [disabled, hidden] }), 's1')).toBe(false)
    expect(openAcpModeMenuTrigger(undefined, 's1')).toBe(false)
  })

  it('withholds the preset until the default is known and supports restricted or reconnecting viewers', async () => {
    const props = await fixture()
    testState.fallback = undefined
    expect(NativePermissionControl(props(undefined))).toBeNull()
    expect(NativePermissionControl(props('acp-managed'))).toBeNull()
    expect(NativePermissionControl(props('acp-managed', null, true))).toBeNull()
    expect(NativePermissionControl(props('deepseek'))).toMatchObject({ type: Native })
    const restricted = props('acp-managed')
    expect(NativeCommandPopup(restricted)).toBeNull()
    expect(restricted.nativeProps.popup.dismiss).toHaveBeenCalledOnce()
    await Promise.resolve()
    expect(restricted.explain).toHaveBeenCalledOnce()
    testState.fallback = null
    expect(NativePermissionControl(props(undefined))).toMatchObject({ type: Native })
  })

  it('composes only the stock slot entries and releases them when a peer takes priority', () => {
    const slots = new SlotCore()
    const permission = 'conversation.input.permission'
    const overlay = 'conversation.input.overlay'
    const root = slots.register(
      {
        name: 'root',
        children: {
          [permission]: { kind: 'single', scope: 'session' },
          [overlay]: { kind: 'list', scope: 'session' },
        },
      } as never,
      Native,
    )
    const stock = slots.register(
      { name: permission, module: '@deepseek-ai/dsh-client-ui-permission-presets' } as never,
      Native,
    )
    const stockPopup = slots.register(
      { name: overlay, id: 'command-popup', module: '@deepseek-ai/dsh-client-ui-commands' } as never,
      Native,
    )
    const cleanups: (() => void)[] = []
    const ctx = {
      slots: Object.assign(slots, { inject: (_name: string, setup: () => () => void) => cleanups.push(setup()) }),
    }
    installNativePermissionControl(ctx as never, new ManagedAcpRouteCatalog(async () => undefined), defaults, () => {})
    expect(slots.entriesOfSlot(permission)[0]?.registrant).toBe('acp-native-permission')
    expect(slots.entriesOfSlot(overlay)[0]?.registrant).toBe('acp-command-popup')
    const peer = slots.register({ name: permission, priority: -2, registrant: 'peer' } as never, Native)
    expect(slots.entriesOfSlot(permission)[0]?.registrant).toBe('peer')
    peer()
    expect(slots.entriesOfSlot(permission)[0]?.registrant).toBe('acp-native-permission')
    for (const stop of cleanups.reverse()) stop()
    expect(slots.entriesOfSlot(permission)[0]?.component).toBe(Native)
    stockPopup()
    stock()
    root()
  })
})
