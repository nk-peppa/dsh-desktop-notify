# Builds the toast XML string from one payload object. Split out of toast.ps1 so
# the XML shape can be checked without the Windows notification platform.
function New-DshToastXml {
  param(
    [Parameter(Mandatory = $true)]$Payload
  )
  $escape = { param([string]$value) [System.Security.SecurityElement]::Escape($value) }
  $linesXml = ''
  foreach ($line in $Payload.lines) {
    $linesXml += '<text>' + (& $escape ([string]$line)) + '</text>'
  }
  $actionsXml = ''
  foreach ($action in $Payload.actions) {
    $actionsXml += '<action content="' + (& $escape ([string]$action.label)) + '" activationType="protocol" arguments="' + (& $escape ([string]$action.uri)) + '"/>'
  }
  $actionsElement = ''
  if ($actionsXml -ne '') {
    $actionsElement = '<actions>' + $actionsXml + '</actions>'
  }
  $launch = & $escape ([string]$Payload.launchUri)
  $duration = & $escape ([string]$Payload.duration)
  return '<toast activationType="protocol" launch="' + $launch + '" duration="' + $duration + '">' +
    '<visual><binding template="ToastGeneric">' + $linesXml + '</binding></visual>' + $actionsElement + '</toast>'
}
