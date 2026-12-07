#Requires -Version 7.0
param([string]$Username = 'admin')

$ErrorActionPreference = 'Stop'
$securePassword = Read-Host '输入本地管理员密码（至少 15 个字符）' -AsSecureString
$repeat = Read-Host '再次输入密码' -AsSecureString
$passwordPointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($securePassword)
$repeatPointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($repeat)
try {
    $password = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($passwordPointer)
    $confirmation = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($repeatPointer)
    if ($password -cne $confirmation) { throw '两次输入的密码不一致。' }
    $OutputEncoding = [Text.UTF8Encoding]::new($false)
    $password | node (Join-Path $PSScriptRoot 'admin-local.mjs') init $Username
    if ($LASTEXITCODE -ne 0) { throw '本地管理员初始化未完成。' }
} finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($passwordPointer)
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($repeatPointer)
    $password = $null
    $confirmation = $null
}
