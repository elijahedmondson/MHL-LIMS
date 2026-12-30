<#
.SYNOPSIS
  Sets up the development database for the migration: creates it on the development server if it does not
  exist, builds the LIMS schema (db\deploy_all.sql) and the migration's support objects (migration\sql\000_support.sql).

.DESCRIPTION
  Uses Stage.Server and Stage.Database from sources.psd1 (for MHL: fr-s-cs-db-05d.nih.gov / MhlLims_Dev).
  * New database: created with the server's default file locations, SIMPLE recovery (so the transaction log does
    not keep every bulk load) and the server's own compatibility level, and marked as made by this script
    (database extended property MhlLimsCreatedBy).
  * The schema is built once; when db\deploy_all.sql finishes, the database is marked MhlLimsSchema. Later runs
    see the mark and run db\upgrade.sql instead, which applies schema changes added since (every script in it can
    be run any number of times), then re-run 000_support.sql (also repeatable).
  * A database with tables but no MhlLimsSchema mark (a build that failed half way, or someone else's database)
    is never built on: the script stops and says what to do.
  * -Recreate drops the database first and builds it again (asks you to type its name). Use it after a failed
    build, or to start a fresh rehearsal before the full-size load. It only drops a database this script created.
  It never touches the legacy databases: it refuses a Stage entry named like FASDATA, FASRETIRE or Zaphod.

.PARAMETER ConfigPath  migration\config\sources.psd1
.PARAMETER Recreate    Drop and rebuild the development database (asks for confirmation).
.PARAMETER Database    Use this database name instead of Stage.Database, on the same Stage server. For the application
                       build database, e.g. -Database MhlLims_App: it gets the LIMS schema and seed data only (no
                       migration support objects from 000_support.sql, no legacy copies). The same safety checks apply
                       to the name.

.EXAMPLE
  cd "C:\Users\<you>\Desktop\MHL LIMS\migration\scripts"
  powershell -ExecutionPolicy Bypass -File .\Initialize-StageDatabase.ps1 -ConfigPath ..\config\sources.psd1
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\Initialize-StageDatabase.ps1 -ConfigPath ..\config\sources.psd1 -Database MhlLims_App
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)] [string] $ConfigPath,
    [switch] $Recreate,
    [string] $Database
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$here = $PSScriptRoot
if (-not $here) { try { $here = Split-Path -Parent $MyInvocation.MyCommand.Path } catch { $here = $null } }
if (-not $here) { $here = (Get-Location).Path }
. (Join-Path $here 'MigrationCommon.ps1')

$config = Import-PowerShellDataFile -Path $ConfigPath
$forMigration = $true
if ($Database -and $config.ContainsKey('Stage') -and $config.Stage) {
    $forMigration = ($Database -ieq [string]$config.Stage['Database'])
    $config.Stage['Database'] = $Database
}
$target = Get-StageTarget $config
$db = $target.Database                       # validated: letters, digits, underscore only
$deployFile = (Resolve-Path -LiteralPath (Join-Path $here '..\..\db\deploy_all.sql')).Path
$upgradeFile = (Resolve-Path -LiteralPath (Join-Path $here '..\..\db\upgrade.sql')).Path
$supportFile = (Resolve-Path -LiteralPath (Join-Path $here '..\sql\000_support.sql')).Path
$outRoot = Join-Path $here '..\out\runs'
New-Item -ItemType Directory -Force -Path $outRoot | Out-Null
$outRoot = (Resolve-Path -LiteralPath $outRoot).Path

function Invoke-Scalar($cn, [string] $sql, [hashtable] $params) {
    $cmd = $cn.CreateCommand(); $cmd.CommandText = $sql; $cmd.CommandTimeout = 600
    if ($params) { foreach ($k in $params.Keys) { [void]$cmd.Parameters.AddWithValue($k, $params[$k]) } }
    return $cmd.ExecuteScalar()
}
function Invoke-NonQuery($cn, [string] $sql) {
    $cmd = $cn.CreateCommand(); $cmd.CommandText = $sql; $cmd.CommandTimeout = 600
    [void]$cmd.ExecuteNonQuery()
}

