param(
  [Parameter(Mandatory = $true)][string]$PayloadPath
)
# Removes the toast identity, notification settings, and action protocol this
# plugin registered, clears its Action Center entries, and drops transient spool
# files. Persistent user configuration (settings.json: the switch state and the
# notification templates) is deliberately kept so the plugin resumes where the
# user left it after a restart.
$ErrorActionPreference = 'Continue'
$payload = $null
try {
  $payload = Get-Content -Raw -Encoding UTF8 -Path $PayloadPath | ConvertFrom-Json
} catch {
  exit 1
}
$aumid = [string]$payload.aumid
$protocol = [string]$payload.protocol
$spoolDir = [string]$payload.spoolDir
try { Remove-Item -Path ('HKCU:\Software\Classes\' + $protocol) -Recurse -Force -ErrorAction SilentlyContinue } catch { }
try { Remove-Item -Path ('HKCU:\Software\Classes\AppUserModelId\' + $aumid) -Recurse -Force -ErrorAction SilentlyContinue } catch { }
try { Remove-Item -Path ('HKCU:\Software\Microsoft\Windows\CurrentVersion\PushNotifications\Backup\' + $aumid) -Recurse -Force -ErrorAction SilentlyContinue } catch { }
try {
  [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
  [Windows.UI.Notifications.ToastNotificationManager]::History.Clear($aumid) | Out-Null
} catch {
  # The notification platform may already be shutting down with the app.
}
try {
  $transient = @('payload-*.json', 'cleanup-*.json', 'remove-*.json', 'setup-*.json', 'ack-*.json', 'toast-error-*.json', 'probe-*')
  foreach ($pattern in $transient) {
    Get-ChildItem -Path $spoolDir -Filter $pattern -File -ErrorAction SilentlyContinue |
      Remove-Item -Force -ErrorAction SilentlyContinue
  }
  $setupError = Join-Path $spoolDir 'setup-error.json'
  if (Test-Path -LiteralPath $setupError) { Remove-Item -Force -ErrorAction SilentlyContinue $setupError }
} catch { }
Remove-Item -Force -ErrorAction SilentlyContinue $PayloadPath
exit 0
