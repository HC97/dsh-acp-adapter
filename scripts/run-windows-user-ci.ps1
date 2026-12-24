# CI bootstrap only. All package commands run in the unprivileged child account.
$ErrorActionPreference = 'Stop'
$auditUser = 'dsh-acp-ci'
$auditRoot = Join-Path $env:RUNNER_TEMP ('dsh-acp-user-' + [guid]::NewGuid().ToString('N'))
$workspace = (Get-Location).Path
$developerKey = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\AppModelUnlock'
$developerProperty = 'AllowDevelopmentWithoutDevLicense'
$previousDeveloperMode = Get-ItemPropertyValue -Path $developerKey -Name $developerProperty -ErrorAction SilentlyContinue
$createdAuditRoot = $false
$createdUser = $false
$createdProfileSid = $null
$child = $null
$grantedWorkspace = $false
$primaryFailure = $null
$cleanupFailures = [System.Collections.Generic.List[string]]::new()
function Invoke-AuditCleanup([string]$Operation, [scriptblock]$Action) {
  try {
    & $Action
    Write-Host "Audit cleanup ${Operation}: succeeded"
  } catch {
    $cleanupFailures.Add("${Operation}: $($_.Exception.Message)")
    Write-Warning "Audit cleanup ${Operation}: failed: $($_.Exception.Message)"
  }
}
try {
  New-Item -ItemType Directory -Path $auditRoot | Out-Null
  $createdAuditRoot = $true
  # Include npm so the ordinary user can install its own pinned pnpm without
  # relying on an administrator's package-manager installation or cache.
  Copy-Item (Split-Path (Get-Command node).Source) (Join-Path $auditRoot 'node') -Recurse
  $auditPassword = ConvertTo-SecureString ('Aa1!' + [guid]::NewGuid().ToString('N')) -AsPlainText -Force
  $account = New-LocalUser -Name $auditUser -Password $auditPassword -AccountNeverExpires -PasswordNeverExpires
  $createdUser = $true
  # Start-Process loads a profile for every mode, including credential-free checks.
  $sid = $account.SID.Value
  if (!$sid -or (Get-CimInstance -ClassName Win32_UserProfile -Filter "SID='$sid'")) {
    throw 'CI requires a fresh ordinary-user profile'
  }
  $createdProfileSid = $sid
  $usersGroup = Get-LocalGroup -SID 'S-1-5-32-545'
  if (!(Get-LocalGroupMember -Group $usersGroup | Where-Object { $_.SID -eq $account.SID })) {
    Add-LocalGroupMember -Group $usersGroup -Member $account
  }
  if (Get-LocalGroupMember -Group (Get-LocalGroup -SID 'S-1-5-32-544') | Where-Object { $_.SID -eq $account.SID }) { throw 'CI account must not be an administrator' }
  # One inheritable ACE covers existing and newly created children. Explicitly
  # stamping every descendant would require traversing pnpm's long paths again
  # at cleanup, including paths that did not exist when access was granted.
  & icacls $auditRoot /grant ('*' + $account.SID.Value + ':(OI)(CI)M') /Q | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'Failed to grant toolchain directory access' }
  # Revoke even when a grant fails after partially applying its change.
  $grantedWorkspace = $true
  & icacls $workspace /grant ('*' + $account.SID.Value + ':(OI)(CI)M') /Q | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'Failed to grant workspace access' }
  if (!(Test-Path $developerKey)) { New-Item -Path $developerKey -Force | Out-Null }
  New-ItemProperty -Path $developerKey -Name $developerProperty -Value 0 -PropertyType DWord -Force | Out-Null
  $credentials = [pscredential]::new(($env:COMPUTERNAME + '\' + $auditUser), $auditPassword)
  $stdout = Join-Path $auditRoot 'stdout.log'
  $stderr = Join-Path $auditRoot 'stderr.log'
  $arguments = '-NoLogo -NoProfile -NonInteractive -File "' + (Join-Path $workspace 'scripts/windows-user-ci.ps1') + '" -AuditRoot "' + $auditRoot + '"'
  $child = Start-Process -FilePath (Get-Command pwsh).Source -ArgumentList $arguments -WorkingDirectory $workspace -Credential $credentials -LoadUserProfile -RedirectStandardOutput $stdout -RedirectStandardError $stderr -PassThru
  $timeoutMs = 30 * 60000
  if (!$child.WaitForExit($timeoutMs)) { throw 'Ordinary-user CI timed out' }
  $child.WaitForExit()
  Write-Host "Ordinary-user CI exit code: $($child.ExitCode)"
  Get-Content $stdout
  Get-Content $stderr
  $summary = Join-Path $auditRoot 'summary.md'
  if ($env:GITHUB_STEP_SUMMARY -and (Test-Path $summary)) {
    Get-Content -Raw $summary | Add-Content -Path $env:GITHUB_STEP_SUMMARY
  }
  if ($child.ExitCode -ne 0) { throw "Ordinary-user CI failed: $($child.ExitCode)" }
} catch {
  $primaryFailure = $_
} finally {
  if ($child) {
    Invoke-AuditCleanup 'ordinary-user process' {
      try {
        if (!$child.HasExited) {
          $child.Kill($true)
          if (!$child.WaitForExit(10000)) { throw 'Ordinary-user process did not exit' }
        }
      } finally {
        $child.Dispose()
      }
    }
  }
  Invoke-AuditCleanup 'developer mode' {
    if ($null -eq $previousDeveloperMode) {
      if (Get-ItemProperty -Path $developerKey -Name $developerProperty -ErrorAction SilentlyContinue) {
        Remove-ItemProperty -Path $developerKey -Name $developerProperty
      }
    } else {
      Set-ItemProperty -Path $developerKey -Name $developerProperty -Value $previousDeveloperMode
    }
  }
  if ($grantedWorkspace) {
    Invoke-AuditCleanup 'workspace access' {
      & icacls $workspace /remove:g ('*' + $account.SID.Value) /Q | Out-Null
      if ($LASTEXITCODE -ne 0) { throw "Failed to revoke workspace access: icacls exit $LASTEXITCODE" }
      $remaining = (Get-Acl -LiteralPath $workspace).Access | Where-Object {
        $_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value -eq $account.SID.Value
      }
      if ($remaining) { throw 'Audit account still has a workspace access entry after revocation' }
    }
  }
  if ($createdUser -and $createdProfileSid) {
    # The CLI can resolve Known Folders even after its parent is killed. Remove only the profile created by this run.
    Invoke-AuditCleanup 'ordinary-user profile' {
      $filter = "SID='$createdProfileSid'"
      $deadline = [DateTime]::UtcNow.AddSeconds(30)
      do {
        $ownedProfile = Get-CimInstance -ClassName Win32_UserProfile -Filter $filter
        if (!$ownedProfile) { break }
        if ($ownedProfile.SID -ne $createdProfileSid -or $ownedProfile.Special) { throw 'Unexpected CI profile owner' }
        if (!$ownedProfile.Loaded) {
          $profileDirectory = $ownedProfile.LocalPath
          Remove-CimInstance -InputObject $ownedProfile
          if ((Get-CimInstance -ClassName Win32_UserProfile -Filter $filter) -or (Test-Path -LiteralPath $profileDirectory)) { throw 'CI profile still exists' }
          break
        }
        if ([DateTime]::UtcNow -ge $deadline) { throw "CI profile still loaded (references: $($ownedProfile.refCount))" }
        Start-Sleep -Milliseconds 500
      } while ($true)
    }
  }
  if ($createdUser) { Invoke-AuditCleanup 'ordinary-user account' { Remove-LocalUser -SID $account.SID } }
  if ($createdAuditRoot) {
    Invoke-AuditCleanup 'audit directory' {
      # Wait for outstanding handles without masking permission or directory errors.
      # The runner's Node lives outside the directory being removed.
      node -e "require('node:fs/promises').rm(process.argv[1], { recursive: true, force: true, maxRetries: 12, retryDelay: 300 }).catch(e => { console.error(e.code, e.syscall); process.exitCode = 1 })" $auditRoot
      if ($LASTEXITCODE -ne 0 -or (Test-Path -LiteralPath $auditRoot)) { throw 'Could not remove the audit directory' }
    }
  }
}
if ($null -ne $primaryFailure) { throw $primaryFailure }
if ($cleanupFailures.Count -gt 0) { throw ('Audit cleanup failed: ' + ($cleanupFailures -join '; ')) }