Write-Host "== Development database $($target.Server) / $db" -ForegroundColor Cyan

# ---- 1. server checks and the database itself (connected to master) ----
function Get-DbMark($cn, [string] $dbName, [string] $mark) {
    # Database-level extended property; $null when absent. $dbName is validated (letters, digits, underscore).
    return Invoke-Scalar $cn "SELECT CAST(value AS nvarchar(400)) FROM [$dbName].sys.extended_properties WHERE class = 0 AND name = @m" @{ '@m' = $mark }
}
$stamp = '{0} by {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm'), $env:USERNAME

$master = New-StageConnection $target.Server 'master' 'MHL-LIMS-migration-setup'
try {
    $major = [int](Invoke-Scalar $master "SELECT CAST(PARSENAME(CAST(SERVERPROPERTY('ProductVersion') AS nvarchar(40)), 4) AS int)" $null)
    $version = [string](Invoke-Scalar $master "SELECT CONCAT(CAST(SERVERPROPERTY('ProductVersion') AS nvarchar(40)), N' ', CAST(SERVERPROPERTY('Edition') AS nvarchar(100)))" $null)
    $login = [string](Invoke-Scalar $master 'SELECT SUSER_SNAME()' $null)
    Write-Host "   SQL Server $version, connected as $login"
    if ($major -lt 14) { throw "The LIMS scripts need SQL Server 2017 or later (this server is version $major). Ask C&SS which development server to use." }
    if ($major -lt 15) { Write-Warning 'The scripts were written for SQL Server 2019 or later; 2017 should work, but tell the LIMS team if a script fails.' }

    $exists = [int](Invoke-Scalar $master 'SELECT COUNT(*) FROM sys.databases WHERE name = @n' @{ '@n' = $db })

    if ($exists -and $Recreate) {
        $createdBy = Get-DbMark $master $db 'MhlLimsCreatedBy'
        if ($null -eq $createdBy -or $createdBy -is [System.DBNull]) {
            throw "Database $db on $($target.Server) was not created by Initialize-StageDatabase.ps1, so -Recreate will not drop it. Ask C&SS, or choose another Stage.Database name."
        }
        Write-Warning "This DROPS the database $db on $($target.Server) (created $createdBy), with everything loaded into it."
        $typed = Read-Host "Type the database name ($db) to drop and rebuild it, or press Enter to cancel"
        if ($typed -cne $db) { throw 'Cancelled: nothing was changed.' }
        try { Invoke-NonQuery $master "ALTER DATABASE [$db] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [$db];" }
        catch {
            $dropError = $_.Exception.Message
            try { Invoke-NonQuery $master "IF DB_ID(N'$db') IS NOT NULL ALTER DATABASE [$db] SET MULTI_USER" } catch { }
            throw "Could not drop $db ($dropError). Close other connections to it (SSMS, for example) and try again."
        }
        Write-Host "   dropped $db"
        $exists = 0
    }

    if (-not $exists) {
        Invoke-NonQuery $master "CREATE DATABASE [$db]"
        Invoke-NonQuery $master "ALTER DATABASE [$db] SET RECOVERY SIMPLE"
        if ($major -ge 13 -and $major -le 17) { Invoke-NonQuery $master ("ALTER DATABASE [$db] SET COMPATIBILITY_LEVEL = {0}" -f ($major * 10)) }
        $mk = $master.CreateCommand(); $mk.CommandTimeout = 600
        $mk.CommandText = "EXEC [$db].sys.sp_addextendedproperty @name = N'MhlLimsCreatedBy', @value = @v"
        [void]$mk.Parameters.AddWithValue('@v', "Initialize-StageDatabase.ps1 $stamp")
        [void]$mk.ExecuteNonQuery()
        Write-Host "   created $db (SIMPLE recovery)" -ForegroundColor Green
    }
    else {
        $recovery = [string](Invoke-Scalar $master 'SELECT recovery_model_desc FROM sys.databases WHERE name = @n' @{ '@n' = $db })
        Write-Host "   $db already exists (recovery model $recovery)"
        if ($recovery -ne 'SIMPLE') { Write-Warning "Recovery model is $recovery. For load rehearsals SIMPLE keeps the transaction log small: ALTER DATABASE [$db] SET RECOVERY SIMPLE." }
    }
}
finally { $master.Dispose() }

