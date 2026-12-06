param(
  [switch]$CreateShortcut
)

$ErrorActionPreference = 'Stop'
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$icoPath = Join-Path $dir 'app.ico'
$exePath = Join-Path $dir 'Clash分流助手.exe'
$csPath  = Join-Path $dir 'launcher.cs'

# Generate app.ico if not present
if (-not (Test-Path $icoPath)) {
  Add-Type -AssemblyName System.Drawing
  $size = 256
  $bmp = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.Clear([System.Drawing.Color]::Transparent)

  $rect = New-Object System.Drawing.Rectangle(12, 12, 232, 232)
  $radius = 52
  $path = New-Object System.Drawing.Drawing2D.GraphicsPath
  $d = $radius * 2
  $path.AddArc($rect.X, $rect.Y, $d, $d, 180, 90)
  $path.AddArc($rect.Right - $d, $rect.Y, $d, $d, 270, 90)
  $path.AddArc($rect.Right - $d, $rect.Bottom - $d, $d, $d, 0, 90)
  $path.AddArc($rect.X, $rect.Bottom - $d, $d, $d, 90, 90)
  $path.CloseFigure()

  $grad = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
    (New-Object System.Drawing.Point(12, 12)),
    (New-Object System.Drawing.Point(244, 244)),
    [System.Drawing.Color]::FromArgb(255, 37, 99, 235),
    [System.Drawing.Color]::FromArgb(255, 14, 165, 233)
  )
  $g.FillPath($grad, $path)

  $pen = New-Object System.Drawing.Pen([System.Drawing.Color]::White, 18)
  $pen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
  $pen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
  $pen.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Round
  $g.DrawLine($pen, 58, 128, 118, 128)
  $g.DrawBezier($pen, 114, 128, 138, 128, 142, 84, 186, 84)
  $g.DrawBezier($pen, 114, 128, 138, 128, 142, 172, 186, 172)

  $whiteBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::White)
  $greenBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 110, 231, 183))
  $g.FillEllipse($whiteBrush, 42, 112, 32, 32)
  $g.FillEllipse($whiteBrush, 174, 66, 36, 36)
  $g.FillEllipse($greenBrush, 174, 154, 36, 36)

  $ms = New-Object System.IO.MemoryStream
  $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
  $pngBytes = $ms.ToArray()
  $g.Dispose(); $bmp.Dispose(); $grad.Dispose(); $pen.Dispose(); $whiteBrush.Dispose(); $greenBrush.Dispose(); $path.Dispose(); $ms.Dispose()

  $icoMs = New-Object System.IO.MemoryStream
  $bw = New-Object System.IO.BinaryWriter($icoMs)
  $bw.Write([UInt16]0); $bw.Write([UInt16]1); $bw.Write([UInt16]1)
  $bw.Write([Byte]0); $bw.Write([Byte]0); $bw.Write([Byte]0); $bw.Write([Byte]0)
  $bw.Write([UInt16]1); $bw.Write([UInt16]32)
  $bw.Write([UInt32]$pngBytes.Length); $bw.Write([UInt32]22)
  $bw.Write($pngBytes); $bw.Flush()
  [System.IO.File]::WriteAllBytes($icoPath, $icoMs.ToArray())
  $bw.Dispose(); $icoMs.Dispose()
}

# Compile GUI launcher .exe using built-in Windows .NET Framework C# compiler
$csc = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path $csc)) {
  $csc = 'C:\Windows\Microsoft.NET\Framework\v4.0.30319\csc.exe'
}
if (-not (Test-Path $csc)) {
  throw '未找到 Windows 内置 C# 编译器 (csc.exe)'
}

& $csc /nologo /optimize+ /target:winexe /platform:anycpu /win32icon:$icoPath /out:$exePath /reference:System.Windows.Forms.dll $csPath
if ($LASTEXITCODE -ne 0) {
  throw '编译 Clash分流助手.exe 失败'
}
Write-Host "Build succeeded: $exePath"

if ($CreateShortcut) {
  $desktop = [Environment]::GetFolderPath('Desktop')
  $lnkPath = Join-Path $desktop 'Clash 分流助手.lnk'
  $shell = New-Object -ComObject WScript.Shell
  $sc = $shell.CreateShortcut($lnkPath)
  $sc.TargetPath = $exePath
  $sc.WorkingDirectory = $dir
  $sc.IconLocation = "$exePath,0"
  $sc.Description = 'Clash 分流助手 - 网址分流诊断与一键改线'
  $sc.Save()
  Write-Host "Desktop shortcut created: $lnkPath"
}
