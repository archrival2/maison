<#
.SYNOPSIS
  List what Maison, or Buildmesh before the rename, left on this Windows machine.
.DESCRIPTION
  It only reads: it deletes, stops and changes nothing, so it is safe to run before and after a reinstall, and as any
  user. It needs no administrator, though without one it can't see every folder's size.

    .\scripts\leftovers.ps1 [-Dir <folder>, <folder>...]

  It lists the services and their accounts, and the program folder each runs from (the checkout or release its
  binary path, its NSSM parameters or its WinSW file names, wherever that is). Then the helper's sign-in task, the
  "maison" firewall rules, the maison, maison-helper and buildmesh commands on PATH and the PATH entries for them,
  the install and data folders in their usual places, the accounts named maison*, and every folder named maison* or buildmesh*
  in each -Dir (such as the folder a checkout is in). Each line is "<kind>  <what>  <size or detail>". Remove what it lists with maison setup uninstall,
  the MSI's uninstall, or by hand.
#>
param([string[]]$Dir = @())
$ErrorActionPreference = 'SilentlyContinue'

function Line($kind, $what, $detail) {
  $d = if ($detail) { "  ($detail)" } else { '' }
  Write-Output ('{0,-9} {1}{2}' -f $kind, $what, $d)
}
function Size($p) {
  $b = (Get-ChildItem -LiteralPath $p -Recurse -Force -File | Measure-Object -Property Length -Sum).Sum
  if ($null -eq $b) { return '' }
  if ($b -ge 1GB) { return '{0:N1}G' -f ($b / 1GB) }
  if ($b -ge 1MB) { return '{0:N0}M' -f ($b / 1MB) }
  return '{0:N0}K' -f ($b / 1KB)
}
function Folder($p) {
  $i = Get-Item -LiteralPath $p -Force
  if (-not $i) { return }
  if ($i.LinkType) { Line link $p "-> $($i.Target -join ', ')" }
  elseif ($i.PSIsContainer) { Line folder $p (Size $p) }
  else { Line file $p (Size $p) }
}
$named = '^(maison|buildmesh)'

# The folder a service's program lives in, from the script it runs: a checkout's packages\<x>\dist\..., a release's
# lib\<x>.mjs (through current or not), else the script's own folder.
function ProgDir($script) {
  if ($script -match '^(.*?)\\packages\\[^\\]+\\dist\\') { return $Matches[1] }
  if ($script -match '^(.*)\\lib\\[^\\]+\.mjs$') { return $Matches[1] }
  return Split-Path -Parent $script
}
# Everything a service says about what it runs: its binary path, NSSM's parameters in the registry, and the WinSW
# file beside its exe.
function ServiceText($svc) {
  $t = @($svc.PathName)
  $par = Get-ItemProperty -LiteralPath "HKLM:\SYSTEM\CurrentControlSet\Services\$($svc.Name)\Parameters"
  if ($par) { $t += $par.Application, $par.AppParameters, $par.AppDirectory }
  if ($svc.PathName -match '^"?([^"]+?\.exe)') {
    $xml = [IO.Path]::ChangeExtension($Matches[1], '.xml')
    if (Test-Path -LiteralPath $xml) { $t += Get-Content -LiteralPath $xml -Raw }
  }
  return ($t | Where-Object { $_ }) -join "`n"
}
$programs = [ordered]@{}

Write-Output '# services'
foreach ($svc in (Get-CimInstance Win32_Service | Where-Object { $_.Name -match $named })) {
  Line service $svc.Name "$($svc.State), runs as $($svc.StartName), $($svc.PathName)"
  $scripts = @([regex]::Matches((ServiceText $svc), '[A-Za-z]:\\[^"''<>|\r\n]*?\.m?js\b') | ForEach-Object { $_.Value } | Sort-Object -Unique)
  if (-not $scripts) { Line program '?' "$($svc.Name) names no .js or .mjs program: sc.exe qc $($svc.Name) shows what it runs" }
  foreach ($js in $scripts) {
    $d = ProgDir $js
    if (-not $programs.Contains($d)) { $programs[$d] = @() }
    $programs[$d] += $svc.Name
  }
}
Get-ScheduledTask | Where-Object { $_.TaskName -match '(?i)maison|buildmesh' } | ForEach-Object {
  Line task "$($_.TaskPath)$($_.TaskName)" $_.State
}
Get-NetFirewallRule | Where-Object { $_.DisplayName -match '(?i)^(maison|buildmesh)' } | ForEach-Object {
  Line firewall $_.DisplayName $(if ($_.Enabled -eq 'True') { 'on' } else { 'off' })
}

Write-Output '# program folders (what each service runs)'
foreach ($d in $programs.Keys) {
  $by = "run by $($programs[$d] -join ' ')"
  $i = Get-Item -LiteralPath $d -Force
  if (-not $i) { Line program $d "missing, $by" }
  elseif ($i.LinkType) { Line program $d "-> $($i.Target -join ', '), $by" }
  else { Line program $d "$(Size $d), $by" }
}

Write-Output '# commands'
foreach ($c in 'maison', 'maison-helper', 'buildmesh') {
  Get-Command $c -All | ForEach-Object { Line command $_.Source }
}
foreach ($scope in 'User', 'Machine') {
  ([Environment]::GetEnvironmentVariable('Path', $scope) -split ';') | Where-Object { $_ -match '(?i)maison|buildmesh' } | ForEach-Object {
    Line path $_ "$($scope.ToLower()) PATH$(if (-not (Test-Path -LiteralPath $_)) { ', missing' })"
  }
}

Write-Output '# folders'
$local = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { Join-Path $HOME 'AppData\Local' }
foreach ($n in 'maison', 'buildmesh') {
  Folder (Join-Path $local $n)
  Folder (Join-Path $env:APPDATA $n)
  Folder (Join-Path $env:ProgramData $n)
}
Folder (Join-Path $local 'Programs\Maison')
Folder (Join-Path $local 'maison-versions')
Folder (Join-Path $env:ProgramFiles 'Maison')
foreach ($d in $Dir) {
  if (-not (Test-Path -LiteralPath $d)) { Write-Output "(no folder $d)"; continue }
  Get-ChildItem -LiteralPath $d -Force | Where-Object { $_.Name -match $named } | ForEach-Object { Folder $_.FullName }
}

Write-Output '# accounts'
Get-LocalUser | Where-Object { $_.Name -match '^maison' } | ForEach-Object { Line account $_.Name $(if ($_.Enabled) { 'enabled' } else { 'disabled' }) }
Get-LocalGroup | Where-Object { $_.Name -match '^maison' } | ForEach-Object { Line group $_.Name }
exit 0
