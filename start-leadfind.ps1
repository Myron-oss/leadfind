# Запуск LEADFIND на Windows одной командой: мост Telegram + приложение (web + worker).
# Каждый процесс открывается в своём окне; закрыть окно или Ctrl+C в нём — остановка.
# Если что-то уже запущено, повторно не стартует.
$ErrorActionPreference = 'Stop'
$Root = $PSScriptRoot

function Test-Port([int]$Port) {
    $c = New-Object Net.Sockets.TcpClient
    try { $c.Connect('127.0.0.1', $Port); return $true } catch { return $false } finally { $c.Close() }
}

if (Test-Port 3101) {
    Write-Host 'Мост уже запущен (порт 3101).'
} else {
    Write-Host 'Запускаю Telegram-мост…'
    Start-Process powershell -WorkingDirectory (Join-Path $Root 'telegram-bridge') -ArgumentList @(
        # Start-Process не берёт аргументы в кавычки сам, а в пути есть пробел.
        '-NoExit', '-ExecutionPolicy', 'Bypass', '-File', ('"' + (Join-Path $Root 'telegram-bridge\bin\bridge.ps1') + '"'), 'start'
    )
}

if (Test-Port 3000) {
    Write-Host 'Приложение уже запущено (порт 3000).'
} else {
    Write-Host 'Запускаю приложение…'
    Start-Process powershell -WorkingDirectory (Join-Path $Root 'app') -ArgumentList @('-NoExit', '-Command', 'npm run dev')
    for ($i = 0; $i -lt 90 -and -not (Test-Port 3000); $i++) { Start-Sleep -Seconds 1 }
}

if (Test-Port 3000) {
    Start-Process 'http://127.0.0.1:3000'
} else {
    Write-Host 'Приложение не ответило за 90 с — посмотрите окно с npm run dev.'
}
