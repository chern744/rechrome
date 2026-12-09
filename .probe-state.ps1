$ErrorActionPreference = 'Continue'

Write-Host '=== Chrome User Data profiles ==='
$ud = Join-Path $env:LOCALAPPDATA 'Google\Chrome\User Data'
if (-not (Test-Path $ud)) { Write-Host 'NO Chrome User Data dir'; exit 0 }
Get-ChildItem $ud -Directory | ForEach-Object { Write-Host $_.Name }

Write-Host ''
Write-Host '=== Local State os_crypt ==='
$j = Get-Content (Join-Path $ud 'Local State') -Raw | ConvertFrom-Json
Write-Host ('encrypted_key present: ' + [bool]$j.os_crypt.encrypted_key)
Write-Host ('app_bound_encrypted_key present: ' + [bool]$j.os_crypt.app_bound_encrypted_key)

Write-Host ''
Write-Host '=== Cookie DB encryption versions (first 4KB of each Cookies file) ==='
Get-ChildItem $ud -Directory | ForEach-Object {
  $ck = Join-Path $_.FullName 'Network\Cookies'
  if (Test-Path $ck) {
    $bytes = [IO.File]::ReadAllBytes($ck)
    $head = [Text.Encoding]::ASCII.GetString($bytes[0..([Math]::Min(4095, $bytes.Length - 1))])
    $v10 = ([regex]::Matches($head, 'v10')).Count
    $v20 = ([regex]::Matches($head, 'v20')).Count
    Write-Host ($_.Name + ': v10=' + $v10 + ' v20=' + $v20 + ' size=' + $bytes.Length)
  }
}

Write-Host ''
Write-Host '=== ReChrome cookie store ==='
$rc = Join-Path $env:APPDATA 'ReChrome\Partitions\rechrome\Network\Cookies'
Write-Host ('ReChrome cookies db exists: ' + (Test-Path $rc))
if (Test-Path $rc) {
  $bytes = [IO.File]::ReadAllBytes($rc)
  $head = [Text.Encoding]::ASCII.GetString($bytes[0..([Math]::Min(4095, $bytes.Length - 1))])
  Write-Host ('v10 count=' + ([regex]::Matches($head, 'v10')).Count + ' size=' + $bytes.Length)
}

Write-Host ''
Write-Host '=== Windows App Bound key check (who can decrypt) ==='
$svc = Get-Service -Name 'AppInfo' -ErrorAction SilentlyContinue
Write-Host ('AppInfo service: ' + $(if ($svc) { $svc.Status } else { 'not found' }))

Write-Host ''
Write-Host '=== Chrome running? ==='
Write-Host ('chrome processes: ' + (Get-Process chrome -ErrorAction SilentlyContinue | Measure-Object).Count)