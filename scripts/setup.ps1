param(
  [Parameter(Mandatory = $true)][string]$PayloadPath
)
# Registers the per-user Windows toast identity (AppUserModelID), the action
# protocol that toast buttons activate, and the compiled click helper.
# Idempotent; the Host runs it once per plugin activation.
$ErrorActionPreference = 'Stop'
$payload = $null
try {
  $payload = Get-Content -Raw -Encoding UTF8 -Path $PayloadPath | ConvertFrom-Json
} catch {
  exit 1
}
$spoolDir = [string]$payload.spoolDir
$statusPath = Join-Path $spoolDir 'handler-status.json'

function Write-Status([string]$mode, [string]$detail) {
  try {
    New-Item -ItemType Directory -Force -Path $spoolDir | Out-Null
    $safe = $detail -replace '\\', '\\\\' -replace '"', '\"' -replace "`r", ' ' -replace "`n", ' '
    $json = '{"mode":"' + $mode + '","detail":"' + $safe + '"}'
    [System.IO.File]::WriteAllText($statusPath, $json, (New-Object System.Text.UTF8Encoding($false)))
  } catch {
    # Status is diagnostic only.
  }
}

try {
  $aumid = [string]$payload.aumid
  $protocol = [string]$payload.protocol
  New-Item -ItemType Directory -Force -Path $spoolDir | Out-Null

  # 1. Attribution icon: prefer the running app's own icon so the notification
  #    carries the DeepSeek Harness mark, falling back to the bundled bell.
  $iconUri = [string]$payload.iconUri
  $appIconPath = Join-Path $spoolDir 'app.ico'
  try {
    $exePath = [string]$payload.exePath
    if ($exePath -ne '' -and (Test-Path -LiteralPath $exePath)) {
      Add-Type -AssemblyName System.Drawing
      $icon = [System.Drawing.Icon]::ExtractAssociatedIcon($exePath)
      if ($icon -ne $null) {
        $stream = [System.IO.File]::Create($appIconPath)
        try { $icon.Save($stream) } finally { $stream.Close() }
        if ((Test-Path -LiteralPath $appIconPath) -and (Get-Item -LiteralPath $appIconPath).Length -gt 0) {
          $iconUri = 'file:///' + ($appIconPath -replace '\\', '/')
        }
      }
    }
  } catch {
    # Keep the bundled icon.
  }

  # 2. App identity for the toast attribution area.
  $aumidKey = 'HKCU:\Software\Classes\AppUserModelId\' + $aumid
  New-Item -Path $aumidKey -Force | Out-Null
  New-ItemProperty -Path $aumidKey -Name 'DisplayName' -Value ([string]$payload.displayName) -PropertyType String -Force | Out-Null
  New-ItemProperty -Path $aumidKey -Name 'IconUri' -Value $iconUri -PropertyType String -Force | Out-Null
  New-ItemProperty -Path $aumidKey -Name 'IconBackgroundColor' -Value '#0B1220' -PropertyType String -Force | Out-Null

  # 3. Desktop-app notification settings so toasts may use banners and sound
  #    without a Start Menu shortcut.
  $backupKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\PushNotifications\Backup\' + $aumid
  New-Item -Path $backupKey -Force | Out-Null
  New-ItemProperty -Path $backupKey -Name 'appType' -Value 'app:desktop' -PropertyType String -Force | Out-Null
  New-ItemProperty -Path $backupKey -Name 'Setting' -Value 's:banner,s:toast,s:audio,c:toast,c:ringing' -PropertyType String -Force | Out-Null
  New-ItemProperty -Path $backupKey -Name 'wnsId' -Value 'NonImmersivePackage' -PropertyType String -Force | Out-Null

  # 4. Action handler. A compiled GUI executable handles clicks without opening
  #    a console window; a PowerShell script is the fallback when compilation is
  #    unavailable.
  $processName = [string]$payload.processName
  if ($processName -eq '') { $processName = 'DeepSeek Harness' }
  $helperExe = Join-Path $spoolDir 'dsh-notify-ack.exe'
  $command = ''
  try {
    $cscPath = [string]$payload.cscPath
    $sourcePath = [string]$payload.ackHelperSource
    if ($cscPath -ne '' -and (Test-Path -LiteralPath $cscPath) -and (Test-Path -LiteralPath $sourcePath)) {
      $rebuild = $true
      if (Test-Path -LiteralPath $helperExe) {
        try {
          $rebuild = (Get-Item -LiteralPath $sourcePath).LastWriteTime -gt (Get-Item -LiteralPath $helperExe).LastWriteTime
        } catch {
          $rebuild = $true
        }
      }
      if ($rebuild) {
        $arguments = @('/nologo', '/target:winexe', '/optimize+', ('/out:"' + $helperExe + '"'), $sourcePath)
        & $cscPath $arguments 2>&1 | Out-Null
        $compileExit = $LASTEXITCODE
        if ($compileExit -ne 0) {
          Remove-Item -Force -ErrorAction SilentlyContinue $helperExe
        }
      }
      if (Test-Path -LiteralPath $helperExe) {
        $command = '"' + $helperExe + '" "' + $spoolDir + '" "' + $processName + '" "%1"'
      }
    }
  } catch {
    $command = ''
  }
  if ($command -eq '') {
    $command = '"' + [string]$payload.powershell + '" -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "' +
      [string]$payload.ackScript + '" -SpoolDir "' + $spoolDir + '" -Uri "%1"'
    Write-Status 'powershell-fallback' $command
  } else {
    Write-Status 'compiled-exe' $command
  }

  $protocolKey = 'HKCU:\Software\Classes\' + $protocol
  New-Item -Path $protocolKey -Force | Out-Null
  Set-ItemProperty -Path $protocolKey -Name '(Default)' -Value 'URL:DeepSeek Harness notification action'
  New-ItemProperty -Path $protocolKey -Name 'URL Protocol' -Value '' -PropertyType String -Force | Out-Null
  $commandKey = $protocolKey + '\shell\open\command'
  New-Item -Path $commandKey -Force | Out-Null
  Set-ItemProperty -Path $commandKey -Name '(Default)' -Value $command

  # 5. Drop notifications left in the Action Center by an earlier run.
  try {
    [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
    [Windows.UI.Notifications.ToastNotificationManager]::History.Clear($aumid) | Out-Null
  } catch {
    # History cleanup is cosmetic; a refused clear must not fail setup.
  }

  Remove-Item -Force -ErrorAction SilentlyContinue $PayloadPath
  exit 0
} catch {
  try {
    $safe = $_.Exception.Message -replace '\\', '\\\\' -replace '"', '\"' -replace "`r", ' ' -replace "`n", ' '
    $file = Join-Path $spoolDir 'setup-error.json'
    [System.IO.File]::WriteAllText($file, '{"ok":false,"error":"' + $safe + '"}', (New-Object System.Text.UTF8Encoding($false)))
  } catch {
    # No spool directory available; the non-zero exit remains the signal.
  }
  Remove-Item -Force -ErrorAction SilentlyContinue $PayloadPath
  exit 1
}
