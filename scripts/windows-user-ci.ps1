param([Parameter(Mandatory=$true)][string]$AuditRoot)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = [Security.Principal.WindowsPrincipal]::new($identity)
if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Package CI must not run as administrator' }
. (Join-Path $PSScriptRoot 'windows-ci-job.ps1')
Write-Output "Ordinary-user CI: $($identity.Name)"
$env:USERPROFILE = [Environment]::GetFolderPath('UserProfile')
$env:HOME = $env:USERPROFILE
$env:APPDATA = [Environment]::GetFolderPath('ApplicationData')
$env:LOCALAPPDATA = [Environment]::GetFolderPath('LocalApplicationData')
$env:TEMP = Join-Path $AuditRoot 'tmp'
$env:TMP = $env:TEMP
$env:NPM_CONFIG_CACHE = Join-Path $AuditRoot 'npm-cache'
$env:NPM_CONFIG_USERCONFIG = Join-Path $AuditRoot '.npmrc'
$env:PNPM_HOME = Join-Path $AuditRoot 'pnpm-home'
# Report locally; the bootstrap account forwards it to the runner-owned summary.
$env:GITHUB_STEP_SUMMARY = Join-Path $AuditRoot 'summary.md'
$failedChecks = [Collections.Generic.List[string]]::new()
function Invoke-PackageCheck([string]$Name, [scriptblock]$Check) {
  $result = 'passed'
  try { & $Check } catch {
    $failedChecks.Add($Name)
    $result = 'failed'
    Write-Warning "$Name failed. $($_.Exception.Message)"
  }
  Add-Content -LiteralPath $env:GITHUB_STEP_SUMMARY -Value "- $Name — $result"
}
$manager = Join-Path $AuditRoot 'package-manager'
$env:PATH = (Join-Path $AuditRoot 'node') + ';' + (Join-Path $manager 'node_modules\.bin') + ';' + $env:PATH
New-Item -ItemType Directory -Force $env:TEMP, $env:PNPM_HOME | Out-Null
Set-Content -Path $env:NPM_CONFIG_USERCONFIG -Value ''
git config --global --add safe.directory (Get-Location).Path
try {
npm install --prefix $manager --ignore-scripts --no-audit --no-fund pnpm@10.34.9
# Keep TypeScript declaration paths under node_modules. A Windows hardlink can
# resolve to its extensionless content-store path during Typert analysis.
pnpm install --frozen-lockfile --package-import-method=copy --store-dir (Join-Path $AuditRoot 'pnpm-store')
pnpm build
Invoke-PackageCheck 'Type checks and Vitest' { pnpm ci:published-checks }
  $packed = @(npm pack --ignore-scripts --json | Out-String | ConvertFrom-Json)
  if ($packed.Count -ne 1) { throw 'Expected one packed adapter' }
  # The .4.2 and .4.3 releases have identical runtime dependencies. Keep them
  # separate from the candidate's Host, including the baseline pnpm version.
  $releasedProject = Join-Path $AuditRoot 'old'
  Invoke-PackageCheck 'Install the released Windows Host as an ordinary user' {
    $legacyManager = Join-Path $AuditRoot 'pnpm-old'
    New-Item -ItemType Directory -Path $releasedProject | Out-Null
    foreach ($file in 'package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml') {
      Copy-Item -LiteralPath (Join-Path '.local/upgrade-baseline' $file) -Destination $releasedProject
    }
    npm install --prefix $legacyManager --ignore-scripts --no-audit --no-fund pnpm@10.7.0
    $legacyPnpm = Join-Path $legacyManager 'node_modules/pnpm/bin/pnpm.cjs'
    Push-Location $releasedProject
    try {
      $manifest = Get-Content -Raw -LiteralPath 'package.json' | ConvertFrom-Json
      $managerVersion = (node $legacyPnpm --version | Out-String).Trim()
      if ($manifest.version -cne '0.2.3-alpha.4.2' -or $manifest.packageManager -cne "pnpm@$managerVersion") {
        throw 'Unexpected Windows baseline or pnpm version'
      }
      node $legacyPnpm install --frozen-lockfile --package-import-method=copy --store-dir (Join-Path $AuditRoot 'pnpm-store')
    } finally {
      Pop-Location
    }
  }
  Invoke-PackageCheck 'Compact and restore sidecar history across published plugin versions' {
    $baseline = @(npm pack --ignore-scripts --json --pack-destination $AuditRoot "@zaimokuza/dsh-acp-adapter@0.2.3-alpha.4.3" | Out-String | ConvertFrom-Json)
    if ($baseline.Count -ne 1) { throw 'Expected one released adapter for the sidecar upgrade test' }
    node scripts/verify-sidecar-upgrade.mjs (Join-Path $AuditRoot $baseline[0].filename) $packed[0].filename $releasedProject
  }
  Invoke-PackageCheck 'Upgrade and resume the original Windows session' {
    $previous = @(npm pack --ignore-scripts --json --pack-destination $AuditRoot "@zaimokuza/dsh-acp-adapter@0.2.3-alpha.4.2" | Out-String | ConvertFrom-Json)
    if ($previous.Count -ne 1) { throw 'Expected one released adapter for the Windows upgrade test' }
    node scripts/verify-session-upgrade.mjs --windows-state (Join-Path $AuditRoot $previous[0].filename) $packed[0].filename $releasedProject
  }
  Invoke-PackageCheck 'Official Windows Agent catalog launchers' { node scripts/check-windows-agent-catalog.mjs $AuditRoot }
  $script:verifiedSignedOutCli = $null
  Invoke-PackageCheck 'Official Windows Antigravity command' {
    $script:verifiedSignedOutCli = & "$PSScriptRoot/check-windows-agy.ps1" -AuditRoot $AuditRoot
  }
  Invoke-PackageCheck 'Packed DSH quota, official signed-out panel and desktop checks' {
    $env:DSH_E2E_BROWSER_CHANNEL = 'msedge'
    if (!$script:verifiedSignedOutCli) {
      node scripts/check-agy-account.mjs --tgz $packed[0].filename
      throw 'Fixture and desktop checks passed; official signed-out panel could not run without a verified CLI'
    }
    node scripts/check-agy-account.mjs --tgz $packed[0].filename --signed-out-cli $script:verifiedSignedOutCli
  }
  if ($failedChecks.Count) { throw "Failed Windows checks: $($failedChecks -join ', ')" }
} finally {
  # Browser and CLI scratch files can be accessible only to this account.
  # The parent separately checks removal of the entire per-run directory.
  $scratch = Join-Path $AuditRoot 'tmp'
  if ($identity.Name -like '*\dsh-acp-ci' -and (Split-Path -Leaf $AuditRoot) -match '^dsh-acp-user-[0-9a-f]{32}$' -and $scratch -eq $env:TEMP) {
    $env:TEMP = $AuditRoot
    $env:TMP = $AuditRoot
    node -e "require('node:fs/promises').rm(process.argv[1], { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }).catch(e => console.warn('Pending parent cleanup', e.code, e.syscall))" $scratch
  }
}
