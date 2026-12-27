# 任意城市地铁线路编辑器 - Windows 可执行程序构建（release/win/MetroEditor.exe）
# 用法：.\build.ps1

Set-Location -LiteralPath $PSScriptRoot

if (-not (Test-Path -LiteralPath 'node_modules')) {
    npm install
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

# npm 11 的 allow-scripts 可能拦截 electron 安装脚本，补装缺失的 Electron 二进制
$electronInstall = Join-Path $PSScriptRoot 'node_modules\electron\install.js'
$electronExe = Join-Path $PSScriptRoot 'node_modules\electron\dist\electron.exe'
if ((Test-Path -LiteralPath $electronInstall) -and -not (Test-Path -LiteralPath $electronExe)) {
    Write-Host '==> 安装 Electron 运行时...'
    node $electronInstall
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

# 打包会清空 release/win，先关闭旧实例，避免文件占用导致删除失败
$old = Get-Process -Name 'MetroEditor' -ErrorAction SilentlyContinue
if ($old) {
    Write-Host '==> 关闭正在运行的 MetroEditor.exe...'
    $old | Stop-Process -Force
    Start-Sleep -Milliseconds 500
}

Write-Host '==> 构建前端并打包 Windows 可执行程序...'
npm run package:exe
exit $LASTEXITCODE
