<#
.SYNOPSIS
  Runs one migration SQL file against the development (stage/LIMS) database named under Stage in sources.psd1.
  Use it instead of sqlcmd: it understands the sqlcmd commands our files use (GO, :r, :setvar, :on error).

.DESCRIPTION
  * Connects with Windows authentication to Stage.Server / Stage.Database only. It refuses a Stage entry that
    looks like a legacy database, so it cannot be pointed at FASDATA, FASRETIRE or Zaphod by mistake.
  * PRINT messages and every result set are shown on screen and saved in a new folder under
    migration\out\runs\<date-time>-<file>\ : log.txt plus one CSV per result set. migration\out is git-ignored.
  * Stops at the first error and says which file and line it came from.

.PARAMETER ConfigPath  migration\config\sources.psd1
.PARAMETER File        The .sql file to run, e.g. ..\sql\010_check_stage.sql or ..\sql\run_all.sql
.PARAMETER MaxRows     Rows of each result set to show on screen (all rows always go to the CSV). Default 40.
.PARAMETER OutDir      Parent folder for the run folders (default: migration\out\runs).

.EXAMPLE
  cd "C:\Users\<you>\Desktop\MHL LIMS\migration\scripts"
  powershell -ExecutionPolicy Bypass -File .\Invoke-SqlFile.ps1 -ConfigPath ..\config\sources.psd1 -File ..\sql\010_check_stage.sql
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)] [string] $ConfigPath,
    [Parameter(Mandatory)] [string] $File,
    [int] $MaxRows = 40,
    [string] $OutDir
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# Worked out here, not as a param() default: Windows PowerShell 5.1 can leave $PSScriptRoot empty there.
$here = $PSScriptRoot
if (-not $here) { try { $here = Split-Path -Parent $MyInvocation.MyCommand.Path } catch { $here = $null } }
if (-not $here) { $here = (Get-Location).Path }
. (Join-Path $here 'MigrationCommon.ps1')

$config = Import-PowerShellDataFile -Path $ConfigPath
$target = Get-StageTarget $config
if (-not (Test-Path -LiteralPath $File -PathType Leaf)) { throw "SQL file not found: $File" }
$File = (Resolve-Path -LiteralPath $File).Path
if (-not $OutDir) { $OutDir = Join-Path $here '..\out\runs' }
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$OutDir = (Resolve-Path -LiteralPath $OutDir).Path

try { $cn = New-StageConnection $target.Server $target.Database 'MHL-LIMS-migration-sql' }
catch {
    $sqlEx = Get-InnerSqlException $_.Exception
    if ($sqlEx -and $sqlEx.Number -eq 4060) {
        throw "Database $($target.Database) does not exist on $($target.Server) (or you cannot open it). Run Initialize-StageDatabase.ps1 first."
    }
    throw
}
try {
    $cmd = $cn.CreateCommand()
    $cmd.CommandText = "SELECT @@SERVERNAME, DB_NAME(), SUSER_SNAME(), CAST(SERVERPROPERTY('ProductVersion') AS nvarchar(40))"
    $rd = $cmd.ExecuteReader(); [void]$rd.Read()
    Write-Host ("Connected to {0} / {1} as {2} (SQL Server {3})" -f $rd.GetValue(0), $rd.GetValue(1), $rd.GetValue(2), $rd.GetValue(3)) -ForegroundColor Green
    $rd.Dispose()

    $runDir = New-RunDirectory $OutDir $File
    Invoke-SqlcmdScript $cn $File $runDir $MaxRows
}
finally { $cn.Dispose() }
