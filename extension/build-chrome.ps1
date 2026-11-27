# Build Chrome extension zip
$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $ScriptDir

# 1. Build sidebar-app
Set-Location sidebar-app
npm run build
Set-Location $ScriptDir

# 2. Prepare Chrome package with manifest.json
$TempDir = "$ScriptDir/temp_chrome"
Remove-Item -Path $TempDir -Recurse -Force -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Path $TempDir | Out-Null

Copy-Item -Path * -Destination $TempDir -Recurse -Exclude "sidebar-app", "*.ps1", "*.sh", "*.zip", ".gitignore", "temp_chrome", "manifest.firefox.json", "manifest.json.chrome-bak"

# Strip localhost / 127.0.0.1 permissions and content scripts from production build
node -e "const fs=require('fs'),p=process.argv[1],m=JSON.parse(fs.readFileSync(p,'utf8')),isProd=u=>!/^https?:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/.test(u);if(m.host_permissions)m.host_permissions=m.host_permissions.filter(isProd);if(m.permissions)m.permissions=m.permissions.filter(isProd);if(m.content_scripts)m.content_scripts.forEach(c=>{c.matches=c.matches.filter(isProd);});fs.writeFileSync(p,JSON.stringify(m,null,2)+'\n');" "$TempDir/manifest.json"
if ($LASTEXITCODE -ne 0) { throw "Failed to strip localhost entries from Chrome manifest.json" }

New-Item -ItemType Directory -Path "$TempDir/sidebar-app" | Out-Null
Copy-Item -Path sidebar-app/* -Destination "$TempDir/sidebar-app" -Recurse -Exclude "node_modules", "src"

$DestZip = Join-Path (Split-Path -Parent $ScriptDir) "meetmaxxing-chrome.zip"
Remove-Item -Path $DestZip -Force -ErrorAction SilentlyContinue
Compress-Archive -Path "$TempDir/*" -DestinationPath $DestZip -Force
Remove-Item -Path $TempDir -Recurse -Force

Write-Host "Chrome extension zip: $DestZip"
