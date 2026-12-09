$ErrorActionPreference = 'Continue'

# Copy the live Chrome cookie DB to a temp location (SQLite WAL mode; copy all three files)
$ud = Join-Path $env:LOCALAPPDATA 'Google\Chrome\User Data'
$src = Join-Path $ud 'Profile 3\Network'
$dst = Join-Path $env:TEMP 'chrome-ck-probe'
New-Item -ItemType Directory -Path $dst -Force | Out-Null
foreach ($f in 'Cookies', 'Cookies-journal', 'Cookies-wal') {
  $p = Join-Path $src $f
  if (Test-Path $p) { Copy-Item $p (Join-Path $dst $f) -Force }
}
Write-Host ('copied to ' + $dst)

@'
const { Database } = await import('node:sqlite');
const db = new Database(process.argv[2], { readonly: true });

const rows = db.prepare("SELECT name, host_key, encrypted_value FROM cookies WHERE host_key LIKE '%google%' LIMIT 8").all();
console.log('google cookie rows:', rows.length);
for (const r of rows) {
  const ev = r.encrypted_value || Buffer.alloc(0);
  const prefix = ev.slice(0, 3).toString('latin1');
  console.log(`  ${r.name} | ${r.host_key} | prefix=${prefix || '(empty)'} | bytes=${ev.length}`);
}

const all = db.prepare('SELECT COUNT(*) AS c FROM cookies').all();
console.log('total cookie rows:', all[0].c);

const versions = db.prepare("SELECT host_key, name, encrypted_value FROM cookies LIMIT 30").all();
const counts = {};
for (const r of versions) {
  const p = (r.encrypted_value || Buffer.alloc(0)).slice(0, 3).toString('latin1');
  counts[p || '(none)'] = (counts[p || '(none)'] || 0) + 1;
}
console.log('prefix distribution (first 30):', JSON.stringify(counts));
db.close();
'@ | Set-Content -Path (Join-Path $env:TEMP 'probe-ck.mjs') -Encoding UTF8

node (Join-Path $env:TEMP 'probe-ck.mjs') (Join-Path $dst 'Cookies')