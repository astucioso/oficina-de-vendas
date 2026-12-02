# DURVEX - Preparacao unica do atalho de impressao no Chrome.
# Este script cria apenas uma pasta de perfil dedicada e um atalho na area de trabalho.
# Nao abre o Chrome, nao imprime, nao instala programas e nao altera o driver.
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$operatorUrl = 'https://durvex-etiquetas.kanekihugo546476.workers.dev/imprimir/?direto=1'
$localAppData = [Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData)
$desktopPath = [Environment]::GetFolderPath([Environment+SpecialFolder]::DesktopDirectory)

if ([string]::IsNullOrWhiteSpace($localAppData) -or [string]::IsNullOrWhiteSpace($desktopPath)) {
    throw 'Nao foi possivel localizar a area de trabalho e a pasta local deste usuario.'
}

$chromeCandidates = New-Object System.Collections.Generic.List[string]
foreach ($basePath in @([Environment]::GetEnvironmentVariable('ProgramFiles'), [Environment]::GetEnvironmentVariable('ProgramFiles(x86)'), $localAppData)) {
    if (-not [string]::IsNullOrWhiteSpace($basePath)) {
        $chromeCandidates.Add((Join-Path $basePath 'Google\Chrome\Application\chrome.exe'))
    }
}
$chromeExe = $chromeCandidates | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
if ([string]::IsNullOrWhiteSpace($chromeExe)) {
    throw 'Google Chrome nao encontrado. Instale o Chrome oficial e execute este arquivo novamente.'
}

$profilePath = Join-Path $localAppData 'DurvexChromeEtiquetas'
$shortcutPath = Join-Path $desktopPath 'ETIQUETAS OSMIR.lnk'
New-Item -ItemType Directory -Path $profilePath -Force | Out-Null
New-Item -ItemType Directory -Path $desktopPath -Force | Out-Null

$shell = New-Object -ComObject WScript.Shell
try {
    $shortcut = $shell.CreateShortcut($shortcutPath)
    try {
        $shortcut.TargetPath = $chromeExe
        $shortcut.Arguments = '--kiosk-printing --user-data-dir="' + $profilePath + '" --app="' + $operatorUrl + '"'
        $shortcut.WorkingDirectory = Split-Path -Parent $chromeExe
        $shortcut.IconLocation = $chromeExe + ',0'
        $shortcut.Description = 'DURVEX - Etiquetas 100 x 150 mm no site da madeireira'
        $shortcut.WindowStyle = 1
        $shortcut.Save()
    }
    finally {
        if ($null -ne $shortcut) { [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($shortcut) }
    }
}
finally {
    [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($shell)
}

if (-not (Test-Path -LiteralPath $shortcutPath -PathType Leaf)) {
    throw 'O Windows nao confirmou a criacao do atalho.'
}

Write-Host ''
Write-Host 'Atalho ETIQUETAS OSMIR criado na area de trabalho.' -ForegroundColor Green
Write-Host 'Antes do uso: deixe a Knup como impressora padrao no Windows e configure o papel 100 x 150 mm.'
Write-Host 'Abra o atalho e digite o codigo de conexao gerado pelo responsavel na central online.'
Write-Host 'Teste uma etiqueta sem pedido real antes de comecar a preparar as vendas.'
Write-Host 'No dia a dia, abra sempre este atalho para usar o botao IMPRIMIR TUDO do site.'
Write-Host 'Se abrir o site em outra janela normal do navegador, a confirmacao de impressao pode aparecer.'
Write-Host 'O site nao confirma que o papel saiu. Confira a etiqueta fisica antes de preparar o pacote.'
Write-Host ''
Write-Host ('Atalho: ' + $shortcutPath)
