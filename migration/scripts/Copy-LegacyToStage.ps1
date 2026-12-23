<#
.SYNOPSIS
  Step 2 of the legacy migration: copy legacy tables, unchanged, into the stage schema of the LIMS
  development database.

.DESCRIPTION
  * Source databases are opened read-only (Windows authentication, ApplicationIntent=ReadOnly) and only
    SELECT * is run against them.
  * Each legacy table is copied into stage.<StageName> in the LIMS database. If the stage table does not
    exist it is created from the source's own column definitions, so the copy never depends on guesses
    about the legacy schema. The extra columns _SourceDb, _LoadRunId and _LoadedAt are added.
  * Re-running replaces the rows of the same _SourceDb tag only (PROD and RETIRE copies of the same table
    can coexist in one stage table).
  * Every copy is logged in legacy.LoadRun (row counts per table).
  * Run sql\000_support.sql in the LIMS database first (it creates the stage schema and legacy.LoadRun usage).

.PARAMETER ConfigPath  Path to sources.psd1.
.PARAMETER Only        Optional source name(s) (PHL, PHLRETIRE, ZAPHOD). Several: separate with commas, "PHL,ZAPHOD".
.PARAMETER Table       Optional stage table name(s) (e.g. PHL_phl_request) to copy, separated with commas.
.PARAMETER Since       A smaller copy for a first rehearsal (yyyy-MM-dd): only PHL requests RECEIVED on or after this
                       date, plus the other requests that hold one of their MHL numbers (earlier requests for the same
                       animals), with their MHL numbers, tracking and charges; and only the Zaphod animals with the MHL
                       numbers of the requests received since the date, with their necropsy, pathology and bloodwork
                       records and their studies. Code tables,
                       investigators, NAS requests, dictionaries and protocols are copied whole. Leave it out for
                       the full copy. A later copy (with or without -Since) replaces the earlier one, table by table.
.PARAMETER WhatIf      Show what would be copied without writing anything.

.EXAMPLE
  .\Copy-LegacyToStage.ps1 -ConfigPath ..\config\sources.psd1 -Since 2026-08-31
.EXAMPLE
  .\Copy-LegacyToStage.ps1 -ConfigPath ..\config\sources.psd1 -Only ZAPHOD