# ---- 2. the LIMS schema (once) and the migration support objects (every time) ----
$cn = New-StageConnection $target.Server $db 'MHL-LIMS-migration-setup'
try {
    $userTables = [int](Invoke-Scalar $cn 'SELECT COUNT(*) FROM sys.tables WHERE is_ms_shipped = 0' $null)
    $schemaMark = Invoke-Scalar $cn "SELECT CAST(value AS nvarchar(400)) FROM sys.extended_properties WHERE class = 0 AND name = N'MhlLimsSchema'" $null
    if ($null -ne $schemaMark -and -not ($schemaMark -is [System.DBNull])) {
        Write-Host "   LIMS schema already built ($schemaMark); applying schema changes added since (db\upgrade.sql)"
        try { Invoke-SqlcmdScript $cn $upgradeFile (New-RunDirectory $outRoot $upgradeFile) 20 }
        catch { throw "Applying the schema changes failed: $($_.Exception.Message) Send the log to the LIMS team." }
    }
    elseif ($userTables -gt 0) {
        throw "Database $db has $userTables tables but no finished LIMS schema: an earlier build stopped half way, or it is not this project's database. If Initialize-StageDatabase.ps1 created it, run again with -Recreate; otherwise choose another Stage.Database name."
    }
    else {
        try { Invoke-SqlcmdScript $cn $deployFile (New-RunDirectory $outRoot $deployFile) 20 }
        catch { throw "Building the LIMS schema failed: $($_.Exception.Message) Send the log to the LIMS team; after the fix, run again with -Recreate." }
        $mk = $cn.CreateCommand()
        $mk.CommandText = "EXEC sys.sp_addextendedproperty @name = N'MhlLimsSchema', @value = @v"
        [void]$mk.Parameters.AddWithValue('@v', "db\deploy_all.sql $stamp")
        [void]$mk.ExecuteNonQuery()
        Write-Host '   LIMS schema built' -ForegroundColor Green
    }
    if ($forMigration) { Invoke-SqlcmdScript $cn $supportFile (New-RunDirectory $outRoot $supportFile) 20 }
    else { Write-Host '   build database: migration support objects (000_support.sql) left out' }

    $cmd = $cn.CreateCommand()
    $cmd.CommandText = "SELECT s.name AS SchemaName, COUNT(*) AS Tables FROM sys.tables AS t JOIN sys.schemas AS s ON s.schema_id = t.schema_id WHERE t.is_ms_shipped = 0 GROUP BY s.name ORDER BY s.name"
    $rd = $cmd.ExecuteReader()
    $summary = New-Object System.Collections.Generic.List[string]
    while ($rd.Read()) { $summary.Add(('{0} {1}' -f $rd.GetString(0), $rd.GetInt32(1))) }
    $rd.Dispose()
    Write-Host ('   tables by schema: ' + ($summary -join ', '))
}
finally { $cn.Dispose() }

if (-not $forMigration) { Write-Host "Done. $db has the LIMS schema and seed data. Next: tools\dev\Invoke-LimsBuild.ps1 -Database $db (see README.md)." -ForegroundColor Green }
else { Write-Host "Done. Next: Copy-LegacyToStage.ps1 (see migration\README.md)." -ForegroundColor Green }
