<#
  Shared helpers for Invoke-SqlFile.ps1 and Initialize-StageDatabase.ps1. Not run on its own; the scripts
  dot-source it:   . (Join-Path $here 'MigrationCommon.ps1')

  Everything here writes ONLY to the stage/LIMS development database named under Stage in sources.psd1.
  Get-StageTarget refuses a Stage entry that looks like one of the legacy databases.

  Written for Windows PowerShell 5.1 and System.Data.SqlClient (no sqlcmd, no SqlServer module needed).
#>

# Run log state (set by Invoke-SqlcmdScript). Defined here so Set-StrictMode never sees them undefined.
$script:RunLog = $null
$script:RunLogPath = $null
$script:RunLogWarned = $false

function Get-StageTarget($config) {
    # Returns @{ Server; Database } for the writable development database, after safety checks.
    if (-not $config.ContainsKey('Stage') -or -not $config.Stage) { throw 'sources.psd1 has no Stage entry.' }
    $server = [string]$config.Stage['Server']
    $database = [string]$config.Stage['Database']
    if (-not $server -or $server -like '<*') { throw 'Fill in Stage.Server in sources.psd1 (the development SQL Server, e.g. fr-s-cs-db-05d.nih.gov).' }
    if ($database -notmatch '^[A-Za-z][A-Za-z0-9_]{0,99}$') { throw "Stage.Database '$database' must be letters, digits and underscores only." }
    $dbLower = $database.ToLowerInvariant()
    if (@('master', 'model', 'msdb', 'tempdb', 'distribution') -contains $dbLower) { throw "Stage.Database cannot be the system database '$database'." }
    # Never a legacy database: not one named in Sources, and nothing named like FAS* or ZAPHOD* (FASTEST, FASRETIRETEST, ZAPHODC...).
    foreach ($src in $config.Sources) {
        if ($database -ieq [string]$src['Database']) { throw "Stage.Database '$database' is the name of the legacy source '$($src['Name'])'. Refusing to continue." }
    }
    if ($dbLower -match '^(fas|zaphod)') { throw "Stage.Database '$database' looks like a legacy database name (FAS... or ZAPHOD...). Choose another name, e.g. MhlLims_Dev." }
    # Not on a legacy server either (a typo of fr-s-cs-db-05 for fr-s-cs-db-05d would put gigabytes of copies on the
    # production server), unless Stage.AllowLegacyServer = $true says so on purpose.
    $short = {
        param($s)
        $n = ([string]$s).Trim().ToLowerInvariant()
        if ($n.StartsWith('tcp:')) { $n = $n.Substring(4) }
        $n = $n.Split(',')[0].Split('\')[0].Split('.')[0]
        return $n
    }
    $allow = $config.Stage['AllowLegacyServer'] -eq $true
    foreach ($src in $config.Sources) {
        if ((& $short $src['Server']) -eq (& $short $server)) {
            if (-not $allow) { throw "Stage.Server '$server' is the server of the legacy source '$($src['Name'])'. The stage database belongs on the development server (fr-s-cs-db-05d for MHL). If this is really intended, add AllowLegacyServer = `$true under Stage in sources.psd1." }
            Write-Warning "The stage database is on $server, the same server as the legacy source '$($src['Name'])' (AllowLegacyServer is set)."
            break
        }
    }
    return @{ Server = $server; Database = $database }
}

function New-StageConnection([string] $server, [string] $database, [string] $appName = 'MHL-LIMS-migration') {
    $csb = New-Object System.Data.SqlClient.SqlConnectionStringBuilder
    $csb['Data Source'] = $server
    $csb['Initial Catalog'] = $database
    $csb['Integrated Security'] = $true          # Windows authentication only
    $csb['Application Name'] = $appName
    $csb['Connect Timeout'] = 30
    $csb['Encrypt'] = $true
    $csb['TrustServerCertificate'] = $true       # internal servers often have private certificates
    $cn = New-Object System.Data.SqlClient.SqlConnection($csb.ConnectionString)
    $cn.Open()
    return $cn
}

function Get-InnerSqlException($exception) {
    $ex = $exception
    while ($ex -and -not ($ex -is [System.Data.SqlClient.SqlException])) { $ex = $ex.InnerException }
    return $ex
}

function Write-RunLog([string] $text, [string] $color) {
    # Console, and the run's log file while a run is in progress. The log is ONE writer kept open for the whole run
    # (opened so OneDrive or a virus scanner may read it meanwhile): opening the file for every line made
    # Add-Content fail with "Stream was not readable" on a synced Desktop. A log problem never stops a run.
    if ($color) { Write-Host $text -ForegroundColor $color } else { Write-Host $text }
    if ($script:RunLog) {
        try { $script:RunLog.WriteLine($text) }
        catch {
            if (-not $script:RunLogWarned) {
                $script:RunLogWarned = $true
                Write-Warning "Could not write to the log file ($($_.Exception.Message)). The run goes on; results are still saved as CSV files."
            }
        }
    }
}

function Open-RunLog([string] $path) {
    try {
        $fs = New-Object System.IO.FileStream($path, [System.IO.FileMode]::Append, [System.IO.FileAccess]::Write, [System.IO.FileShare]::ReadWrite)
        $sw = New-Object System.IO.StreamWriter($fs, (New-Object System.Text.UTF8Encoding($true)))
        $sw.AutoFlush = $true
        $script:RunLog = $sw
        $script:RunLogPath = $path
    }
    catch { Write-Warning "Could not open the log file $path ($($_.Exception.Message)). Messages are shown on screen only." }
}

function Close-RunLog {
    if ($script:RunLog) { try { $script:RunLog.Dispose() } catch { } }
    $script:RunLog = $null
    $script:RunLogPath = $null
    $script:RunLogWarned = $false
}

function Invoke-FileWrite([scriptblock] $action, [string] $what) {
    # Retries a file write a few times (a synced folder or virus scanner can hold a new file for a moment).
    # Returns $true when written; warns and returns $false instead of stopping the run.
    for ($attempt = 1; $attempt -le 5; $attempt++) {
        try { & $action; return $true }
        catch {
            if ($attempt -eq 5) { Write-Warning "Could not write $what ($($_.Exception.Message)). The run goes on."; return $false }
            Start-Sleep -Milliseconds (250 * $attempt)
        }
    }
}

function Expand-SqlcmdVariables([string] $text, [hashtable] $vars, [string] $file, [int] $lineNo) {
    $ms = [regex]::Matches($text, '\$\((\w+)\)')
    $result = $text
    for ($k = $ms.Count - 1; $k -ge 0; $k--) {          # from the end, so earlier positions stay valid
        $m = $ms[$k]
        $name = $m.Groups[1].Value
        if (-not $vars.ContainsKey($name)) { throw "sqlcmd variable `$($name) is not defined ($file, line $lineNo)." }
        $result = $result.Remove($m.Index, $m.Length).Insert($m.Index, [string]$vars[$name])
    }
    return $result
}

function Add-SqlcmdLines([string] $path, [hashtable] $vars, $out, [hashtable] $state, [int] $depth) {
    # Reads a .sql file the way sqlcmd does for the commands our scripts use: ":r file" (relative to the file
    # that includes it), ":setvar Name value", ":on error exit|ignore" and $(Name) variables. Adds one record per
    # SQL line to $out, remembering the file and line number for error messages.
    if ($depth -gt 20) { throw "Too many nested :r includes (at $path)." }
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw "SQL file not found: $path" }
    $full = (Resolve-Path -LiteralPath $path).Path
    $dir = Split-Path -Parent $full
    $text = [System.IO.File]::ReadAllText($full, [System.Text.Encoding]::UTF8)   # UTF-8, like sqlcmd -f 65001
    $lines = [regex]::Split($text, '\r\n|\n|\r')
    for ($i = 0; $i -lt $lines.Length; $i++) {
        $line = Expand-SqlcmdVariables $lines[$i] $vars $full ($i + 1)
        if ($line -match '^\s*:r\s+(.+?)\s*$') {
            $inc = $Matches[1].Trim().Trim('"')
            if (-not [System.IO.Path]::IsPathRooted($inc)) { $inc = Join-Path $dir $inc }
            Add-SqlcmdLines $inc $vars $out $state ($depth + 1)
            continue
        }
        if ($line -match '^\s*:setvar\s+(\w+)\s+(.*?)\s*$') {
            $name = $Matches[1]; $value = $Matches[2]
            if ($value.Length -ge 2 -and $value.StartsWith('"') -and $value.EndsWith('"')) { $value = $value.Substring(1, $value.Length - 2) }
            $vars[$name] = $value
            continue
        }
        if ($line -match '^\s*:on\s+error\s+(exit|ignore)\s*$') { $state['OnError'] = $Matches[1].ToLowerInvariant(); continue }
        if ($line -match '^\s*:[A-Za-z]') { throw "Unsupported sqlcmd command in $full, line $($i + 1): $line" }
        if ($line -match '^\s*USE\s+\[?\w+\]?\s*;?\s*$') { throw "Refusing to run $full : line $($i + 1) switches database ($($line.Trim())). Migration scripts must run in the Stage database only." }
        $out.Add([pscustomobject]@{ Text = $line; File = $full; Line = $i + 1 })
    }
}

