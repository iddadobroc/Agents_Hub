# Creates the "Agents Hub" desktop shortcut (with its icon) that opens Mission Control.
$root = Split-Path -Parent $PSScriptRoot
$assets = Join-Path $root "assets"
New-Item -ItemType Directory -Force $assets | Out-Null
$ico = Join-Path $assets "agents-hub.ico"

# Icon: 256x256 PNG drawn with System.Drawing, wrapped in an .ico container.
Add-Type -AssemblyName System.Drawing
$size = 256
$bmp = New-Object System.Drawing.Bitmap $size, $size
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = "AntiAlias"
$g.Clear([System.Drawing.Color]::Transparent)
$path = New-Object System.Drawing.Drawing2D.GraphicsPath
$r = 56
$path.AddArc(0, 0, $r, $r, 180, 90); $path.AddArc($size - $r, 0, $r, $r, 270, 90)
$path.AddArc($size - $r, $size - $r, $r, $r, 0, 90); $path.AddArc(0, $size - $r, $r, $r, 90, 90); $path.CloseFigure()
$g.FillPath((New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 27, 27, 25))), $path)
# Three orbiting dots (Claude orange, Grok indigo, Grok green) around a hub.
$colors = @([System.Drawing.Color]::FromArgb(255, 217, 119, 87), [System.Drawing.Color]::FromArgb(255, 99, 102, 241), [System.Drawing.Color]::FromArgb(255, 15, 157, 118))
$pen = New-Object System.Drawing.Pen ([System.Drawing.Color]::FromArgb(110, 255, 255, 255)), 7
$g.DrawEllipse($pen, 58, 58, 140, 140)
for ($i = 0; $i -lt 3; $i++) {
  $a = (-90 + 120 * $i) * [Math]::PI / 180
  $x = 128 + 70 * [Math]::Cos($a); $y = 128 + 70 * [Math]::Sin($a)
  $g.FillEllipse((New-Object System.Drawing.SolidBrush $colors[$i]), $x - 26, $y - 26, 52, 52)
}
$g.FillEllipse((New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::White)), 108, 108, 40, 40)
$g.Dispose()
$ms = New-Object System.IO.MemoryStream
$bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
$png = $ms.ToArray()
$fs = [System.IO.File]::Create($ico)
$bw = New-Object System.IO.BinaryWriter $fs
$bw.Write([UInt16]0); $bw.Write([UInt16]1); $bw.Write([UInt16]1)            # ICONDIR
$bw.Write([Byte]0); $bw.Write([Byte]0); $bw.Write([Byte]0); $bw.Write([Byte]0) # 256x256, no palette
$bw.Write([UInt16]1); $bw.Write([UInt16]32); $bw.Write([UInt32]$png.Length); $bw.Write([UInt32]22)
$bw.Write($png)
$bw.Close()

# Shortcut on the desktop.
$desktop = [Environment]::GetFolderPath("Desktop")
$lnk = Join-Path $desktop "Agents Hub.lnk"
$shell = New-Object -ComObject WScript.Shell
$s = $shell.CreateShortcut($lnk)
$s.TargetPath = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
$s.Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$root\scripts\start-hub.ps1`""
$s.WorkingDirectory = $root
$s.IconLocation = "$ico,0"
$s.Description = "Agents Hub - Mission Control"
$s.WindowStyle = 7
$s.Save()
Write-Output "Shortcut created: $lnk"
