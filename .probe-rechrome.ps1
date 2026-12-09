$ErrorActionPreference = 'Continue'

# ReChrome profile location (Electron default: AppData/Roaming/ReChrome)
$base = Join-Path $env:APPDATA 'ReChrome'
Write-Host "ReChrome AppData base: $base exists: $(Test-Path $base)"
if (Test-Path $base) {
  Get-ChildItem $base | Where-Object { $_.PSIsContainer } | ForEach-Object {
    Write-Host "  profile dir: $($_.Name)"
    foreach ($f in 'Cookies', 'Network\Cookies') {
      $p = Join-Path $_.FullName $f
      Write-Host "    $f exists: $(Test-Path $p) size: $(if (Test-Path $p) { (Get-Item $p).Length } else { 'n/a' })"
    }
  }
}

# Check ReChrome's Local State for os_crypt keys
$lstate = Join-Path $base 'Local State'
Write-Host "ReChrome Local State: $lstate exists: $(Test-Path $lstate)"
if (Test-Path $lstate) {
  $j = Get-Content $lstate -Raw | ConvertFrom-Json -ErrorAction SilentlyContinue
  if ($j) {
    Write-Host "os_crypt keys: $(if ($j.os_crypt) { $j.os_crypt.PSObject.Properties.Name -join ', ' } else { 'none' })"
  }
}
