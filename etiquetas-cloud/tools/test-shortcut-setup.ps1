$ErrorActionPreference = 'Stop'
$sourcePath = Join-Path (Split-Path -Parent $PSScriptRoot) 'public\Configurar-atalho-impressao.ps1'
$tokens = $null; $parseErrors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($sourcePath, [ref]$tokens, [ref]$parseErrors)
if ($parseErrors.Count) { throw ($parseErrors | Out-String) }
# Import only function definitions. The actual Windows/COM entry point never runs.
foreach ($definition in $ast.FindAll({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] }, $false)) {
    . ([scriptblock]::Create($definition.Extent.Text))
}
function Assert-Check { param([bool]$Condition, [string]$Message) if (-not $Condition) { throw $Message } }
function New-MockShortcut {
    param([string]$Path)
    $values = @{ TargetPath = ''; Arguments = ''; WorkingDirectory = ''; IconLocation = ''; Description = ''; WindowStyle = 1 }
    if (Test-Path -LiteralPath $Path -PathType Leaf) {
        $stored = Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json
        foreach ($key in @($values.Keys)) { if ($null -ne $stored.$key) { $values[$key] = $stored.$key } }
    }
    $values['MockPath'] = $Path
    $value = [pscustomobject]$values
    $value | Add-Member -MemberType ScriptMethod -Name Save -Value {
        $fields = @{ TargetPath = $this.TargetPath; Arguments = $this.Arguments; WorkingDirectory = $this.WorkingDirectory; IconLocation = $this.IconLocation; Description = $this.Description; WindowStyle = $this.WindowStyle }
        [IO.File]::WriteAllText($this.MockPath, ($fields | ConvertTo-Json -Compress))
    }
    return $value
}
$shell = [pscustomobject]@{}
$shell | Add-Member -MemberType ScriptMethod -Name CreateShortcut -Value { param($Path) New-MockShortcut $Path }
$tempBase = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
$testRoot = Join-Path $tempBase ('DurvexShortcutQA_' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $testRoot | Out-Null
$checks = 0
try {
    $desktop = Join-Path $testRoot 'FakeDesktop'; $startup = Join-Path $testRoot 'FakeStartup'; $local = Join-Path $testRoot 'FakeLocalAppData'
    $chrome = Join-Path $testRoot 'chrome.exe'; [IO.File]::WriteAllText($chrome, 'SYNTHETIC FILE; NEVER EXECUTE')
    $url = 'https://test.invalid/imprimir/?direto=1'
    $arguments = @{ DesktopPath = $desktop; StartupPath = $startup; LocalAppData = $local; ChromeExe = $chrome; OperatorUrl = $url; Shell = $shell }
    $result = Invoke-DurvexShortcutSetup @arguments
    Assert-Check (Test-Path -LiteralPath $result.DesktopShortcut -PathType Leaf) 'Desktop shortcut missing.'
    Assert-Check (Test-Path -LiteralPath $result.StartupShortcut -PathType Leaf) 'Startup shortcut missing.'
    $desktopData = Get-Content -LiteralPath $result.DesktopShortcut -Raw | ConvertFrom-Json
    $startupData = Get-Content -LiteralPath $result.StartupShortcut -Raw | ConvertFrom-Json
    Assert-Check ($desktopData.TargetPath -eq $chrome -and $desktopData.Arguments -eq $startupData.Arguments) 'Shortcut target/arguments differ.'
    Assert-Check ($desktopData.Arguments.Contains('--kiosk-printing') -and $desktopData.Arguments.Contains($url) -and $desktopData.Arguments.Contains($result.ProfilePath)) 'Required Chrome arguments missing.'
    $checks++

    $firstBytes = [IO.File]::ReadAllText($result.StartupShortcut)
    Invoke-DurvexShortcutSetup @arguments | Out-Null
    Assert-Check ([IO.File]::ReadAllText($result.StartupShortcut) -eq $firstBytes) 'Setup was not idempotent.'
    $checks++

    $otherFile = Join-Path $startup 'UNRELATED.lnk'; [IO.File]::WriteAllText($otherFile, 'UNRELATED SYNTHETIC SHORTCUT')
    $profileMarker = Join-Path $result.ProfilePath 'synthetic-session-marker'; [IO.File]::WriteAllText($profileMarker, 'KEEP SESSION')
    $desktopBefore = [IO.File]::ReadAllText($result.DesktopShortcut)
    Invoke-DurvexShortcutSetup -DesktopPath '' -StartupPath $startup -LocalAppData $local -ChromeExe '' -OperatorUrl '' -Shell $shell -RemoveStartup | Out-Null
    Assert-Check (-not (Test-Path -LiteralPath $result.StartupShortcut)) 'Startup shortcut not removed.'
    Assert-Check ([IO.File]::ReadAllText($result.DesktopShortcut) -eq $desktopBefore) 'Removal changed Desktop.'
    Assert-Check ([IO.File]::ReadAllText($profileMarker) -eq 'KEEP SESSION') 'Removal changed profile.'
    Assert-Check ([IO.File]::ReadAllText($otherFile) -eq 'UNRELATED SYNTHETIC SHORTCUT') 'Removal touched unrelated file.'
    $checks++

    Invoke-DurvexShortcutSetup @arguments -NoStartup | Out-Null
    Assert-Check (-not (Test-Path -LiteralPath $result.StartupShortcut)) '-NoStartup unexpectedly added startup.'
    Invoke-DurvexShortcutSetup @arguments | Out-Null
    $startupBefore = [IO.File]::ReadAllText($result.StartupShortcut)
    Invoke-DurvexShortcutSetup @arguments -NoStartup | Out-Null
    Assert-Check ([IO.File]::ReadAllText($result.StartupShortcut) -eq $startupBefore) '-NoStartup removed or altered existing startup.'
    $checks++

    $foreign = New-MockShortcut $result.StartupShortcut
    $foreign.TargetPath = Join-Path $testRoot 'another-program.exe'; $foreign.Arguments = ''; $foreign.Save()
    $foreignBefore = [IO.File]::ReadAllText($result.StartupShortcut)
    $rejected = $false
    try { Invoke-DurvexShortcutSetup @arguments | Out-Null } catch { $rejected = $true }
    Assert-Check $rejected 'Foreign named shortcut was overwritten.'
    Assert-Check ([IO.File]::ReadAllText($result.StartupShortcut) -eq $foreignBefore) 'Foreign shortcut changed.'
    $rejected = $false
    try { Invoke-DurvexShortcutSetup @arguments -RemoveStartup | Out-Null } catch { $rejected = $true }
    Assert-Check $rejected 'Foreign named shortcut was removed.'
    Assert-Check (Test-Path -LiteralPath $result.StartupShortcut) 'Foreign shortcut was removed.'
    $checks++

    $rejected = $false
    try { Get-DurvexChildPath 'relative-path' 'ETIQUETAS OSMIR.lnk' | Out-Null } catch { $rejected = $true }
    Assert-Check $rejected 'Relative base path accepted.'
    $rejected = $false
    try { Get-DurvexChildPath $testRoot '..\outside.lnk' | Out-Null } catch { $rejected = $true }
    Assert-Check $rejected 'Path escape accepted.'
    $checks++

    $commands = @($ast.FindAll({ param($node) $node -is [Management.Automation.Language.CommandAst] }, $true) | ForEach-Object { $_.GetCommandName() })
    Assert-Check (-not ($commands | Where-Object { $_ -match '^(Start-Process|Invoke-Item|Set-ItemProperty|New-Service|Register-ScheduledTask|schtasks|reg)$' })) 'Unexpected process/system mutation command.'
    Assert-Check ([IO.File]::ReadAllText($chrome) -eq 'SYNTHETIC FILE; NEVER EXECUTE') 'Chrome fixture changed.'
    $checks++
    [pscustomobject]@{ ok = $true; checks = $checks; onlyFunctionAstsLoaded = $true; mockComOnly = $true; writesConfinedToTemp = $true; realStartupModified = $false; realDesktopModified = $false; chromeExecuted = $false; physicalPrinting = $false } | ConvertTo-Json
}
finally {
    $resolved = [IO.Path]::GetFullPath($testRoot)
    if (-not $resolved.StartsWith($tempBase.TrimEnd([char[]]'\/') + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase) -or (Split-Path -Leaf $resolved) -notmatch '^DurvexShortcutQA_[a-f0-9]{32}$') { throw 'Refusing cleanup outside the isolated test folder.' }
    Remove-Item -LiteralPath $resolved -Recurse -Force
}
