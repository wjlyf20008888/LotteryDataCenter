#Requires -Version 7.0
[CmdletBinding()]
param(
  [string]$RecoveryPath = (Join-Path ([Environment]::GetFolderPath('MyDocuments')) 'LotteryDataCenter-recovery\preview-admin-recovery-20261205-082854-856-c3a1c01a7276.dpapi')
)

$ErrorActionPreference = 'Stop'

function No-Match {
  Write-Output 'NO_MATCH'
  exit 1
}

if (-not $IsWindows) { No-Match }

$securePassword = $null
$repeatPassword = $null
$passwordPointer = [IntPtr]::Zero
$repeatPointer = [IntPtr]::Zero
$plainPassword = $null
$repeatPlainPassword = $null
$bundle = $null
$process = $null

try {
  if (-not (Test-Path -LiteralPath $RecoveryPath -PathType Leaf)) { No-Match }
  $encrypted = (Get-Content -LiteralPath $RecoveryPath -Raw).Trim()
  $bundleSecure = ConvertTo-SecureString -String $encrypted
  $bundlePointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($bundleSecure)
  try {
    $bundlePlain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bundlePointer)
    $bundle = $bundlePlain | ConvertFrom-Json
  } finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bundlePointer)
    $bundlePlain = $null
  }
  if ($bundle.worker -ne 'lottery-data-center-preview' -or
      $bundle.databaseId -ne 'd648ac78-5e57-44b8-9e08-d275d9a58104' -or
      $bundle.username -ne 'cpu-preview-admin' -or
      $bundle.pepper -notmatch '^[0-9a-f]{64}$' -or
      $bundle.salt -notmatch '^[0-9a-f]{32}$' -or
      $bundle.passwordHash -notmatch '^[0-9a-f]{64}$') { No-Match }

  $securePassword = Read-Host '输入恢复包生成时使用的管理员密码' -AsSecureString
  $repeatPassword = Read-Host '再次输入管理员密码' -AsSecureString
  $passwordPointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($securePassword)
  $repeatPointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($repeatPassword)
  $plainPassword = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($passwordPointer)
  $repeatPlainPassword = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($repeatPointer)
  if ($plainPassword -cne $repeatPlainPassword) { No-Match }

  $node = (Get-Command node -ErrorAction Stop).Source
  $helper = Join-Path $PSScriptRoot 'verify-preview-admin-recovery.mjs'
  $startInfo = [Diagnostics.ProcessStartInfo]::new()
  $startInfo.FileName = $node
  [void]$startInfo.ArgumentList.Add($helper)
  $startInfo.RedirectStandardInput = $true
  $startInfo.RedirectStandardOutput = $true
  $startInfo.RedirectStandardError = $true
  $utf8NoBom = [Text.UTF8Encoding]::new($false)
  $startInfo.StandardInputEncoding = $utf8NoBom
  $startInfo.StandardOutputEncoding = $utf8NoBom
  $startInfo.StandardErrorEncoding = $utf8NoBom
  $startInfo.UseShellExecute = $false
  $process = [Diagnostics.Process]::new()
  $process.StartInfo = $startInfo
  if (-not $process.Start()) { No-Match }
  $payload = @{ password = $plainPassword; pepper = $bundle.pepper; salt = $bundle.salt; passwordHash = $bundle.passwordHash } | ConvertTo-Json -Compress
  $process.StandardInput.WriteLine($payload)
  $process.StandardInput.Close()
  $result = $process.StandardOutput.ReadToEnd().Trim()
  [void]$process.StandardError.ReadToEnd()
  $process.WaitForExit()
  if ($process.ExitCode -eq 0 -and $result -eq 'MATCH') { Write-Output 'MATCH'; exit 0 }
  No-Match
} catch {
  No-Match
} finally {
  if ($process) { $process.Dispose() }
  if ($passwordPointer -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($passwordPointer) }
  if ($repeatPointer -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($repeatPointer) }
  $securePassword = $null
  $repeatPassword = $null
  $plainPassword = $null
  $repeatPlainPassword = $null
  $bundle = $null
  $payload = $null
}