function Split-SqlBatches($lines) {
    # Splits at lines that hold only GO (optionally a repeat count and a -- comment), as sqlcmd does.
    $batches = New-Object System.Collections.Generic.List[object]
    $current = New-Object System.Collections.Generic.List[object]
    foreach ($l in $lines) {
        if ($l.Text -match '^\s*GO(?:\s+(\d+))?\s*(?:--.*)?$') {
            $repeat = 1
            if ($Matches[1]) { $repeat = [int]$Matches[1] }
            if ($current.Count -gt 0) { $batches.Add([pscustomobject]@{ Lines = $current; Repeat = $repeat }) }
            $current = New-Object System.Collections.Generic.List[object]
            continue
        }
        $current.Add($l)
    }
    if ($current.Count -gt 0) { $batches.Add([pscustomobject]@{ Lines = $current; Repeat = 1 }) }
    # Drop leading blank lines (an included file's last empty line would otherwise start the next file's first
    # batch and give it the wrong file name), and batches that hold nothing but blank lines.
    $kept = New-Object System.Collections.Generic.List[object]
    foreach ($b in $batches) {
        while ($b.Lines.Count -gt 0 -and $b.Lines[0].Text.Trim().Length -eq 0) { $b.Lines.RemoveAt(0) }
        if ($b.Lines.Count -gt 0) { $kept.Add($b) }
    }
    return , $kept
}

