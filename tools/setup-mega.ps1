# Shadow cloud setup - Mega (20 GB free)
#
# Creates (or updates) the "mega" remote in rclone, with the password stored scrambled
# (rclone obscure) and HTTPS transfers, then verifies the login. Nothing here is written
# to the repository: the login lives in %APPDATA%\rclone\rclone.conf on this computer.
#
# Run tools\setup-mega.cmd (double-click) or:
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools\setup-mega.ps1
$ErrorActionPreference = 'Stop'

# ---- find rclone: RCLONE_PATH, ShadowTools, Program Files, then PATH ----
$candidates = @()
if ($env:RCLONE_PATH) { $candidates += $env:RCLONE_PATH }
if ($env:LOCALAPPDATA) { $candidates += (Join-Path $env:LOCALAPPDATA 'ShadowTools\rclone.exe') }
if ($env:ProgramFiles) { $candidates += (Join-Path $env:ProgramFiles 'rclone\rclone.exe') }
$rc = $candidates | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
if (-not $rc) {
  $found = Get-Command rclone.exe -ErrorAction SilentlyContinue
  if ($found) { $rc = $found.Source }
}
if (-not $rc) {
  Write-Host ''
  Write-Host ' rclone was not found.' -ForegroundColor Red
  Write-Host ' Install it first:  winget install Rclone.Rclone'
  Write-Host ' (or put rclone.exe in %LOCALAPPDATA%\ShadowTools and run this again)'
  exit 1
}

$conf = Join-Path $env:APPDATA 'rclone\rclone.conf'
$env:RCLONE_CONFIG = $conf
New-Item -ItemType Directory -Path (Split-Path $conf) -Force | Out-Null

Write-Host ''
Write-Host ' Shadow cloud setup - Mega (20 GB free)' -ForegroundColor Cyan
Write-Host ' --------------------------------------' -ForegroundColor Cyan
Write-Host " rclone: $rc"
Write-Host ' If you do not have an account yet, create one free at https://mega.nz'
Write-Host ''

$email = (Read-Host ' Mega email').Trim()
if (-not $email) { Write-Host ' No email entered.' -ForegroundColor Red; exit 1 }

$secure = Read-Host ' Mega password (nothing shows while you type - that is normal)' -AsSecureString
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try { $plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) }
finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
if (-not $plain) { Write-Host ' No password entered.' -ForegroundColor Red; exit 1 }

Write-Host ''
Write-Host ' Saving the login (scrambled) and signing in to Mega...'
$obscured = (& $rc obscure $plain 2>&1 | Out-String).Trim()
$plain = $null
if (-not $obscured -or $LASTEXITCODE -ne 0) {
  Write-Host ' rclone could not scramble the password:' -ForegroundColor Red
  Write-Host "   $obscured"
  exit 1
}

& $rc config create mega mega "user=$email" "pass=$obscured" use_https=true 2>&1 | Out-Null

$out = (& $rc lsd mega: --max-depth 1 2>&1 | Out-String).Trim()
if ($LASTEXITCODE -ne 0) {
  Write-Host ''
  Write-Host ' Mega refused the login:' -ForegroundColor Red
  ($out -split "`r?`n" | Where-Object { $_ }) | ForEach-Object { Write-Host "   $_" }
  Write-Host ''
  Write-Host ' Most common causes:' -ForegroundColor Yellow
  Write-Host '  - wrong email or password'
  Write-Host '  - two-factor is ON: turn it off in Mega > Settings > Security, then run this again'
  Write-Host '    (rclone cannot keep a 2-factor login alive)'
  Write-Host '  - the account has never been opened at mega.nz in a browser'
  exit 1
}

Write-Host ''
Write-Host ' SUCCESS - your Mega account is connected.' -ForegroundColor Green
if ($out) {
  Write-Host ' Folders in the account:'
  ($out -split "`r?`n" | Where-Object { $_ }) | Select-Object -First 10 | ForEach-Object { Write-Host "   $_" }
} else {
  Write-Host ' The account is empty - Shadow will create its archive folders automatically.'
}
Write-Host ''
Write-Host ' Next: add this to config.env and restart Shadow:'
Write-Host '   CLOUD_REMOTE=mega:Shadow'
Write-Host '   CLOUD_KEEP_DAYS=7'
exit 0
