#Requires -Version 7.0
[CmdletBinding()]
param(
  [string]$OutputDirectory = (Join-Path ([Environment]::GetFolderPath('MyDocuments')) 'LotteryDataCenter-recovery')
)

$ErrorActionPreference = 'Stop'

if (-not $IsWindows) { throw '此工具只允许在 Windows PowerShell 7 上运行。' }

function Stop-Recovery([string]$Code, [string]$Hint) {
  throw ($Code + '：' + $Hint + '（原始子进程错误未输出。）')
}

$projectRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$outputRoot = [IO.Path]::GetFullPath($OutputDirectory)
$projectPrefix = $projectRoot.TrimEnd([IO.Path]::DirectorySeparatorChar) + [IO.Path]::DirectorySeparatorChar
if ($outputRoot.Equals($projectRoot, [StringComparison]::OrdinalIgnoreCase) -or
    $outputRoot.StartsWith($projectPrefix, [StringComparison]::OrdinalIgnoreCase)) {
  throw '恢复包必须保存到项目目录之外。'
}

$helper = Join-Path $projectRoot 'scripts/preview-admin-recovery.mjs'
$securePassword = $null
$repeat = $null
try {
  $securePassword = Read-Host '输入预览管理员密码（至少 15 个字符）' -AsSecureString
  $repeat = Read-Host '再次输入预览管理员密码' -AsSecureString
} catch {
  Stop-Recovery 'RECOVERY_INPUT_FAILED' '隐藏密码输入失败，请在 Windows PowerShell 7 终端中重试。'
}
$passwordPointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($securePassword)
$repeatPointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($repeat)
$plainPassword = $null
$repeatPassword = $null
$process = $null
$material = $null

try {
  $plainPassword = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($passwordPointer)
  $repeatPassword = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($repeatPointer)
  if ($plainPassword -cne $repeatPassword) { Stop-Recovery 'RECOVERY_PASSWORD_MISMATCH' '两次输入的密码不一致。' }

  try { $node = (Get-Command node -ErrorAction Stop).Source }
  catch { Stop-Recovery 'RECOVERY_NODE_NOT_FOUND' '找不到 Node.js 可执行文件。' }
  $startInfo = [Diagnostics.ProcessStartInfo]::new()
  $startInfo.FileName = $node
  [void]$startInfo.ArgumentList.Add($helper)
  [void]$startInfo.ArgumentList.Add('generate')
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
  try {
    if (-not $process.Start()) { Stop-Recovery 'RECOVERY_NODE_START_FAILED' 'Node.js 子进程未启动。' }
  } catch {
    if ($_.Exception.Message -match '^RECOVERY_') { throw }
    Stop-Recovery 'RECOVERY_NODE_START_FAILED' 'Node.js 子进程未启动。'
  }
  try {
    $process.StandardInput.WriteLine($plainPassword)
    $process.StandardInput.Close()
  } catch {
    Stop-Recovery 'RECOVERY_STDIN_WRITE_FAILED' '密码未能安全传递给 Node.js 子进程。'
  }
  $json = $process.StandardOutput.ReadToEnd()
  $errorText = $process.StandardError.ReadToEnd()
  $process.WaitForExit()
  if ($process.ExitCode -ne 0) {
    if ($errorText -match 'ERR_MODULE_NOT_FOUND|ERR_UNSUPPORTED_DIR_IMPORT|Cannot find module') {
      Stop-Recovery 'RECOVERY_NODE_IMPORT_FAILED' 'Node.js 无法加载恢复算法模块，请确认项目依赖和 Node.js 版本。'
    }
    if ($errorText -match 'crypto|subtle|getRandomValues') {
      Stop-Recovery 'RECOVERY_NODE_CRYPTO_FAILED' 'Node.js 加密运行时初始化失败。'
    }
    Stop-Recovery 'RECOVERY_NODE_RUNTIME_FAILED' 'Node.js 子进程未生成恢复材料。'
  }
  try { $material = $json | ConvertFrom-Json }
  catch { Stop-Recovery 'RECOVERY_NODE_OUTPUT_INVALID' 'Node.js 输出格式无效。' }
  if ($material.pepper -notmatch '^[0-9a-f]{64}$' -or
      $material.salt -notmatch '^[0-9a-f]{32}$' -or
      $material.passwordHash -notmatch '^[0-9a-f]{64}$') {
    Stop-Recovery 'RECOVERY_MATERIAL_INVALID' '恢复材料格式校验失败。'
  }

  try { New-Item -ItemType Directory -Path $outputRoot -Force | Out-Null }
  catch { Stop-Recovery 'RECOVERY_OUTPUT_DIRECTORY_FAILED' '恢复材料目录无法创建或访问。' }
  $fileName = 'preview-admin-recovery-' + (Get-Date).ToUniversalTime().ToString('yyyyMMdd-HHmmss-fff') + '-' + ([Guid]::NewGuid().ToString('N').Substring(0, 12)) + '.dpapi'
  $outputPath = Join-Path $outputRoot $fileName
  $bundle = [ordered]@{
    schema = 'lottery-data-center.preview-admin-recovery.v1'
    worker = 'lottery-data-center-preview'
    database = 'lottery-data-admin-cpu-preview'
    databaseId = 'd648ac78-5e57-44b8-9e08-d275d9a58104'
    username = 'cpu-preview-admin'
    createdAt = (Get-Date).ToUniversalTime().ToString('o')
    pepper = $material.pepper
    salt = $material.salt
    passwordHash = $material.passwordHash
  }
  $plainBundle = $bundle | ConvertTo-Json -Compress
  try {
    $encrypted = ConvertTo-SecureString -String $plainBundle -AsPlainText -Force | ConvertFrom-SecureString
    $utf8 = [Text.UTF8Encoding]::new($false)
    $bytes = $utf8.GetBytes($encrypted + [Environment]::NewLine)
    $stream = [IO.File]::Open($outputPath, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
    try { $stream.Write($bytes, 0, $bytes.Length) } finally { $stream.Dispose() }
  } catch {
    if ($outputPath -and (Test-Path -LiteralPath $outputPath)) {
      Remove-Item -LiteralPath $outputPath -Force -ErrorAction SilentlyContinue
    }
    Stop-Recovery 'RECOVERY_DPAPI_OR_WRITE_FAILED' 'DPAPI 加密或恢复包写入失败。'
  }
  Write-Output '已生成 Windows 当前用户 DPAPI 加密恢复包。'
  Write-Output ('文件：' + $outputPath)
  Write-Output '本轮未执行远程 D1 写入、Secret 写入或 Worker 部署。'
} finally {
  if ($process) { $process.Dispose() }
  if ($passwordPointer -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($passwordPointer) }
  if ($repeatPointer -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($repeatPointer) }
  $securePassword = $null
  $repeat = $null
  $plainPassword = $null
  $repeatPassword = $null
  $material = $null
  $plainBundle = $null
  $bundle = $null
  $bytes = $null
  $encrypted = $null
  $utf8NoBom = $null
  $json = $null
  $errorText = $null
}
