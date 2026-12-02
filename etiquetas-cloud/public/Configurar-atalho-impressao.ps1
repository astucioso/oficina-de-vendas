# DURVEX - Preparacao unica, por usuario, dos atalhos do Chrome.
# Abre o site depois do login no Windows. Nao executa Chrome ou impressao aqui.
[CmdletBinding()]
param(
    [switch]$NoStartup,
    [switch]$RemoveStartup
)

$ErrorActionPreference = 'Stop'

function Get-DurvexChildPath {
    param([string]$BasePath, [string]$Name)
    if ([string]::IsNullOrWhiteSpace($BasePath) -or -not [IO.Path]::IsPathRooted($BasePath)) {
        throw 'O Windows nao informou uma pasta absoluta valida para este usuario.'
    }
    if ($BasePath.IndexOf('"') -ge 0 -or $Name -match '[\\/]') { throw 'Caminho de atalho invalido.' }
    $base = [IO.Path]::GetFullPath($BasePath).TrimEnd([char[]]"\/")
    $child = [IO.Path]::GetFullPath((Join-Path $base $Name))
    if (-not $child.StartsWith($base + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
        throw 'O caminho do atalho saiu da pasta prevista.'
    }
    return $child
}

function Close-DurvexComObject {
    param($Value)
    if ($null -ne $Value -and [Runtime.InteropServices.Marshal]::IsComObject($Value)) {
        [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($Value)
    }
}

function Assert-DurvexOwnedShortcut {
    param($Shell, [string]$Path, [string]$ProfilePath)
    if (-not (Test-Path -LiteralPath $Path)) { return }
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { throw ('Existe uma pasta no lugar do atalho: ' + $Path) }
    $existing = $null
    try {
        $existing = $Shell.CreateShortcut($Path)
        $profileArgument = '--user-data-dir="' + $ProfilePath + '"'
        if ([IO.Path]::GetFileName([string]$existing.TargetPath) -ine 'chrome.exe' -or
            ([string]$existing.Arguments).IndexOf($profileArgument, [StringComparison]::OrdinalIgnoreCase) -lt 0 -or
            ([string]$existing.Arguments) -notmatch '(?:^|\s)--kiosk-printing(?:\s|$)' -or
            ([string]$existing.Arguments) -notmatch '--app="https://') {
            throw ('Ja existe um atalho com esse nome que nao pertence a esta configuracao. Ele foi preservado: ' + $Path)
        }
    }
    finally { Close-DurvexComObject $existing }
}

function Save-DurvexShortcut {
    param($Shell, [string]$Path, [string]$ChromeExe, [string]$Arguments)
    $shortcut = $null
    try {
        $shortcut = $Shell.CreateShortcut($Path)
        $shortcut.TargetPath = $ChromeExe
        $shortcut.Arguments = $Arguments
        $shortcut.WorkingDirectory = Split-Path -Parent $ChromeExe
        $shortcut.IconLocation = $ChromeExe + ',0'
        $shortcut.Description = 'DURVEX - Etiquetas 100 x 150 mm'
        $shortcut.WindowStyle = 3
        $shortcut.Save()
    }
    finally { Close-DurvexComObject $shortcut }
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { throw ('O Windows nao confirmou o atalho: ' + $Path) }
    $saved = $null
    try {
        $saved = $Shell.CreateShortcut($Path)
        if ([IO.Path]::GetFullPath([string]$saved.TargetPath) -ine $ChromeExe -or [string]$saved.Arguments -cne $Arguments) {
            throw ('O atalho salvo nao corresponde ao destino previsto: ' + $Path)
        }
    }
    finally { Close-DurvexComObject $saved }
}

function Invoke-DurvexShortcutSetup {
    param(
        [string]$DesktopPath, [string]$StartupPath, [string]$LocalAppData,
        [string]$ChromeExe, [string]$OperatorUrl, $Shell,
        [switch]$NoStartup, [switch]$RemoveStartup
    )
    if ($NoStartup -and $RemoveStartup) { throw 'Use -NoStartup ou -RemoveStartup, separadamente.' }
    $profile = Get-DurvexChildPath $LocalAppData 'DurvexChromeEtiquetas'
    if ($RemoveStartup) {
        $startupLink = Get-DurvexChildPath $StartupPath 'ETIQUETAS OSMIR.lnk'
        Assert-DurvexOwnedShortcut $Shell $startupLink $profile
        if (Test-Path -LiteralPath $startupLink -PathType Leaf) { Remove-Item -LiteralPath $startupLink }
        return [pscustomobject]@{ RemovedStartup = $true; StartupShortcut = $startupLink; DesktopShortcut = $null; ProfilePath = $profile }
    }
    if ([string]::IsNullOrWhiteSpace($ChromeExe) -or -not [IO.Path]::IsPathRooted($ChromeExe) -or -not (Test-Path -LiteralPath $ChromeExe -PathType Leaf)) {
        throw 'Google Chrome nao encontrado. Instale o Chrome oficial e execute este arquivo novamente.'
    }
    $chrome = [IO.Path]::GetFullPath($ChromeExe)
    if ([IO.Path]::GetFileName($chrome) -ine 'chrome.exe') { throw 'O destino informado nao e o Google Chrome.' }
    $uri = $null
    if (-not [Uri]::TryCreate($OperatorUrl, [UriKind]::Absolute, [ref]$uri) -or $uri.Scheme -ne 'https' -or $uri.UserInfo -or $OperatorUrl.IndexOf('"') -ge 0) {
        throw 'O endereco do site de impressao e invalido.'
    }
    $desktopLink = Get-DurvexChildPath $DesktopPath 'ETIQUETAS OSMIR.lnk'
    $startupLink = $null
    Assert-DurvexOwnedShortcut $Shell $desktopLink $profile
    if (-not $NoStartup) {
        $startupLink = Get-DurvexChildPath $StartupPath 'ETIQUETAS OSMIR.lnk'
        Assert-DurvexOwnedShortcut $Shell $startupLink $profile
    }
    New-Item -ItemType Directory -Path $profile -Force | Out-Null
    New-Item -ItemType Directory -Path $DesktopPath -Force | Out-Null
    $arguments = '--kiosk-printing --user-data-dir="' + $profile + '" --app="' + $OperatorUrl + '"'
    Save-DurvexShortcut $Shell $desktopLink $chrome $arguments
    if ($startupLink) {
        New-Item -ItemType Directory -Path $StartupPath -Force | Out-Null
        Save-DurvexShortcut $Shell $startupLink $chrome $arguments
    }
    return [pscustomobject]@{ RemovedStartup = $false; StartupShortcut = $startupLink; DesktopShortcut = $desktopLink; ProfilePath = $profile }
}

# Only this entry point reads the real Windows folders. Tests load function ASTs only.
$operatorUrl = 'https://durvex-etiquetas.kanekihugo546476.workers.dev/imprimir/?direto=1'
$localAppData = [Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData)
$desktopPath = [Environment]::GetFolderPath([Environment+SpecialFolder]::DesktopDirectory)
$startupPath = [Environment]::GetFolderPath([Environment+SpecialFolder]::Startup)
$chromeExe = $null
if (-not $RemoveStartup) {
    $candidates = New-Object System.Collections.Generic.List[string]
    foreach ($basePath in @([Environment]::GetEnvironmentVariable('ProgramFiles'), [Environment]::GetEnvironmentVariable('ProgramFiles(x86)'), $localAppData)) {
        if (-not [string]::IsNullOrWhiteSpace($basePath)) { $candidates.Add((Join-Path $basePath 'Google\Chrome\Application\chrome.exe')) }
    }
    $chromeExe = $candidates | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
}
$shell = $null
try {
    $shell = New-Object -ComObject WScript.Shell
    $result = Invoke-DurvexShortcutSetup -DesktopPath $desktopPath -StartupPath $startupPath -LocalAppData $localAppData -ChromeExe $chromeExe -OperatorUrl $operatorUrl -Shell $shell -NoStartup:$NoStartup -RemoveStartup:$RemoveStartup
}
finally { Close-DurvexComObject $shell }

Write-Host ''
if ($result.RemovedStartup) {
    Write-Host 'Abertura automatica desativada para este usuario.' -ForegroundColor Green
    Write-Host 'O atalho da area de trabalho, o perfil do Chrome e a conexao do site foram preservados.'
} else {
    Write-Host 'Atalho ETIQUETAS OSMIR configurado na area de trabalho.' -ForegroundColor Green
    if ($result.StartupShortcut) {
        Write-Host 'O site abrira automaticamente depois que este usuario entrar no Windows.'
        Write-Host 'Nao e necessario ligar o Chrome manualmente depois de entrar no Windows.'
    } else {
        Write-Host 'Nenhum atalho de abertura automatica foi adicionado. Use -RemoveStartup para remover um anterior.'
    }
    Write-Host 'A Knup precisa estar instalada, como impressora padrao, com papel 100 x 150 mm.'
    Write-Host 'Este script nao abre o navegador, nao imprime e nao altera a conexao do site nem o driver.'
    Write-Host 'Se necessario, o responsavel faz a conexao do site uma vez e testa uma etiqueta sem pedido real.'
    Write-Host 'Para desativar somente a abertura automatica, execute este mesmo arquivo com -RemoveStartup.'
}
