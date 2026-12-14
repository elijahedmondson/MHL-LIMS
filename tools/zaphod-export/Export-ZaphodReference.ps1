<#
.SYNOPSIS
  Runs export_zaphod_reference.sql against Zaphod (READ ONLY) and saves the JSON file that the pilot imports
  (Necropsy > Protocols > Import from Zaphod). No sqlcmd or SSMS needed.

.DESCRIPTION
  Connects with Windows authentication and ApplicationIntent=ReadOnly, runs the export query (SELECTs only;
  the script refuses to run the file if it contains any statement that changes data), and writes one UTF-8
  JSON file. By default the file goes to migration\out, which is git-ignored: it holds real Zaphod protocols,
  study numbers and titles, dictionaries and reference ranges. No investigator details are exported.

.PARAMETER ConfigPath  migration\config\sources.psd1; the server and database of the source named ZAPHOD are used.
.PARAMETER Server      Instead of ConfigPath: the Zaphod SQL Server.
.PARAMETER Database    Instead of ConfigPath: the Zaphod database name.
.PARAMETER OutFile     Where to save the JSON (default: migration\out\zaphod-export.json).

.EXAMPLE
  cd "C:\Users\<you>\Desktop\MHL LIMS"
  powershell -ExecutionPolicy Bypass -File .\tools\zaphod-export\Export-ZaphodReference.ps1 -ConfigPath .\migration\config\sources.psd1
#>
[CmdletBinding()]
param(
    [string] $ConfigPath,
    [string] $Server,
    [string] $Database,
    [string] $OutFile
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# Worked out here, not as a param() default: Windows PowerShell 5.1 can leave $PSScriptRoot empty there.
$here = $PSScriptRoot
if (-not $here) { try { $here = Split-Path -Parent $MyInvocation.MyCommand.Path } catch { $here = $null } }
if (-not $here) { $here = (Get-Location).Path }

if ($ConfigPath) {
    $config = Import-PowerShellDataFile -Path $ConfigPath
    $z = $config.Sources | Where-Object { $_['Name'] -eq 'ZAPHOD' } | Select-Object -First 1
    if (-not $z) { throw "No source named ZAPHOD in $ConfigPath" }
    if (-not $Server)   { $Server = $z['Server'] }
    if (-not $Database) { $Database = $z['Database'] }
}
if (-not $Server -or -not $Database) { throw 'Give -ConfigPath (migration\config\sources.psd1), or both -Server and -Database.' }
if (-not $OutFile) { $OutFile = Join-Path $here '..\..\migration\out\zaphod-export.json' }

$sqlPath = Join-Path $here 'export_zaphod_reference.sql'
$sql = [System.IO.File]::ReadAllText($sqlPath)

# Safety net: this export must only read. Ignore comments, then refuse anything that changes data or objects.
$code = [regex]::Replace($sql, '/\*[\s\S]*?\*/', ' ')
$code = [regex]::Replace($code, '--[^\r\n]*', ' ')
$m = [regex]::Match($code, '(?i)\b(INSERT|UPDATE|DELETE|MERGE|DROP|ALTER|CREATE|TRUNCATE|EXEC|EXECUTE|GRANT|REVOKE|DENY|BACKUP|RESTORE|INTO)\b')
if ($m.Success) { throw "Refusing to run $sqlPath : it contains '$($m.Value)'. The export must only read." }

$csb = New-Object System.Data.SqlClient.SqlConnectionStringBuilder
$csb['Data Source'] = $Server
$csb['Initial Catalog'] = $Database
$csb['Integrated Security'] = $true          # Windows authentication only
$csb['ApplicationIntent'] = 'ReadOnly'
$csb['Application Name'] = 'MHL-LIMS-zaphod-reference-export'
$csb['Connect Timeout'] = 30
$csb['Encrypt'] = $true
$csb['TrustServerCertificate'] = $true

Write-Host "== Zaphod reference export: $Server / $Database" -ForegroundColor Cyan
$cn = New-Object System.Data.SqlClient.SqlConnection($csb.ConnectionString)
$cn.Open()
try {
    $cmd = $cn.CreateCommand()
    $cmd.CommandText = $sql
    $cmd.CommandTimeout = 600
    $json = $cmd.ExecuteScalar()
}
finally { $cn.Dispose() }

if ($null -eq $json -or $json -is [System.DBNull] -or [string]::IsNullOrWhiteSpace([string]$json)) { throw 'The export returned nothing.' }
$json = [string]$json
if (-not $json.TrimStart().StartsWith('{') -or $json.IndexOf('"zaphod-reference-export"') -lt 0) {
    throw 'The export did not return the expected JSON document.'
}

$dir = Split-Path -Parent $OutFile
if ($dir) { New-Item -ItemType Directory -Force -Path $dir | Out-Null; $dir = (Resolve-Path -LiteralPath $dir).Path } else { $dir = (Get-Location).Path }
$full = Join-Path $dir (Split-Path -Leaf $OutFile)
[System.IO.File]::WriteAllText($full, $json, (New-Object System.Text.UTF8Encoding($false)))

Write-Host ("   {0:N0} KB written to {1}" -f [math]::Ceiling($json.Length / 1024), $full)
Write-Host 'Done. In the pilot: Necropsy > Protocols > Import > From Zaphod, choose this file, check the preview, then Import.' -ForegroundColor Green
