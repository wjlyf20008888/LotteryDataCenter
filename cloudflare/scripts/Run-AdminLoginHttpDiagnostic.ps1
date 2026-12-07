#Requires -Version 7.0
[CmdletBinding()]
param(
  [string]$LocalUrl = 'http://127.0.0.1:8795',
  [string]$PreviewSimulationUrl = 'http://127.0.0.1:8796'
)

$ErrorActionPreference = 'Stop'

function Read-HiddenText([string]$Prompt) {
  $secure = Read-Host $Prompt -AsSecureString
  $pointer = [IntPtr]::Zero
  try {
    $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
    return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer)
  } finally {
    if ($pointer -ne [IntPtr]::Zero) {
      [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)
    }
    $secure = $null
  }
}

function New-DiagnosticClient() {
  $cookies = [Net.CookieContainer]::new()
  $handler = [Net.Http.HttpClientHandler]::new()
  $handler.AllowAutoRedirect = $false
  $handler.UseCookies = $true
  $handler.CookieContainer = $cookies
  $client = [Net.Http.HttpClient]::new($handler)
  return [pscustomobject]@{ Client = $client; Handler = $handler }
}

function Invoke-DiagnosticRequest(
  [Net.Http.HttpClient]$Client,
  [string]$Uri,
  [string]$Method = 'GET',
  [hashtable]$Headers = @{},
  [string]$Body = $null
) {
  $request = [Net.Http.HttpRequestMessage]::new([Net.Http.HttpMethod]::$Method, $Uri)
  try {
    foreach ($header in $Headers.GetEnumerator()) {
      if ($header.Key -ieq 'Referer') {
        $request.Headers.Referrer = [Uri]$header.Value
      } else {
        [void]$request.Headers.TryAddWithoutValidation($header.Key, [string]$header.Value)
      }
    }
    if ($null -ne $Body) {
      $request.Content = [Net.Http.StringContent]::new($Body, [Text.Encoding]::UTF8, 'application/x-www-form-urlencoded')
    }
    $response = $Client.SendAsync($request).GetAwaiter().GetResult()
    $content = $response.Content.ReadAsStringAsync().GetAwaiter().GetResult()
    $status = [int]$response.StatusCode
    $response.Dispose()
    return [pscustomobject]@{
      StatusCode = $status
      Content = [string]$content
      Headers = @{}
    }
  } catch {
    return [pscustomobject]@{ StatusCode = 0; Content = ''; Headers = @{} }
  } finally {
    $request.Dispose()
  }
}

function Get-Stage([int]$Status, [string]$Content) {
  if ($Status -eq 200) { return 'OK' }
  if ($Status -eq 303) { return 'SESSION_COOKIE_ISSUED' }
  if ($Status -eq 429) { return 'RATE_LIMITED' }
  if ($Status -eq 503) { return 'PEPPER_MISSING_OR_UNAVAILABLE' }
  if ($Status -eq 403 -and $Content.Contains('来源无效')) { return 'ORIGIN_REJECTED' }
  if ($Status -eq 403 -and ($Content.Contains('校验令牌') -or $Content.Contains('登录或校验'))) { return 'CSRF_REJECTED' }
  if ($Status -eq 401) { return 'PASSWORD_OR_ACCOUNT_MISMATCH' }
  if ($Status -eq 0) { return 'HTTP_REQUEST_FAILED' }
  return 'HTTP_' + $Status
}

function Encode-Form([hashtable]$Values) {
  return (($Values.GetEnumerator() | ForEach-Object {
    [Uri]::EscapeDataString([string]$_.Key) + '=' + [Uri]::EscapeDataString([string]$_.Value)
  }) -join '&')
}

