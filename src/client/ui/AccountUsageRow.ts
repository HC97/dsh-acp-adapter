import { createElement as h, Fragment } from 'react'
import { IconRightUpOutlineMedium } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { accountUsageLinks, AcpAccountProvider, AcpAccountUsageView } from '../../contract/account-usage.ts'
import type { AcpSectionWire, AcpTranslate } from './agent-settings-types.ts'
import type { AccountResult } from './agent-settings-types.ts'
import styles from './AccountPlanControl.module.css'
import css from './AcpSection.module.css'

type UsageWindow = AcpAccountUsageView['windows'][number]

function localTime(epoch: number, locale: string): string {
  return new Intl.DateTimeFormat(locale, {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(epoch)
}

function periodLabel(window: UsageWindow, primary: boolean, t: AcpTranslate): string {
  if (window.minutes === 10080) return t('accountWeekly')
  if (window.minutes === 1440) return t('accountDaily')
  if (window.minutes && window.minutes % 60 === 0) return t('accountHours', { hours: window.minutes / 60 })
  if (window.minutes) return t('accountMinutes', { minutes: window.minutes })
  return t(primary ? 'accountQuota' : 'accountOtherQuota')
}

function quotaLabel(window: UsageWindow, provider: AcpAccountUsageView['provider'], t: AcpTranslate): string {
  if (provider === 'opencode' && window.key === 'monthly') return t('accountMonthly')
  if (provider === 'antigravity') {
    const group = /^(gemini|3p)-(5h|weekly)$/.exec(window.key)
    if (!group) return window.key
    const bucket = group[1] === 'gemini' ? 'Gemini' : t('accountThirdPartyModels')
    const duration = group[2] === '5h' ? t('accountFiveHours') : t('accountWeekly')
    return t('accountBucketWindow', { bucket, duration })
  }
  if (window.scope === 'seat') {
    const duration = t('accountSeatLimit')
    if (window.bucketName === undefined) return duration
    const bucket = window.bucketName ?? t('accountAdditionalBucket', { number: window.key.split(':')[1] ?? '1' })
    return t('accountBucketWindow', { bucket, duration })
  }
  if (window.bucketName === undefined && window.key !== 'primary' && window.key !== 'secondary') return window.key
  const [period, index = '1'] = window.key.split(':')
  const duration = periodLabel(window, period === 'primary', t)
  if (window.bucketName === undefined) return duration
  const bucket = window.bucketName ?? t('accountAdditionalBucket', { number: index })
  return t('accountBucketWindow', { bucket, duration })
}

/** The Host returns decimal strings so a large fixed balance retains its precision. */
function creditBalance(credits: AcpAccountUsageView['credits'], t: AcpTranslate, locale: string): string | null {
  if (credits === null) return null
  if (typeof credits !== 'string')
    return t(credits.kind === 'unlimited' ? 'accountCreditsUnlimited' : 'accountCreditsAvailable')
  const format = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 })
  if (Number(credits) > 0 && Number(credits) < 0.01) return `<${format.format(0.01)}`
  return format.format(credits as Intl.StringNumericLiteral)
}

function quotaAmount(window: UsageWindow, locale: string) {
  if (window.remainingPercent === null) return new Intl.NumberFormat(locale).format(window.remainingCount)
  const percent = new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 })
  if (window.remainingPercent > 0 && window.remainingPercent < 0.1) return '<' + percent.format(0.001)
  return percent.format(window.remainingPercent / 100)
}

export function accountUsageSummary(view: AcpAccountUsageView, t: AcpTranslate, locale: string) {
  return {
    plan: view.plan,
    credits:
      view.provider === 'devin' && typeof view.credits === 'string'
        ? new Intl.NumberFormat(locale, { minimumFractionDigits: 2, maximumFractionDigits: 6 }).format(
            view.credits as Intl.StringNumericLiteral,
          )
        : creditBalance(view.credits, t, locale),
    windows: view.windows.map((window) => ({
      key: window.key,
      label:
        view.source === 'acp'
          ? window.key + ' · ' + periodLabel(window, true, t)
          : quotaLabel(window, view.provider, t),
      value: window.remainingPercent,
      remaining: t('accountRemaining', { amount: quotaAmount(window, locale) }),
      reset: window.resetsAt === null ? null : t('accountResets', { time: localTime(window.resetsAt, locale) }),
    })),
  }
}

export function accountTitle(provider: AcpAccountProvider | undefined, t: AcpTranslate) {
  return t(provider === undefined ? 'accountGuideTitle' : provider === 'opencode' ? 'accountGoTitle' : 'accountTitle')
}

export function accountNotice(view: AcpAccountUsageView, t: AcpTranslate): string | null {
  if (view.source === 'acp') return view.status === 'signin-required' ? t('accountPeerSignIn') : null
  if (view.stale) return t('accountStale')
  switch (view.reason) {
    case 'local-only':
      return t('accountLocalOnly')
    case 'api-key':
      return null // The Google AI Studio link carries the instruction.
    case 'codex-api-key':
      return t('accountCodexApiKey')
    case 'location':
      return t('accountLocation')
    case 'ineligible':
      return t('accountIneligible')
    case 'cli-upgrade':
      return t('accountUpgrade')
    case 'window-expired':
      return t('accountElapsed')
    case 'quota-failed':
      return t('accountQuotaFailed')
    case 'quota-not-reported':
      if (view.provider === 'opencode') return t(view.windows.length ? 'accountGoPartial' : 'accountGoMissing')
      if (view.provider === 'claude') return t('accountClaudeMissing')
      return t('accountNoQuota')
  }
  if (view.status === 'unsupported') return t('accountNotProvided')
  if (view.status === 'signin-required') return t('accountSignIn')
  if (view.status === 'unavailable') return t('accountUnavailable')
  if (view.provider === 'devin') {
    const pro = /^(?:Devin )?Pro$/i.test(view.plan ?? '')
    if (hasDevinQuota(view)) {
      if (pro && ![1440, 10080].every((minutes) => view.windows.some((window) => window.minutes === minutes)))
        return t('accountDevinPartial')
      return null
    }
    return t(pro ? 'accountDevinPro' : 'accountDevinPlan')
  }
  if (view.windows.length > 0 || view.credits != null) return null
  if (view.plan === null) return t('accountPlanNotReported')
  return t('accountNoQuota')
}

