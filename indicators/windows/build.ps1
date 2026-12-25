# Build the tray app on a Windows machine of the pool (a Maison job, never on a user's machine): publish it
# framework-dependent (needs the .NET 10 Desktop Runtime), run its
# self-test, zip it into dist/. Unsigned.
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot
Remove-Item -Recurse -Force dist, bin, obj -ErrorAction SilentlyContinue
dotnet publish MaisonIndicator.csproj -c Release -r win-x64 --self-contained false -p:DebugType=none -o dist\MaisonIndicator --nologo
if ($LASTEXITCODE) { exit $LASTEXITCODE }
# With the dotnet that built it: the .exe looks in DOTNET_ROOT, and without the desktop runtime there it waits for good.
dotnet dist\MaisonIndicator\MaisonIndicator.dll --selftest | Out-Host
if ($LASTEXITCODE) { Write-Error "selftest failed"; exit 1 }
Compress-Archive -Path dist\MaisonIndicator\* -DestinationPath dist\maison-indicator-windows.zip -Force
Get-ChildItem dist, dist\MaisonIndicator | Format-Table Name, Length