function Save-ResultSet($names, $rows, [string] $csvPath, [int] $maxRows) {
    if ($rows.Count -gt 0) {
        [void](Invoke-FileWrite { $rows | Export-Csv -NoTypeInformation -Encoding UTF8 -LiteralPath $csvPath } $csvPath)
        $shown = $rows | Select-Object -First $maxRows | Format-Table -AutoSize | Out-String -Width 4096
        Write-RunLog $shown.TrimEnd()
        if ($rows.Count -gt $maxRows) { Write-RunLog ("   ... {0:N0} more rows in {1}" -f ($rows.Count - $maxRows), $csvPath) }
    } else {
        $header = ($names | ForEach-Object { '"' + $_.Replace('"', '""') + '"' }) -join ','
        [void](Invoke-FileWrite { [System.IO.File]::WriteAllText($csvPath, $header + "`r`n", (New-Object System.Text.UTF8Encoding($true))) } $csvPath)
        Write-RunLog ('   (no rows: ' + ($names -join ', ') + ')')
    }
}

function Invoke-SqlcmdScript($cn, [string] $path, [string] $runDir, [int] $maxRows = 40) {
    # Runs a sqlcmd-style script on an open connection. PRINT messages and result sets go to the console and to
    # $runDir (log.txt and one CSV per result set). Stops at the first error unless the script says ":on error ignore".
    $vars = @{}
    $state = @{ OnError = 'exit' }
    $lines = New-Object System.Collections.Generic.List[object]
    Add-SqlcmdLines $path $vars $lines $state 0
    $batches = Split-SqlBatches $lines

    New-Item -ItemType Directory -Force -Path $runDir | Out-Null
    Close-RunLog
    Open-RunLog (Join-Path $runDir 'log.txt')
    Write-RunLog ("== {0}  ({1} batches)  {2}" -f (Split-Path -Leaf $path), $batches.Count, (Get-Date -Format 'yyyy-MM-dd HH:mm:ss')) 'Cyan'

    $handler = [System.Data.SqlClient.SqlInfoMessageEventHandler] {
        param($source, $evt)
        # Must never throw: an exception here would surface inside SqlClient and stop the batch.
        try { foreach ($err in $evt.Errors) { Write-RunLog ('   ' + $err.Message) } } catch { }
    }
    $cn.FireInfoMessageEventOnUserErrors = $false
    $cn.add_InfoMessage($handler)
    $resultSets = 0; $failed = 0
    try {
        $b = 0
        foreach ($batch in $batches) {
            $b++
            $first = $batch.Lines[0]
            $base = [System.IO.Path]::GetFileNameWithoutExtension($first.File)
            $sql = ($batch.Lines | ForEach-Object { $_.Text }) -join "`r`n"
            for ($rep = 1; $rep -le $batch.Repeat; $rep++) {
                $cmd = $cn.CreateCommand()
                $cmd.CommandText = $sql
                $cmd.CommandTimeout = 0                   # loaders can run for a long time
                try {
                    $rd = $cmd.ExecuteReader()
                    try {
                        $set = 0
                        do {
                            if ($rd.FieldCount -gt 0) {
                                $set++; $resultSets++
                                # Column names must be unique ignoring case (PowerShell property names are).
                                $names = New-Object 'System.Collections.Generic.List[string]'
                                $seen = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
                                for ($c = 0; $c -lt $rd.FieldCount; $c++) {
                                    $n = $rd.GetName($c)
                                    if (-not $n) { $n = 'Column' + ($c + 1) }
                                    $candidate = $n; $k = 2
                                    while ($seen.Contains($candidate)) { $candidate = $n + '_' + $k; $k++ }
                                    [void]$seen.Add($candidate)
                                    $names.Add($candidate)
                                }
                                $rows = New-Object System.Collections.Generic.List[object]
                                while ($rd.Read()) {
                                    $o = [ordered]@{}
                                    for ($c = 0; $c -lt $rd.FieldCount; $c++) {
                                        $v = $rd.GetValue($c)
                                        if ($v -is [System.DBNull]) { $v = $null }
                                        $o[$names[$c]] = $v
                                    }
                                    $rows.Add([pscustomobject]$o)
                                }
                                $csv = Join-Path $runDir ('{0}-{1:000}-{2}.csv' -f $base, $b, $set)
                                Write-RunLog ("-- result {0} of batch {1} ({2}, line {3}): {4:N0} rows" -f $set, $b, $base, $first.Line, $rows.Count) 'DarkCyan'
                                Save-ResultSet $names $rows $csv $maxRows
                            }
                        } while ($rd.NextResult())
                    }
                    finally { $rd.Dispose() }
                }
                catch {
                    $sqlEx = Get-InnerSqlException $_.Exception
                    if (-not $sqlEx) { throw }
                    $failed++
                    # SqlClient lists the errors first; print the batch's earlier PRINT messages before them.
                    foreach ($err in $sqlEx.Errors) { if ($err.Class -le 10) { Write-RunLog ('   ' + $err.Message) } }
                    foreach ($err in $sqlEx.Errors) {
                        if ($err.Class -le 10) { continue }
                        $where = "$base, batch $b"
                        if ($err.Procedure) { $where = "$where, in $($err.Procedure) line $($err.LineNumber)" }
                        elseif ($err.LineNumber -ge 1 -and $err.LineNumber -le $batch.Lines.Count) {
                            $src = $batch.Lines[$err.LineNumber - 1]
                            $where = "{0}, line {1}" -f (Split-Path -Leaf $src.File), $src.Line
                        }
                        Write-RunLog ("Msg {0}, Level {1}, {2}: {3}" -f $err.Number, $err.Class, $where, $err.Message) 'Red'
                    }
                    if ($state['OnError'] -eq 'exit') {
                        throw ("Stopped at the first error ({0}, batch {1} starting at line {2}). Log: {3}" -f $base, $b, $first.Line, (Join-Path $runDir 'log.txt'))
                    }
                }
            }
        }
    }
    finally {
        $cn.remove_InfoMessage($handler)
        Write-RunLog ("== finished {0}: {1} batches, {2} result sets, {3} errors. Files: {4}" -f (Split-Path -Leaf $path), $batches.Count, $resultSets, $failed, $runDir) 'Cyan'
        Close-RunLog
    }
}

function New-RunDirectory([string] $outRoot, [string] $sqlPath) {
    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
    $base = [System.IO.Path]::GetFileNameWithoutExtension($sqlPath)
    return (Join-Path $outRoot ("{0}-{1}" -f $stamp, $base))
}
