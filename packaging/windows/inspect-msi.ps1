# Prints what an MSI holds, from its own tables, without installing it: its identity, the Maison custom actions in
# sequence order, the launch condition, the PATH entry, the dialogs and the file count. Uses Windows Installer's
# tables through WiX's DTF library.
#   powershell -NoProfile -File packaging\windows\inspect-msi.ps1 -Msi maison-<version>.msi
param([Parameter(Mandatory = $true)][string]$Msi)
$ErrorActionPreference = "Stop"
trap { Write-Host ("inspect-msi: {0} (line {1}: {2})" -f $_.Exception.Message, $_.InvocationInfo.ScriptLineNumber, $_.InvocationInfo.Line.Trim()); exit 1 }
# WiX's DTF library, which the custom actions' build puts beside them (build-msi.mjs builds those first).
$dtf = Join-Path $PSScriptRoot "actions\bin\x64\Release\net472\WixToolset.Dtf.WindowsInstaller.dll"
if (-not (Test-Path $dtf)) { Write-Host "inspect-msi: build the MSI first (build-msi.mjs), for $dtf"; exit 1 }
Add-Type -Path $dtf
$db = New-Object WixToolset.Dtf.WindowsInstaller.Database((Resolve-Path $Msi).Path, [WixToolset.Dtf.WindowsInstaller.DatabaseOpenMode]::ReadOnly)
function Rows([string]$sql, [int]$cols) {
  $view = $db.OpenView($sql)
  $view.Execute()
  $out = New-Object System.Collections.ArrayList
  while ($null -ne ($rec = $view.Fetch())) {
    $row = New-Object string[] $cols
    for ($i = 1; $i -le $cols; $i++) { $row[$i - 1] = $rec.GetString($i) }
    [void]$out.Add($row)
    $rec.Close()
  }
  $view.Close()
  return $out.ToArray() # one string[] per row; callers wrap single results in @()
}
foreach ($p in "ProductName", "ProductVersion", "UpgradeCode", "Manufacturer", "ARPNOMODIFY", "MAISON_NODE_RULE") {
  $v = @(Rows "SELECT Value FROM Property WHERE Property = '$p'" 1)
  "   {0}: {1}" -f $p, $(if ($v.Count) { $v[0][0] } else { "(not set)" })
}
"   files: {0}" -f @(Rows "SELECT File FROM File" 1).Count
foreach ($r in Rows "SELECT Name, Value, Component_ FROM Environment" 3) { "   environment: {0} = {1}" -f $r[0], $r[1] }
foreach ($r in Rows "SELECT Condition, Description FROM LaunchCondition" 2) { "   launch condition: {0}" -f $r[0] }
"   execute sequence:"
$seq = (Rows "SELECT Action, Condition, Sequence FROM InstallExecuteSequence" 3) | Sort-Object { [int]$_[2] }
foreach ($r in $seq) {
  if ($r[0] -match "Maison|Prereqs|PrepareDeferred|LaunchConditions|InstallInitialize|InstallFiles|RemoveFiles|RemoveExistingProducts|InstallFinalize") { "     {0,5} {1}{2}" -f $r[2], $r[0], $(if ($r[1]) { "  if " + $r[1] } else { "" }) }
}
foreach ($r in Rows "SELECT Action, Type FROM CustomAction" 2) { if ($r[0] -match "Maison|Prereqs|PrepareDeferred|RunSetup") { "   custom action: {0} (type {1})" -f $r[0], $r[1] } }
"   dialogs: " + ((Rows "SELECT Dialog FROM Dialog" 1 | ForEach-Object { $_[0] } | Where-Object { $_ -match "Prereq|RemoveData|Welcome|VerifyReady|Exit|MaintenanceType" }) -join ", ")
foreach ($r in Rows "SELECT Dialog_, Control_, Event, Argument, Condition FROM ControlEvent" 5) { if ($r[0] -match "PrereqDlg|RemoveDataDlg|ExitDialog") { "   {0}.{1}: {2} {3}{4}" -f $r[0], $r[1], $r[2], $r[3], $(if ($r[4] -and $r[4] -ne "1") { "  if " + $r[4] } else { "" }) } }