function Invoke-LoginFlow([string]$Label, [string]$BaseUrl, [string]$Username, [string]$Password) {
  $session = New-DiagnosticClient
  $base = $BaseUrl.TrimEnd('/')
  try {
    $page = Invoke-DiagnosticRequest $session.Client ($base + '/admin/login')
    $pageStatus = [int]$page.StatusCode
    Write-Output ($Label + '_GET_LOGIN=' + $pageStatus + ' STAGE=' + (Get-Stage $pageStatus ([string]$page.Content)))
    if ($pageStatus -ne 200) { return }

    $csrfMatch = [regex]::Match([string]$page.Content, 'name="csrf" value="([a-f0-9]{64})"')
    if (-not $csrfMatch.Success) {
      Write-Output ($Label + '_CSRF_ISSUE=STAGE_CSRF_NOT_ISSUED')
      return
    }
    $csrf = $csrfMatch.Groups[1].Value
    $headers = @{ Origin = $base; Referer = $base + '/admin/login' }
    $body = Encode-Form @{ username = $Username; password = $Password; csrf = $csrf }
    $post = Invoke-DiagnosticRequest $session.Client ($base + '/admin/login') 'POST' $headers $body
    $postStatus = [int]$post.StatusCode
    Write-Output ($Label + '_POST_LOGIN=' + $postStatus + ' STAGE=' + (Get-Stage $postStatus ([string]$post.Content)))
    if ($postStatus -ne 303) { return }

    $identity = Invoke-DiagnosticRequest $session.Client ($base + '/api/admin/session')
    $identityStatus = [int]$identity.StatusCode
    Write-Output ($Label + '_SESSION=' + $identityStatus + ' STAGE=' + (Get-Stage $identityStatus ([string]$identity.Content)))
    if ($identityStatus -ne 200) { return }
    $identityJson = $identity.Content | ConvertFrom-Json

    $dashboard = Invoke-DiagnosticRequest $session.Client ($base + '/admin')
    Write-Output ($Label + '_ADMIN_PAGE=' + [int]$dashboard.StatusCode)

    $logoutBody = Encode-Form @{ csrf = [string]$identityJson.csrfToken }
    $logout = Invoke-DiagnosticRequest $session.Client ($base + '/admin/logout') 'POST' $headers $logoutBody
    Write-Output ($Label + '_LOGOUT=' + [int]$logout.StatusCode)

    $replay = Invoke-DiagnosticRequest $session.Client ($base + '/admin')
    Write-Output ($Label + '_AFTER_LOGOUT=' + [int]$replay.StatusCode)
    $replayApi = Invoke-DiagnosticRequest $session.Client ($base + '/api/admin/session')
    Write-Output ($Label + '_AFTER_LOGOUT_API=' + [int]$replayApi.StatusCode)
  } finally {
    $session.Client.Dispose()
    $session.Handler.Dispose()
    $session = $null
  }
}

function Invoke-WrongPassword([string]$Label, [string]$BaseUrl, [string]$Username, [string]$Password) {
  $session = New-DiagnosticClient
  $base = $BaseUrl.TrimEnd('/')
  try {
    $page = Invoke-DiagnosticRequest $session.Client ($base + '/admin/login')
    $csrfMatch = [regex]::Match([string]$page.Content, 'name="csrf" value="([a-f0-9]{64})"')
    if (-not $csrfMatch.Success) {
      Write-Output ($Label + '_WRONG_PASSWORD=NO_TEST_CSRF_NOT_ISSUED')
      return
    }
    $headers = @{ Origin = $base; Referer = $base + '/admin/login' }
    $body = Encode-Form @{ username = $Username; password = ($Password + 'x'); csrf = $csrfMatch.Groups[1].Value }
    $response = Invoke-DiagnosticRequest $session.Client ($base + '/admin/login') 'POST' $headers $body
    Write-Output ($Label + '_WRONG_PASSWORD=' + [int]$response.StatusCode + ' STAGE=' + (Get-Stage ([int]$response.StatusCode) ([string]$response.Content)))
  } finally {
    $session.Client.Dispose()
    $session.Handler.Dispose()
    $session = $null
  }
}

$localPassword = $null
$previewPassword = $null
try {
  $localPassword = Read-HiddenText '输入本地 admin 密码（隐藏）'
  $previewPassword = Read-HiddenText '输入本地预览模拟 cpu-preview-admin 密码（隐藏）'
  Invoke-LoginFlow 'LOCAL_ADMIN' $LocalUrl 'admin' $localPassword
  Invoke-WrongPassword 'LOCAL_ADMIN' $LocalUrl 'admin' $localPassword
  Invoke-LoginFlow 'PREVIEW_SIM' $PreviewSimulationUrl 'cpu-preview-admin' $previewPassword
  Invoke-WrongPassword 'PREVIEW_SIM' $PreviewSimulationUrl 'cpu-preview-admin' $previewPassword
} finally {
  $localPassword = $null
  $previewPassword = $null
}
