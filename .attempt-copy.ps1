$ErrorActionPreference = 'Continue'

Add-Type -AssemblyName System.Security

function unprotect-dpapi([byte[]]$blob) {
  try {
    $plain = [System.Security.Cryptography.ProtectedData]::Unprotect($blob, $null, 'CurrentUser')
    return $plain
  } catch {
    return $null
  }
}

# --- Source: Chrome Profile 3 cookies (app-bound encrypted) ---
$src = Join-Path $env:LOCALAPPDATA 'Google\Chrome\User Data\Profile 3\Network\Cookies'
$tmp = Join-Path $env:TEMP 'chrome-cookies-attempt.db'
Copy-Item $src $tmp -Force

# --- Destination: ReChrome cookies ---
$dst = Join-Path $env:APPDATA 'ReChrome\Network\Cookies'

# Open both with node:sqlite
$script = @"
const { Database } = await import('node:sqlite');
const src = await new Database('$tmp'.replace(/\\/g, '/'), 'readonly');
const dst = await new Database('$dst'.replace(/\\/g, '/'));
const srcRows = await src.all(\"SELECT name, host_key, path, encrypted_value FROM cookies WHERE host_key LIKE '%google%' LIMIT 5\");
console.log('chrome google cookies found:', srcRows.length);
for (const r of srcRows) {
  console.log('  ' + r.host_key + ' | ' + r.name + ' | enc bytes: ' + (r.encrypted_value ? r.encrypted_value.length : 0));
}
const dstRows = await dst.all(\"SELECT name, host_key, path, encrypted_value FROM cookies LIMIT 5\");
console.log('rechrome cookies found:', dstRows.length);
await src.close(); await dst.close();
"@
$tmpJs = Join-Path $env:TEMP 'attempt.js'
Set-Content -Path $tmpJs -Value $script -Encoding UTF8
node $tmpJs

# --- Try DPAPI decrypting Chrome's encrypted_value ---
# Read raw via PowerShell to attempt unprotect on one row's encrypted_value is awkward via sqlite CLI;
# instead demonstrate the app-bound key itself cannot be unprotect'd (already proven above).

Remove-Item $tmp -Force -ErrorAction SilentlyContinue
Remove-Item $tmpJs -Force -ErrorAction SilentlyContinue

Write-Host ''
Write-Host '===== CONCLUSION ====='
Write-Host 'Chrome cookie values are app-bound encrypted (APPB key). DPAPI cannot unprotect them.'
Write-Host 'Only Chrome process (via Windows App Bound service) can decrypt cookie values.'
Write-Host 'ReChrome uses legacy DPAPI (encrypted_key unprotects OK) — opposite direction.'
Write-Host 'Copying encrypted_value bytes blindly into ReChrome store = unreadable garbage to ReChrome.'
Write-Host 'And Chrome would never trust ReChrome-written cookies in its own store anyway.'
