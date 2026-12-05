# 卸载显卡切换辅助程序：先结束运行中的宿主，再移除原生消息清单与注册表项。
# 用法：powershell -ExecutionPolicy Bypass -File .\uninstall.ps1

$ErrorActionPreference = 'Stop'
$hostName = 'com.we.newtab.gpu'
$targetDir = Join-Path $env:LOCALAPPDATA 'WeNewTab'

# 1) 先杀掉正在运行的宿主。否则 WeGpuHost.exe 被锁住，最后删目录会「访问被拒绝」
$killed = 0
foreach ($proc in @(Get-Process -Name 'WeGpuHost' -ErrorAction SilentlyContinue)) {
  try {
    Stop-Process -Id $proc.Id -Force -ErrorAction Stop
    $killed++
    Write-Host "已结束进程：WeGpuHost.exe (PID $($proc.Id))"
  } catch {
    Write-Host "结束进程 $($proc.Id) 失败：$($_.Exception.Message)" -ForegroundColor Yellow
  }
}
if ($killed -gt 0) {
  for ($i = 0; $i -lt 20; $i++) {
    Start-Sleep -Milliseconds 100
    if (-not (Get-Process -Name 'WeGpuHost' -ErrorAction SilentlyContinue)) { break }
  }
}

# 2) 移除各浏览器的原生消息登记
$roots = @(
  'HKCU:\Software\Microsoft\Edge\NativeMessagingHosts',
  'HKCU:\Software\Google\Chrome\NativeMessagingHosts',
  'HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts',
  'HKCU:\Software\Chromium\NativeMessagingHosts'
)

foreach ($root in $roots) {
  $path = "$root\$hostName"
  if (Test-Path $path) {
    Remove-Item -Path $path -Recurse -Force
    Write-Host "已移除注册表项：$path"
  }
}

# 3) 删除安装目录。刚杀进程时文件句柄可能还没释放，重试几次
for ($i = 0; $i -lt 10; $i++) {
  if (-not (Test-Path $targetDir)) { break }
  try {
    Remove-Item -Path $targetDir -Recurse -Force -ErrorAction Stop
    Write-Host "已删除：$targetDir"
    break
  } catch {
    if ($i -lt 9) { Start-Sleep -Milliseconds 300 }
    else {
      Write-Host ''
      Write-Host "删除失败：$targetDir" -ForegroundColor Red
      Write-Host "  $($_.Exception.Message)" -ForegroundColor Yellow
      Write-Host '  WeGpuHost.exe 仍被占用——先完全退出浏览器，再重跑本脚本。' -ForegroundColor Yellow
      exit 1
    }
  }
}

Write-Host ''
Write-Host '卸载完成。显卡偏好仍保留在系统中；如需恢复为「由 Windows 决定」，运行：' -ForegroundColor Yellow
Write-Host '  Remove-ItemProperty -Path "HKCU:\Software\Microsoft\DirectX\UserGpuPreferences" -Name "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"'