function hasDevinQuota(view: AcpAccountUsageView | null) {
  return view?.provider === 'devin' && (view.windows.length > 0 || view.credits !== null)
}

function website(url: string, label: string) {
  return h(
    'a',
    { key: url, href: url, target: '_blank', rel: 'noopener noreferrer', className: css.guideLink },
    label,
    h(IconRightUpOutlineMedium, { size: 14, className: styles.external }),
  )
}

function accountWebsite(view: AcpAccountUsageView | null, t: AcpTranslate) {
  if (!view || view.source === 'acp' || view.status === 'unsupported') return null
  if (view.provider === 'devin') return website('https://app.devin.ai/settings/usage', t('accountDevinUsage'))
  if (view.reason === 'api-key') return website('https://aistudio.google.com/usage', t('accountApiKeyUsage'))
  return null
}

const guideLabels = {
  cn: 'accountWebsiteChina',
  intl: 'accountWebsiteInternational',
  provider: 'accountWebsite',
  'opencode-billing': 'accountOpenCodeBilling',
  'opencode-providers': 'accountOpenCodeProviders',
} as const

interface AccountUsageProps {
  id: string
  provider: AcpAccountProvider | undefined
  read?: AcpSectionWire['accountUsage'] | undefined
  links?: ReturnType<typeof accountUsageLinks>
  locale?: string | undefined
  t: AcpTranslate
}

function AccountDetails({
  query,
  locale = 'en',
  t,
}: Pick<AccountUsageProps, 'locale' | 't'> & {
  query: AccountResult
}) {
  const { view = null, phase } = query
  const updating = phase === 'reading'
  const usage = view ? accountUsageSummary(view, t, locale) : null
  const notice = updating
    ? t(view ? 'accountUpdating' : 'accountReading')
    : phase === 'expired'
      ? t('accountExpired')
      : view
        ? accountNotice(view, t)
        : t('accountUnavailable')
  const checkedAt = view?.checkedAt
  return h(
    Fragment,
    null,
    usage && (usage.plan || usage.credits)
      ? h(
          'dl',
          { className: css.accountFacts },
          usage.plan ? h('div', null, h('dt', null, t('accountPlan')), h('dd', null, usage.plan)) : null,
          usage.credits
            ? h(
                'div',
                null,
                h('dt', null, t(view?.provider === 'devin' ? 'accountOnDemand' : 'accountCredits')),
                h('dd', null, usage.credits),
              )
            : null,
        )
      : null,
    usage?.windows.length
      ? h(
          'ul',
          { className: css.quotaWindows },
          usage.windows.map(({ key, label, value, remaining, reset }) =>
            h(
              'li',
              { key },
              h('div', { className: css.quotaHeading }, h('span', null, label), h('span', null, remaining)),
              value !== null
                ? h('progress', { max: 100, value, 'aria-label': label, 'aria-valuetext': remaining })
                : null,
              reset ? h('span', { className: css.hint }, reset) : null,
            ),
          ),
        )
      : null,
    view?.windows.length
      ? view.windows.some((window) => window.scope === 'seat')
        ? h('span', { className: css.hint }, t('accountSeatHint'))
        : /\b(?:enterprise|business|teams?|edu)\b/i.test(view.plan ?? '')
          ? h('span', { className: css.hint }, t('accountSharedHint'))
          : null
      : null,
    notice && h('span', { role: 'status', className: styles.notice, 'data-updating': updating || undefined }, notice),
    accountWebsite(view, t),
    checkedAt != null &&
      h(
        'div',
        { className: styles.footer },
        h(
          'span',
          { className: css.hint },
          t(
            view?.source === 'acp'
              ? 'accountPeerSource'
              : hasDevinQuota(view)
                ? 'accountDevinSource'
                : view?.provider === 'opencode'
                  ? 'accountGoSource'
                  : 'accountLocalSource',
          ),
          ' · ',
          h(
            'time',
            { dateTime: new Date(checkedAt).toISOString() },
            t(view?.status === 'ready' || view?.stale || view?.windows.length ? 'accountAsOf' : 'accountChecked', {
              time: localTime(checkedAt, locale),
            }),
          ),
        ),
      ),
  )
}

export function AccountUsageContent(props: AccountUsageProps & { query: AccountResult }) {
  const { id, provider, read, links, t, query } = props
  return h(
    'div',
    {
      role: 'group',
      tabIndex: -1,
      'aria-label': query.view?.source === 'acp' ? t('accountTitle') : accountTitle(provider, t),
      className: css.accountRow,
      'data-dsh-acp-account-details': id,
    },
    read &&
      h(AccountDetails, {
        t,
        locale: props.locale,
        query,
      }),
    !read && h('span', { className: styles.notice }, t('accountGuideOnly')),
    links?.map(({ url, site }) => website(url, t(guideLabels[site]))),
  )
}