#>
[CmdletBinding(SupportsShouldProcess)]
param(
    [Parameter(Mandatory)] [string] $ConfigPath,
    [string[]] $Only,
    [string[]] $Table,
    [string] $Since
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$here = $PSScriptRoot
if (-not $here) { try { $here = Split-Path -Parent $MyInvocation.MyCommand.Path } catch { $here = $null } }
if (-not $here) { $here = (Get-Location).Path }
. (Join-Path $here 'MigrationCommon.ps1')

$config = Import-PowerShellDataFile -Path $ConfigPath

# powershell.exe -File passes "PHL,ZAPHOD" as one string: split on commas so both forms work.
function Split-List([string[]] $values) {
    if (-not $values) { return @() }
    return @($values | ForEach-Object { $_ -split ',' } | ForEach-Object { $_.Trim() } | Where-Object { $_ })
}
$Only = Split-List $Only
$Table = Split-List $Table

$sinceDate = $null
if ($Since) {
    try { $sinceDate = [datetime]::ParseExact($Since.Trim(), 'yyyy-MM-dd', [System.Globalization.CultureInfo]::InvariantCulture) }
    catch { throw "-Since must be a date written yyyy-MM-dd, for example 2026-08-31 (got '$Since')." }
    if ($sinceDate -lt [datetime]'1990-01-01' -or $sinceDate -gt (Get-Date)) { throw "-Since $Since is outside 1990-01-01 .. today. Check the year." }
}

function New-Connection([string] $server, [string] $database, [bool] $readOnly, [string] $appName) {
    $csb = New-Object System.Data.SqlClient.SqlConnectionStringBuilder
    $csb['Data Source'] = $server
    $csb['Initial Catalog'] = $database
    $csb['Integrated Security'] = $true
    if ($readOnly) { $csb['ApplicationIntent'] = 'ReadOnly' }
    $csb['Application Name'] = $appName
    $csb['Connect Timeout'] = 30
    $csb['Encrypt'] = $true
    $csb['TrustServerCertificate'] = $true
    $cn = New-Object System.Data.SqlClient.SqlConnection($csb.ConnectionString)
    $cn.Open()
    return $cn
}

function Get-SubsetFilter([string] $sourceName, [string] $table, [string] $phlDb) {
    # WHERE clause (table alias x, parameter @since) for the -Since copy; $null = copy the whole table.
    $t = $table.ToLowerInvariant()
    # The PHL requests copied: those received since the date, plus every other request that holds one of their MHL
    # numbers (the animal's first request, earlier follow-ons, older work on the same blocks), so that Zaphod animals
    # can be matched to the request they were really necropsied on, as in a full copy.
    $reqSet = 'SELECT r.r_lab AS lab, r.r_req_id AS req FROM dbo.phl_request AS r WHERE r.r_rec_date >= @since ' +
              'UNION SELECT p2.p_lab, p2.p_req_id FROM dbo.phl_request AS r1 ' +
              'JOIN dbo.phl_phl_no AS p1 ON p1.p_lab = r1.r_lab AND p1.p_req_id = r1.r_req_id ' +
              'JOIN dbo.phl_phl_no AS p2 ON UPPER(LTRIM(RTRIM(p2.p_phl_no))) = UPPER(LTRIM(RTRIM(p1.p_phl_no))) ' +
              "WHERE r1.r_rec_date >= @since AND LTRIM(RTRIM(p1.p_phl_no)) <> ''"
    $inSet = 'EXISTS (SELECT 1 FROM (' + $reqSet + ') AS rq WHERE rq.lab = x.{0} AND rq.req = x.{1})'
    switch ($t) {
        'dbo.phl_request'  { return ($inSet -f 'r_lab', 'r_req_id') }
        'dbo.phl_phl_no'   { return ($inSet -f 'p_lab', 'p_req_id') }
        'dbo.phl_tracking' { return ($inSet -f 't_lab', 't_req_id') }
        'dbo.phl_charge'   { return ($inSet -f 'c_lab', 'c_req_id') }
    }
    if ($sourceName -ne 'ZAPHOD') { return $null }
    # Zaphod rows follow the MHL numbers of the PHL requests chosen above (read from the PHL database on the same server).
    $phl = "SELECT UPPER(LTRIM(RTRIM(p.p_phl_no))) COLLATE DATABASE_DEFAULT FROM [$phlDb].dbo.phl_phl_no AS p " +
           "JOIN [$phlDb].dbo.phl_request AS r ON r.r_lab = p.p_lab AND r.r_req_id = p.p_req_id " +
           "WHERE r.r_rec_date >= @since AND LTRIM(RTRIM(p.p_phl_no)) <> ''"
    $byPhl = "UPPER(LTRIM(RTRIM(x.PHLNbr))) IN ($phl)"
    $studies = "SELECT a.ZAPNbr FROM dbo.tblAnimals AS a WHERE UPPER(LTRIM(RTRIM(a.PHLNbr))) IN ($phl)"
    $perAnimal = @('dbo.tblanimals', 'dbo.tblnecropsyheaders', 'dbo.tblnecropsyorgans', 'dbo.tblnecropsyfindings',
                   'dbo.tblorganmeasurements', 'dbo.tblpathologyheaders', 'dbo.tblpathologyorgans', 'dbo.tblpathologyfindings',
                   'dbo.tblchemistry', 'dbo.tblhematology', 'dbo.tblanimalaudit', 'dbo.tblnecropsymeasurements')
    $perStudy = @('dbo.tblstudies', 'dbo.vwstudies', 'dbo.tblstudyinvest', 'dbo.tblacuc', 'dbo.tblemail', 'dbo.tblgroup',
                  'dbo.tblstudydiagnosis', 'dbo.tblstudyaudit')
    if ($perAnimal -contains $t) { return $byPhl }
    if ($perStudy -contains $t) { return "x.ZAPNbr IN ($studies)" }
    if ($t -eq 'dbo.tblpathologydiagnoses') {
        return "x.PathologyOrganID IN (SELECT o.PathologyOrganID FROM dbo.tblPathologyOrgans AS o WHERE UPPER(LTRIM(RTRIM(o.PHLNbr))) IN ($phl))"
    }
    if ($t -eq 'dbo.tblpathologycorrelation') {
        return "x.PathologyFindingID IN (SELECT f.PathologyFindingID FROM dbo.tblPathologyFindings AS f WHERE UPPER(LTRIM(RTRIM(f.PHLNbr))) IN ($phl))"
    }
    return $null   # code tables, dictionaries and protocols: whole
}

function Get-SqlColumnType($row) {
    # $row comes from SqlDataReader.GetSchemaTable(). Everything is created NULLable: this is a raw copy.
    $t = $row.DataTypeName.ToLowerInvariant()
    $size = $row.ColumnSize
    switch ($t) {
        { $_ -in 'char', 'varchar', 'nchar', 'nvarchar' } {
            $isUnicode = $t.StartsWith('n')
            $limit = if ($isUnicode) { 4000 } else { 8000 }
            if ($size -le 0 -or $size -gt $limit) { if ($isUnicode) { return 'nvarchar(max)' } else { return 'varchar(max)' } }
            return "$t($size)" }
        { $_ -in 'text' }        { return 'varchar(max)' }
        { $_ -in 'ntext' }       { return 'nvarchar(max)' }
        { $_ -in 'decimal', 'numeric' } { return "decimal($($row.NumericPrecision),$($row.NumericScale))" }
        { $_ -in 'money', 'smallmoney', 'float', 'real', 'int', 'bigint', 'smallint', 'tinyint', 'bit',
                 'datetime', 'smalldatetime', 'date', 'uniqueidentifier' } { return $t }
        { $_ -in 'datetime2', 'datetimeoffset', 'time' } { return "$t($($row.NumericScale))" }
        { $_ -in 'timestamp', 'rowversion' } { return 'binary(8)' }       # cannot copy into a timestamp column
        { $_ -in 'binary', 'varbinary' } { if ($size -le 0 -or $size -gt 8000) { return 'varbinary(max)' } else { return "$t($size)" } }
        { $_ -in 'image' }       { return 'varbinary(max)' }
        { $_ -in 'xml' }         { return 'xml' }
        default                  { return 'sql_variant' }
    }
}

# Safety: the stage database must never be one of the legacy sources (this script runs DELETE and CREATE TABLE there).
$stage = Get-StageTarget $config

# The Zaphod part of a -Since copy reads the PHL database named for source PHL, which must be on Zaphod's server.
$phlDb = $null
if ($sinceDate) {
    $phlSrc = $config.Sources | Where-Object { $_['Name'] -eq 'PHL' } | Select-Object -First 1
    $zapSrc = $config.Sources | Where-Object { $_['Name'] -eq 'ZAPHOD' } | Select-Object -First 1
    if (-not $phlSrc) { throw 'sources.psd1 has no source named PHL, which -Since needs.' }
    $phlDb = [string]$phlSrc['Database']
    if ($phlDb -notmatch '^\w+$') { throw "Bad PHL database name in config: $phlDb" }
    $zapWanted = (-not $Only) -or ($Only -contains 'ZAPHOD')
    if ($zapSrc -and $zapWanted -and ([string]$zapSrc['Server']).ToLowerInvariant() -ne ([string]$phlSrc['Server']).ToLowerInvariant()) {
        throw 'With -Since, the Zaphod rows are chosen through the PHL database, so PHL and ZAPHOD must be on the same server. Copy without -Since, or ask the LIMS team.'
    }
    Write-Host ("SMALLER COPY: PHL requests received on or after {0:yyyy-MM-dd}, and the Zaphod records of their MHL numbers." -f $sinceDate) -ForegroundColor Yellow
}
$dst = New-Connection $stage.Server $stage.Database $false 'MHL-LIMS-migration-stage'
try {
    $cmd = $dst.CreateCommand(); $cmd.CommandText = "SELECT CASE WHEN SCHEMA_ID(N'stage') IS NULL THEN 0 ELSE 1 END"
    if ([int]$cmd.ExecuteScalar() -eq 0) { throw 'Schema [stage] not found. Run migration\sql\000_support.sql in the LIMS database first.' }

    foreach ($src in $config.Sources) {
        if ($Only -and ($Only -notcontains $src.Name)) { continue }
        if ($src.ContainsKey('SnapshotOnly') -and $src['SnapshotOnly']) { Write-Host "$($src.Name): snapshot only, not copied."; continue }
        if ($src.Server -like '<*') { Write-Warning "$($src.Name): server name not filled in; skipped."; continue }
        Write-Host "== $($src.Name) [$($src.Tag)] $($src.Server)/$($src.Database)" -ForegroundColor Cyan
        $srcCn = New-Connection $src.Server $src.Database $true 'MHL-LIMS-migration-copy'
        $counts = [ordered]@{}
        $runId = $null
        try {
            if ($PSCmdlet.ShouldProcess("legacy.LoadRun", "start run for $($src.Name)")) {
                $c = $dst.CreateCommand()
                $c.CommandText = "INSERT INTO legacy.LoadRun (SourceSystem, Notes) VALUES (@s, @notes); SELECT CAST(SCOPE_IDENTITY() AS int);"
                [void]$c.Parameters.AddWithValue('@s', $src.Name)
                $notes = 'Copy-LegacyToStage.ps1'
                if ($sinceDate) { $notes = "Copy-LegacyToStage.ps1 -Since {0:yyyy-MM-dd} (subset: requests received since then)" -f $sinceDate }
                [void]$c.Parameters.AddWithValue('@notes', $notes)
                $runId = [int]$c.ExecuteScalar()
            }
            foreach ($t in $src.Tables) {
                if ($Table -and ($Table -notcontains $t.Stage)) { continue }
                # names come from our own config; validate anyway
                if ($t.Source -notmatch '^[\w\.]+$' -or $t.Stage -notmatch '^\w+$') { throw "Bad table name in config: $($t.Source) / $($t.Stage)" }
                $selectSql = "SELECT x.* FROM $($t.Source) AS x"
                $filter = $null
                if ($sinceDate) { $filter = Get-SubsetFilter $src.Name $t.Source $phlDb }
                if ($filter) { $selectSql = "$selectSql WHERE $filter" }
                $sel = $srcCn.CreateCommand(); $sel.CommandText = $selectSql; $sel.CommandTimeout = 0
                if ($filter) { $sel.Parameters.Add('@since', [System.Data.SqlDbType]::DateTime).Value = $sinceDate }
                try { $rd = $sel.ExecuteReader([System.Data.CommandBehavior]::SequentialAccess -bor [System.Data.CommandBehavior]::SchemaOnly) }
                catch { Write-Warning ("   {0}: not readable ({1})" -f $t.Source, $_.Exception.Message.Split("`n")[0]); $counts[$t.Stage] = 'NOT READABLE'; continue }
                $schema = $rd.GetSchemaTable(); $rd.Close()

                $colDefs = foreach ($r in $schema.Rows) { "[{0}] {1} NULL" -f $r.ColumnName, (Get-SqlColumnType $r) }
                $ddl = @"
IF OBJECT_ID(N'stage.$($t.Stage)') IS NULL
CREATE TABLE stage.[$($t.Stage)] (
    $($colDefs -join ",`n    "),
    _SourceDb  nvarchar(20) NULL,
    _LoadRunId int NULL,
    _LoadedAt  datetime2(0) NOT NULL CONSTRAINT [DF_stage_$($t.Stage)_LoadedAt] DEFAULT (sysutcdatetime())
)
"@
                if ($PSCmdlet.ShouldProcess("stage.$($t.Stage)", "copy from $($src.Database).$($t.Source)")) {
                    $c = $dst.CreateCommand(); $c.CommandText = $ddl; [void]$c.ExecuteNonQuery()

                    # Delete the old copy of this source, copy, and tag the new rows in ONE transaction, so an
                    # interrupted copy can never leave untagged or duplicated rows behind.
                    $tx = $dst.BeginTransaction()
                    try {
                        $c = $dst.CreateCommand(); $c.Transaction = $tx
                        $c.CommandText = "DELETE FROM stage.[$($t.Stage)] WHERE _SourceDb = @tag OR _SourceDb IS NULL"
                        [void]$c.Parameters.AddWithValue('@tag', $src.Tag); [void]$c.ExecuteNonQuery()

                        $sel2 = $srcCn.CreateCommand(); $sel2.CommandText = $selectSql; $sel2.CommandTimeout = 0
                        if ($filter) { $sel2.Parameters.Add('@since', [System.Data.SqlDbType]::DateTime).Value = $sinceDate }
                        $rd = $sel2.ExecuteReader()
                        $bc = New-Object System.Data.SqlClient.SqlBulkCopy($dst, [System.Data.SqlClient.SqlBulkCopyOptions]::TableLock, $tx)
                        $bc.DestinationTableName = "stage.[$($t.Stage)]"; $bc.BulkCopyTimeout = 0; $bc.BatchSize = 5000
                        for ($i = 0; $i -lt $rd.FieldCount; $i++) { [void]$bc.ColumnMappings.Add($rd.GetName($i), $rd.GetName($i)) }
                        try { $bc.WriteToServer($rd) } finally { $rd.Close(); $bc.Close() }

                        $c = $dst.CreateCommand(); $c.Transaction = $tx
                        $c.CommandText = "UPDATE stage.[$($t.Stage)] SET _SourceDb = @tag, _LoadRunId = @run WHERE _SourceDb IS NULL; SELECT COUNT(*) FROM stage.[$($t.Stage)] WHERE _SourceDb = @tag;"
                        [void]$c.Parameters.AddWithValue('@tag', $src.Tag); [void]$c.Parameters.AddWithValue('@run', $runId)
                        $n = [int]$c.ExecuteScalar()
                        $tx.Commit()
                    }
                    catch { $tx.Rollback(); throw }
                    $counts[$t.Stage] = $n
                    $part = ''
                    if ($filter) { $part = ' (subset)' }
                    Write-Host ("   {0,-34} {1,10:N0} rows{2}" -f $t.Stage, $n, $part)
                } else { Write-Host ("   would copy {0} -> stage.{1}" -f $t.Source, $t.Stage) }
            }
            if ($runId) {
                $c = $dst.CreateCommand()
                $c.CommandText = "UPDATE legacy.LoadRun SET Status = N'SUCCEEDED', FinishedAt = sysutcdatetime(), RowCountsJson = @j WHERE LoadRunId = @run"
                [void]$c.Parameters.AddWithValue('@j', ($counts | ConvertTo-Json -Compress)); [void]$c.Parameters.AddWithValue('@run', $runId); [void]$c.ExecuteNonQuery()
            }
        }
        catch {
            if ($runId) {
                $c = $dst.CreateCommand(); $c.CommandText = "UPDATE legacy.LoadRun SET Status = N'FAILED', FinishedAt = sysutcdatetime(), Notes = LEFT(CONCAT(Notes, N': ', @m), 4000) WHERE LoadRunId = @run"
                [void]$c.Parameters.AddWithValue('@m', $_.Exception.Message); [void]$c.Parameters.AddWithValue('@run', $runId); [void]$c.ExecuteNonQuery()
            }
            throw
        }
        finally { $srcCn.Dispose() }
    }
}
finally { $dst.Dispose() }
if ($sinceDate) { Write-Host ("This was a SMALLER copy (requests received since {0:yyyy-MM-dd}); the reconcile reports will cover that subset only." -f $sinceDate) -ForegroundColor Yellow }
Write-Host 'Done. Next: Invoke-SqlFile.ps1 -File ..\sql\010_check_stage.sql (see migration\README.md).' -ForegroundColor Green
