param(
  [Parameter(Mandatory = $true)][string]$PayloadPath
)
# Shows or removes one Windows toast. The payload is written by the Host as UTF-8
# JSON so this file never has to carry localized text; it stays ASCII-only for
# Windows PowerShell 5.1, which reads BOM-less scripts as ANSI.
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'toast-xml.ps1')
$payload = $null
try {
  $payload = Get-Content -Raw -Encoding UTF8 -Path $PayloadPath | ConvertFrom-Json
} catch {
  exit 1
}
$spoolDir = Split-Path -Parent $PayloadPath

function Write-Failure([string]$message) {
  try {
    $safe = $message -replace '\\', '\\\\' -replace '"', '\"' -replace "`r", ' ' -replace "`n", ' '
    $file = Join-Path $spoolDir ('toast-error-' + [string]$payload.tag + '.json')
    [System.IO.File]::WriteAllText($file, '{"ok":false,"error":"' + $safe + '"}', (New-Object System.Text.UTF8Encoding($false)))
  } catch {
    # Nothing else can be reported without a writable spool directory.
  }
}

try {
  [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
  if ([string]$payload.mode -eq 'remove') {
    try {
      [Windows.UI.Notifications.ToastNotificationManager]::History.Remove(
        [string]$payload.tag, [string]$payload.group, [string]$payload.aumid
      ) | Out-Null
    } catch {
      # A toast that is already gone is not an error.
    }
    Remove-Item -Force -ErrorAction SilentlyContinue $PayloadPath
    exit 0
  }
  [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null
  $xml = New-DshToastXml -Payload $payload
  $document = New-Object Windows.Data.Xml.Dom.XmlDocument
  $document.LoadXml($xml)
  $toast = New-Object Windows.UI.Notifications.ToastNotification $document
  $toast.Tag = [string]$payload.tag
  $toast.Group = [string]$payload.group
  $notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier([string]$payload.aumid)
  $notifier.Show($toast)
  Remove-Item -Force -ErrorAction SilentlyContinue $PayloadPath
  exit 0
} catch {
  Write-Failure $_.Exception.Message
  Remove-Item -Force -ErrorAction SilentlyContinue $PayloadPath
  exit 1
}
