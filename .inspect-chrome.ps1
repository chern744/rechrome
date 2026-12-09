$ErrorActionPreference = 'Continue'

# Find Chrome version
$exe = 'C:\Program Files\Google\Chrome\Application\chrome.exe'
Write-Host "chrome exists: $(Test-Path $exe)"
if (Test-Path $exe) {
  Write-Host "chrome version: $((Get-Item $exe).VersionInfo.ProductVersion)"
}

# Find Local State
$lstate = Join-Path $env:LOCALAPPDATA 'Google\Chrome\User Data\Local State'
Write-Host "Local State path: $lstate exists: $(Test-Path $lstate)"
if (Test-Path $lstate) {
  $j = Get-Content $lstate -Raw | ConvertFrom-Json
  Write-Host "Local State top-level keys: $($j.PSObject.Properties.Name -join ', ')"
  if ($j.PSObject.Properties.Name -contains 'os_crypt') {
    Write-Host "os_crypt keys: $($j.os_crypt.PSObject.Properties.Name -join ', ')"
  }
  # list profile dirs
  $ud = Join-Path $env:LOCALAPPDATA 'Google\Chrome\User Data'
  if (Test-Path $ud) {
    Write-Host "User Data dirs: $(Get-ChildItem $ud | Where-Object { $_.PSIsContainer } | Select-Object -ExpandProperty Name -join ', ')"
    foreach ($d in (Get-ChildItem $ud | Where-Object { $_.PSIsContainer })) {
      $cdb = Join-Path $d.FullName 'Network\Cookies'
      $odb = Join-Path $d.FullName 'Cookies'
      if (Test-Path $cdb) { Write-Host "  $($d.Name) Network\Cookies exists: $((Get-Item $cdb).Length) bytes" }
      elseif (Test-Path $odb) { Write-Host "  $($d.Name) Cookies exists: $((Get-Item $odb).Length) bytes" }
      else { Write-Host "  $($d.Name) no cookies db" }
    }
  }
}
