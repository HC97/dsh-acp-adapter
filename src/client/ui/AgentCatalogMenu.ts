import { createElement as h, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { IconPlusOutlineMedium, Menu } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { draftFromCatalogEntry, emptyDraft, type AcpAgentConfig, type AgentDraft } from '../data/logic.ts'
import { presetRuntime } from '../../contract/agent-config.ts'
import { supportedCatalogEntries, type AcpCatalogEntry } from '../data/catalog.ts'
import type { AcpTranslate } from './agent-settings-types.ts'
import { adapterPackage } from './portal-scope.ts'
import { AgentIcon } from './AgentIcon.ts'
import css from './AcpSection.module.css'

export function AgentCatalogMenu({
  t,
  addTrigger,
  readOnly,
  agents = {},
  openAdd,
  openEdit,
}: {
  t: AcpTranslate
  addTrigger: RefObject<HTMLButtonElement | null>
  readOnly: boolean
  agents?: Record<string, AcpAgentConfig>
  openAdd(seed: AgentDraft): void
  openEdit?(id: string): void
}) {
  const [addMenuOpen, setAddMenuOpen] = useState(false)
  const addFooter = useRef<HTMLSpanElement>(null)
  // The footer shares this menu's own portaled card. Scope the card so CSS module rules apply.
  useLayoutEffect(() => {
    if (!addMenuOpen) return
    const owner = addTrigger.current?.closest('[data-plugin]')?.getAttribute('data-plugin')
    const card = addFooter.current?.closest('[role="menu"]')
    if (owner !== adapterPackage || !card || card.closest('[data-plugin]')) return
    card.setAttribute('data-plugin', owner)
    return () => {
      if (card.getAttribute('data-plugin') === owner) card.removeAttribute('data-plugin')
    }
  }, [addMenuOpen, addTrigger])
  useEffect(() => {
    const trigger = addTrigger.current
    if (!addMenuOpen || trigger === null) return
    const close = () => {
      if (addFooter.current?.closest('[role="menu"]')?.parentElement?.contains(trigger.ownerDocument.activeElement))
        trigger.focus({ preventScroll: true })
      setAddMenuOpen(false)
    }
    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.intersectionRatio === 0) close()
    })
    observer.observe(trigger)
    // Scrolling the trigger into view can queue a scroll event that arrives after the click.
    const anchorAtOpen = trigger.getBoundingClientRect()
    const onScroll = (event: Event) => {
      if (!(event.target instanceof Node) || !event.target.contains(trigger)) return
      const anchor = trigger.getBoundingClientRect()
      if (anchor.top !== anchorAtOpen.top || anchor.left !== anchorAtOpen.left) close()
    }
    const doc = trigger.ownerDocument
    doc.addEventListener('scroll', onScroll, true)
    return () => {
      observer.disconnect()
      doc.removeEventListener('scroll', onScroll, true)
    }
  }, [addMenuOpen, addTrigger])
  const customAgentItemId = 'custom'
  const entries = supportedCatalogEntries()
  const existingProfileFor = (entry: AcpCatalogEntry): string | undefined =>
    entry.runtime === undefined
      ? undefined
      : Object.keys(agents).find((id) => presetRuntime(agents[id]) === entry.runtime)
  const catalogItem = (entry: AcpCatalogEntry) => {
    const existingId = existingProfileFor(entry)
    const badge = existingId !== undefined ? t('catalogConfigured') : entry.version
    return {
      id: entry.id,
      label: h(
        'span',
        { className: css.catalogEntry, title: entry.name },
        h(AgentIcon, { id: entry.id, size: 17 }),
        h('span', { className: css.catalogName, 'data-acp-catalog-name': '' }, entry.name),
        badge === undefined ? null : h('span', { className: css.catalogVersion }, badge),
      ),
    }
  }
  return h(Menu, {
    open: addMenuOpen,
    portal: true,
    dense: true,
    maxVisibleRows: 10,
    className: css.addMenu ?? '',
    listClassName: css.catalogMenu,
    minWidthFromAnchor: true,
    items: entries.map(catalogItem),
    footer: [
      {
        id: customAgentItemId,
        label: h(
          'span',
          { className: css.catalogEntry, ref: addFooter },
          h(IconPlusOutlineMedium, { size: 16 }),
          t('addCustom'),
        ),
      },
    ],
    onClose: () => {
      setAddMenuOpen(false)
    },
    onSelect: (id: string) => {
      setAddMenuOpen(false)
      if (id === customAgentItemId) {
        openAdd(emptyDraft())
        return
      }
      const selected = supportedCatalogEntries().find((entry) => entry.id === id)
      const existingId = selected === undefined ? undefined : existingProfileFor(selected)
      if (existingId !== undefined && openEdit !== undefined) {
        openEdit(existingId)
        return
      }
      const seed = draftFromCatalogEntry(id)
      if (seed !== undefined) openAdd(seed)
    },
    anchor: h(
      'button',
      {
        type: 'button',
        ref: addTrigger,
        'data-dsh-acp-add': '',
        className: css.addButton,
        disabled: readOnly,
        'aria-haspopup': 'menu',
        'aria-expanded': addMenuOpen,
        onClick: () => {
          setAddMenuOpen((previous) => !previous)
        },
      },
      h(IconPlusOutlineMedium, { size: 14 }),
      t('addAgent'),
    ),
  })
}
