$ErrorActionPreference = 'Continue'

$ud = Join-Path $env:LOCALAPPDATA 'Google\Chrome\User Data'
$lstate = Join-Path $ud 'Local State'
$j = Get-Content $lstate -Raw | ConvertFrom-Json

# --- 1. legacy DPAPI key (v10 cookies) ---
$enc = [Convert]::FromBase64String($j.os_crypt.encrypted_key)
Write-Host "encrypted_key bytes=$($enc.Length) prefix=$([Text.Encoding]::ASCII.GetString($enc[0..4]))"
$blob = $enc[5..($enc.Length - 1)]
try {
  Add-Type -AssemblyName System.Security
  $plain = [System.Security.Cryptography.ProtectedData]::Unprotect($blob, $null, 'CurrentUser')
  Write-Host "DPAPI unprotect OK -> key length $($plain.Length) bytes"
  [IO.File]::WriteAllBytes((Join-Path $env:TEMP 'ck_vplain.bin'), $plain)
} catch {
  Write-Host "DPAPI unprotect FAILED: $($_.Exception.Message)"
}

# --- 2. app-bound key (v20 cookies) ---
$abe = [Convert]::FromBase64String($j.os_crypt.app_bound_encrypted_key)
Write-Host "app_bound_encrypted_key bytes=$($abe.Length) prefix=$([Text.Encoding]::ASCII.GetString($abe[0..3]))"
try {
  $abePlain = [System.Security.Cryptography.ProtectedData]::Unprotect($abe[4..($abe.Length - 1)], $null, 'CurrentUser')
  Write-Host "ABE unprotect unexpectedly OK -> $($abePlain.Length) bytes"
} catch {
  Write-Host "ABE unprotect FAILED: $($_.Exception.GetType().Name): $($_.Exception.Message)"
}

# --- 3. what encryption version are the cookies actually using? ---
$db = Join-Path $ud 'Profile 3\Network\Cookies'
$tmp = Join-Path $env:TEMP 'ck-copy.db'
Copy-Item $db $tmp -Force
$b = [IO.File]::ReadAllBytes($tmp)
$s = [Text.Encoding]::Latin1.GetString($b)
Write-Host "cookies db size=$($b.Length)"
foreach ($p in 'v10', 'v20', 'v11') {
  Write-Host "  prefix $p occurrences: $(([regex]::Matches($s, [regex]::Escape($p))).Count)"
}
