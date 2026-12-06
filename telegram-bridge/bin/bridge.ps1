# LEADFIND Telegram bridge для Windows — те же команды, что у bin/bridge.
#   bin\bridge.ps1 install            создать .venv и поставить зафиксированные зависимости
#   bin\bridge.ps1 login              интерактивный вход в Telegram (мост должен быть остановлен)
#   bin\bridge.ps1 start              запустить мост (в этом окне; Ctrl+C — остановка)
#   bin\bridge.ps1 stop               остановить мост, запущенный в другом окне
#   bin\bridge.ps1 status             состояние подключения
#   bin\bridge.ps1 logout [--purge]   отключить аккаунт и отозвать сессию
#   bin\bridge.ps1 test               тесты моста
$ErrorActionPreference = 'Stop'
$Dir = Split-Path -Parent $PSScriptRoot
$Py = Join-Path $Dir '.venv\Scripts\python.exe'
$cmd = if ($args.Count -gt 0) { $args[0] } else { '' }
$rest = if ($args.Count -gt 1) { $args[1..($args.Count - 1)] } else { @() }
$env:PYTHONUTF8 = '1'
Push-Location $Dir
try {
    switch ($cmd) {
        'install' {
            & py -3 -m venv (Join-Path $Dir '.venv'); if ($LASTEXITCODE) { exit $LASTEXITCODE }
            & $Py -m pip install --upgrade pip | Out-Null
            & $Py -m pip install -r (Join-Path $Dir 'requirements-dev.txt'); if ($LASTEXITCODE) { exit $LASTEXITCODE }
            $envFile = Join-Path $Dir '.env'
            if (-not (Test-Path $envFile)) {
                Copy-Item (Join-Path $Dir '.env.example') $envFile
                Write-Host "Создан $envFile — впишите TG_API_ID и TG_API_HASH."
            }
        }
        'start' { & $Py -m leadfind_bridge serve; exit $LASTEXITCODE }
        { $_ -in 'login', 'stop', 'status', 'logout', 'token-path' } { & $Py -m leadfind_bridge $cmd @rest; exit $LASTEXITCODE }
        'test' { & $Py -m pytest -q @rest; exit $LASTEXITCODE }
        default { Get-Content $PSCommandPath -TotalCount 8 | ForEach-Object { $_.TrimStart('# ') }; exit 2 }
    }
} finally { Pop-Location }
