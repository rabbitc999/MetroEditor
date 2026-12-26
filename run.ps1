# 任意城市地铁线路编辑器 - Windows 桌面窗口启动（无浏览器）
# 用法：.\run.ps1            启动桌面窗口
#       .\run.ps1 --browser [额外参数...]  启动浏览器模式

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

if ($args.Count -gt 0 -and $args[0] -ceq '--browser') {
    if (-not (Test-Path -LiteralPath 'dist\index.html')) {
        npm run build
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    }
    Write-Host '==> 启动浏览器模式...'
    npx tsx src\server\index.ts @args
    exit $LASTEXITCODE
}

$exe = Join-Path $PSScriptRoot 'release\win\MetroEditor.exe'
if (-not (Test-Path -LiteralPath $exe)) {
    npm run package:exe
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

Write-Host '==> 启动桌面窗口...'
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
Start-Process -FilePath $exe
exit 0
