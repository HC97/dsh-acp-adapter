import { describe, expect, it } from 'vitest'
import { accountUsageProvider } from '../../../src/contract/account-usage.ts'

describe('manual account usage guides', () => {
  it('recognizes the Windows Antigravity executable in the browser and on its local Host', () => {
    const config = { args: ['acp', '--stdio'] }
    for (const command of [
      'agy.exe',
      'C:\\Program Files\\谷歌\\AGY.EXE',
      '\\\\host\\tools\\agy.exe',
      '//host/tools/agy.exe',
    ]) {
      expect(accountUsageProvider('custom', { ...config, command })).toBe('antigravity')
      expect(accountUsageProvider('custom', { ...config, command }, 'win32')).toBe('antigravity')
    }
    for (const command of ['agy.cmd', '.\\agy.exe', 'C:agy.exe', 'proxy-agy.exe'])
      expect(accountUsageProvider('custom', { ...config, command }, 'win32')).toBeUndefined()
    expect(accountUsageProvider('custom', { ...config, command: '/opt/agy.exe' }, 'linux')).toBeUndefined()
    expect(
      accountUsageProvider('custom', { ...config, command: 'agy.exe', args: ['acp', '--login'] }, 'win32'),
    ).toBeUndefined()
  })
})
