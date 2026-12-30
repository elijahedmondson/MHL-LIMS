<#
.SYNOPSIS
  Builds the MHL LIMS solution and runs its tests, saving every message to out\build\<time>\ so the results can be
  read from the folder instead of copied out of the window.

.DESCRIPTION
  1. Checks for a .NET 10 SDK (global.json asks for 10.0.100 or a later 10.0 SDK).
  2. dotnet restore, dotnet build (Debug), dotnet test.
  3. With -Database: the database checks in tests\MhlLims.Integration.Tests run against that database on the
     development server named in migration\config\sources.psd1 (Stage.Server). They only READ. The same safety
     checks as the migration scripts apply (never a legacy database or the legacy server).
     -SetAppConnection also stores that connection string in the web app's user secrets (kept in your Windows
     profile, not in the repository). For the migration database (Stage.Database, e.g. MhlLims_Dev) it also turns
     on read-only mode (Lims:ReadOnly = true): the app shows the migrated records and refuses every change. For any
     other database read-only mode is turned off. "dotnet run --project src\MhlLims.Web" then uses that database.

  Files written to out\build\<yyyyMMdd-HHmmss>\ (out\ is git-ignored):
    summary.txt            start here
    sdk.txt                dotnet --info
    restore.log            NuGet restore
    build.log              full build output; build-errors.log / build-warnings.log hold just those lines
    test-<project>.txt     test run output per test project; <project>.trx holds every test result
    unmapped-tables.txt    tables the C# does not map yet (only with -Database)
    schema-differences.txt the C# mapping compared column by column with the schema (only with -Database)
    lookup-timings.txt     the lookup pages run on real requests and animals, with timings (only with -Database)
  out\build\latest.txt names the newest run folder.

  Written for Windows PowerShell 5.1. No admin rights needed.

.PARAMETER Database          Run the database checks against this database on Stage.Server (e.g. MhlLims_App or MhlLims_Dev).
.PARAMETER ConfigPath        Defaults to migration\config\sources.psd1.
.PARAMETER SetAppConnection  With -Database: point the web app (user secrets, ConnectionStrings:Lims) at that database;
                             read-only when it is the migration database.
.PARAMETER SkipTests         Build only.

.EXAMPLE
  cd "C:\Users\<you>\Desktop\MHL LIMS"
  powershell -ExecutionPolicy Bypass -File .\tools\dev\Invoke-LimsBuild.ps1
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\tools\dev\Invoke-LimsBuild.ps1 -Database MhlLims_App -SetAppConnection
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\tools\dev\Invoke-LimsBuild.ps1 -Database MhlLims_Dev -SetAppConnection
  (the app then shows the migrated PHL.exe and Zaphod records, read-only)
#>
[CmdletBinding()]
param(
    [string] $Database,
    [string] $ConfigPath,
    [switch] $SetAppConnection,
    [switch] $SkipTests
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$here = $PSScriptRoot
if (-not $here) { try { $here = Split-Path -Parent $MyInvocation.MyCommand.Path } catch { $here = $null } }
if (-not $here) { $here = (Get-Location).Path }
$root = (Resolve-Path -LiteralPath (Join-Path $here '..\..')).Path
$solution = Join-Path $root 'MhlLims.slnx'
$webProject = Join-Path $root 'src\MhlLims.Web\MhlLims.Web.csproj'
if (-not (Test-Path -LiteralPath $solution)) { throw "MhlLims.slnx not found in $root. Run this script from the repository's tools\dev folder." }
if ($SetAppConnection -and -not $Database) { throw '-SetAppConnection needs -Database (the database the app should use).' }
if ($SetAppConnection -and $SkipTests) { throw '-SetAppConnection runs after the tests; leave out -SkipTests.' }

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$buildRoot = Join-Path $root 'out\build'
$runDir = Join-Path $buildRoot $stamp
New-Item -ItemType Directory -Force -Path $runDir | Out-Null

$summary = New-Object System.Collections.Generic.List[string]
$utf8 = New-Object System.Text.UTF8Encoding($false)
function Add-Summary([string] $line, [string] $color) {
    $summary.Add($line)
    if ($color) { Write-Host $line -ForegroundColor $color } else { Write-Host $line }
}
function Save-Summary {
    # Written in one go at the end (and on failure): no line-by-line appends to a folder OneDrive may be syncing.
    for ($try = 1; $try -le 5; $try++) {
        try {
            [System.IO.File]::WriteAllLines((Join-Path $runDir 'summary.txt'), $summary.ToArray(), $utf8)
            [System.IO.File]::WriteAllText((Join-Path $buildRoot 'latest.txt'), $stamp, $utf8)
            return
        }
        catch { Start-Sleep -Milliseconds (300 * $try) }
    }
    Write-Warning "Could not write summary.txt in $runDir."
}
function Read-Lines([string] $path) {
    if (-not (Test-Path -LiteralPath $path)) { return @() }
    try { return @([System.IO.File]::ReadAllLines($path)) } catch { return @() }
}

# Runs dotnet with a ready-made argument string; output goes to files (the process writes them itself).
# Returns the exit code. Start-Process + cached Handle is the reliable way to get ExitCode in Windows PowerShell 5.1.
$script:DotnetPath = $null
function Invoke-Dotnet([string] $arguments, [string] $outFile, [string] $workingDirectory) {
    if (-not $workingDirectory) { $workingDirectory = $root }
    $errFile = [System.IO.Path]::ChangeExtension($outFile, '.stderr.txt')
    $p = Start-Process -FilePath $script:DotnetPath -ArgumentList $arguments -WorkingDirectory $workingDirectory `
        -NoNewWindow -PassThru -RedirectStandardOutput $outFile -RedirectStandardError $errFile
    $null = $p.Handle
    $p.WaitForExit()
    $code = $p.ExitCode
    if ((Test-Path -LiteralPath $errFile) -and (Get-Item -LiteralPath $errFile).Length -eq 0) { Remove-Item -LiteralPath $errFile -ErrorAction SilentlyContinue }
    if ($null -eq $code) {
        Add-Summary "WARNING: could not read the exit code of 'dotnet $($arguments.Split(' ')[0])'; treating it as a failure." 'Yellow'
        $code = -1
    }
    return [int]$code
}
function Get-Elapsed($started) { return ('{0:n0} s' -f ((Get-Date) - $started).TotalSeconds) }

$script:ok = $true
$script:AppReadOnly = $false
$script:NasConnection = $null
$script:ZaphodConnection = $null
$env:DOTNET_CLI_TELEMETRY_OPTOUT = '1'
$env:DOTNET_NOLOGO = '1'

# The steps. Each failure records why, sets $script:ok to $false and returns; the summary is saved either way.
function Invoke-Steps {
    Add-Summary "MHL LIMS build $stamp on $env:COMPUTERNAME by $env:USERNAME" 'Cyan'
    Add-Summary "Repository: $root"
    $head = $null
    try { $head = (& git -C $root rev-parse --short HEAD 2>$null) } catch { $head = $null }
    if ($head) { Add-Summary "Git commit: $head" }

    # ---- 1. .NET SDK ----
    $cmd = Get-Command dotnet -ErrorAction SilentlyContinue
    if (-not $cmd) {
        Add-Summary 'FAILED: the dotnet command was not found. Install the .NET 10 SDK (x64), through NIH IT or Software Center if you cannot install software yourself, then open a NEW PowerShell window and run this again.' 'Red'
        $script:ok = $false
        return
    }
    $script:DotnetPath = $cmd.Path
    $sdkList = @(& $script:DotnetPath --list-sdks)
    $sdk10 = @($sdkList | Where-Object { $_ -match '^10\.0\.(\d+) ' -and [int]$Matches[1] -ge 100 })
    $null = Invoke-Dotnet '--info' (Join-Path $runDir 'sdk.txt') $root
    if ($sdk10.Count -eq 0) {
        Add-Summary ('FAILED: no .NET 10 SDK found. Installed SDKs: ' + $(if ($sdkList.Count) { ($sdkList -join '; ') } else { 'none' })) 'Red'
        Add-Summary 'Install the .NET 10 SDK (x64). global.json accepts 10.0.100 or any later 10.0 SDK; a .NET 11 SDK alone will not do.' 'Red'
        $script:ok = $false
        return
    }
    Add-Summary ('.NET SDK: ' + (($sdk10 | ForEach-Object { ($_ -split ' ')[0] }) -join ', '))

    # ---- 2. restore ----
    $t = Get-Date
    Write-Host 'Restoring NuGet packages (the first time downloads them; a minute or two)...'
    $code = Invoke-Dotnet "restore `"$solution`" -nologo" (Join-Path $runDir 'restore.log') $root
    if ($code -ne 0) {
        Add-Summary "FAILED: restore (exit $code, $(Get-Elapsed $t)). See restore.log. 'Unable to load the service index' or a proxy error means nuget.org is blocked from this PC: ask NIH IT how to reach it." 'Red'
        foreach ($l in (Read-Lines (Join-Path $runDir 'restore.log') | Where-Object { $_ -match 'error' } | Select-Object -First 15)) { Add-Summary "  $l" }
        $script:ok = $false
        return
    }
    Add-Summary "Restore: OK ($(Get-Elapsed $t))" 'Green'

    # ---- 3. build ----
    # MSBuild writes its own log files. The working directory is out\build, so the log paths ("<stamp>\build.log") have
    # no spaces; MSBuild's reusable worker processes keep that folder, not the run folder, as their current directory.
    $t = Get-Date
    Write-Host 'Building (a minute or two)...'
    $buildArgs = "build `"$solution`" --no-restore -c Debug -nologo -tl:off " +
        "-fl `"-flp:logfile=$stamp\build.log;verbosity=normal;encoding=utf-8`" " +
        "-fl1 `"-flp1:logfile=$stamp\build-errors.log;errorsonly;encoding=utf-8`" " +
        "-fl2 `"-flp2:logfile=$stamp\build-warnings.log;warningsonly;encoding=utf-8`""
    $code = Invoke-Dotnet $buildArgs (Join-Path $runDir 'build-console.txt') $buildRoot
    $errors = @(Read-Lines (Join-Path $runDir 'build-errors.log') | Where-Object { $_.Trim() } | Sort-Object -Unique)
    $warnings = @(Read-Lines (Join-Path $runDir 'build-warnings.log') | Where-Object { $_.Trim() } | Sort-Object -Unique)
    if ($code -ne 0) {
        Add-Summary "FAILED: build (exit $code, $(Get-Elapsed $t)): $($errors.Count) error line(s), $($warnings.Count) warning line(s). Errors are in build-errors.log; the first ones:" 'Red'
        foreach ($l in ($errors | Select-Object -First 40)) { Add-Summary "  $l" }
        $script:ok = $false
        return
    }
    Add-Summary "Build: OK ($(Get-Elapsed $t)), $($warnings.Count) warning line(s) (build-warnings.log)" 'Green'

    if ($SkipTests) { Add-Summary 'Tests: skipped (-SkipTests)'; return }

    # ---- 4. database for the integration checks (optional) ----
    $connection = $null
    if ($Database) {
        . (Join-Path $root 'migration\scripts\MigrationCommon.ps1')
        if (-not $ConfigPath) { $ConfigPath = Join-Path $root 'migration\config\sources.psd1' }
        if (-not (Test-Path -LiteralPath $ConfigPath)) { throw "Config not found: $ConfigPath (copy migration\config\sources.example.psd1 to sources.psd1 and fill in Stage.Server)." }
        $config = Import-PowerShellDataFile -Path $ConfigPath
        $migrationDb = ''
        if ($config.ContainsKey('Stage') -and $config.Stage) { $migrationDb = [string]$config.Stage['Database']; $config.Stage['Database'] = $Database }
        # The migration database holds copies of real records and is dropped by every rehearsal: the app may only read it.
        $script:AppReadOnly = [bool]($migrationDb -and ($Database -ieq $migrationDb))
        $target = Get-StageTarget $config
        $cn = $null
        try {
            $cn = New-StageConnection $target.Server $target.Database 'MHL-LIMS-build-check'
            $q = $cn.CreateCommand()
            $q.CommandText = "SELECT CAST(value AS nvarchar(400)) FROM sys.extended_properties WHERE class = 0 AND name = N'MhlLimsSchema'"
            $mark = $q.ExecuteScalar()
            if ($null -eq $mark -or $mark -is [System.DBNull]) { Add-Summary "WARNING: $($target.Database) has no MhlLimsSchema mark; it may not have been built by Initialize-StageDatabase.ps1." 'Yellow' }
            else { Add-Summary "Database: $($target.Server) / $($target.Database) (schema: $mark)" }
        }
        catch {
            Add-Summary "FAILED: cannot open $($target.Database) on $($target.Server): $($_.Exception.Message)" 'Red'
            Add-Summary "Create it first, from the migration\scripts folder: powershell -ExecutionPolicy Bypass -File .\Initialize-StageDatabase.ps1 -ConfigPath ..\config\sources.psd1 -Database $($target.Database)" 'Red'
            $script:ok = $false
            return
        }
        finally { if ($cn) { $cn.Dispose() } }
        $connection = "Server=$($target.Server);Database=$($target.Database);Integrated Security=True;Encrypt=True;TrustServerCertificate=True;Application Name=MHL-LIMS-dev"
        # NAS's feed (nas_information) is read from the PHL source database (FASDATA), read-only.
        foreach ($src in @($config.Sources)) {
            if ($src -and [string]$src['Name'] -eq 'PHL' -and [string]$src['Server'] -and [string]$src['Database'] -and -not ([string]$src['Server']).StartsWith('<')) {
                $script:NasConnection = "Server=$($src['Server']);Database=$($src['Database']);Integrated Security=True;Encrypt=True;TrustServerCertificate=True;ApplicationIntent=ReadOnly;Application Name=MHL-LIMS-nas"
            }
            # Zaphod's studies are read from its own database, read-only, while Zaphod is in use.
            if ($src -and [string]$src['Name'] -eq 'ZAPHOD' -and [string]$src['Server'] -and [string]$src['Database'] -and -not ([string]$src['Server']).StartsWith('<')) {
                $script:ZaphodConnection = "Server=$($src['Server']);Database=$($src['Database']);Integrated Security=True;Encrypt=True;TrustServerCertificate=True;ApplicationIntent=ReadOnly;Application Name=MHL-LIMS-zaphod"
            }
        }
    }

    # ---- 5. tests ----
    $t = Get-Date
    $previousDb = $env:MHL_LIMS_TEST_DB
    $previousOut = $env:MHL_LIMS_TEST_OUT
    if ($connection) { $env:MHL_LIMS_TEST_DB = $connection }
    $env:MHL_LIMS_TEST_OUT = $runDir
    if ($env:MHL_LIMS_TEST_DB) { Write-Host 'Running tests, including the database checks (they only read; a few minutes on a large database)...' }
    else { Write-Host 'Running tests (database checks skipped: no -Database)...' }
    # One test project at a time, each with its own result file names (a whole-solution run can give two .trx files
    # the same time-stamped name).
    $testProjects = @(Get-ChildItem -LiteralPath (Join-Path $root 'tests') -Filter '*.Tests.csproj' -Recurse | Sort-Object FullName)
    $code = 0
    try {
        foreach ($project in $testProjects) {
            $name = [System.IO.Path]::GetFileNameWithoutExtension($project.Name)
            $c = Invoke-Dotnet "test `"$($project.FullName)`" --no-build -c Debug --logger `"trx;LogFileName=$name.trx`" --logger `"console;verbosity=normal`" --results-directory `"$runDir`"" (Join-Path $runDir "test-$name.txt") $root
            Write-Host "   $name finished (exit $c)"
            if ($c -ne 0) { $code = $c }
        }
    }
    finally {
        $env:MHL_LIMS_TEST_DB = $previousDb
        $env:MHL_LIMS_TEST_OUT = $previousOut
    }

    $total = 0; $passed = 0; $failed = 0; $notRun = 0
    $failures = New-Object System.Collections.Generic.List[string]
    foreach ($trx in @(Get-ChildItem -LiteralPath $runDir -Filter '*.trx' -Recurse -ErrorAction SilentlyContinue)) {
        try {
            $xml = New-Object System.Xml.XmlDocument
            $xml.Load($trx.FullName)
            $counters = $xml.SelectSingleNode("//*[local-name()='Counters']")
            if ($counters) {
                $total += [int]$counters.GetAttribute('total')
                $passed += [int]$counters.GetAttribute('passed')
                $failed += [int]$counters.GetAttribute('failed')
            }
            # The TRX counters leave notExecuted at 0 for skipped xunit tests, so count the results instead.
            $notRun += @($xml.SelectNodes("//*[local-name()='UnitTestResult'][@outcome='NotExecuted']")).Count
            foreach ($r in @($xml.SelectNodes("//*[local-name()='UnitTestResult'][@outcome='Failed']"))) {
                $message = $r.SelectSingleNode(".//*[local-name()='Message']")
                $text = if ($message) { ($message.InnerText -replace '\s+', ' ').Trim() } else { '' }
                if ($text.Length -gt 400) { $text = $text.Substring(0, 400) + '...' }
                $failures.Add("  $($r.GetAttribute('testName')): $text")
            }
        }
        catch { Add-Summary "WARNING: could not read $($trx.Name): $($_.Exception.Message)" 'Yellow' }
    }
    $line = "Tests: $total total, $passed passed, $failed failed, $notRun skipped ($(Get-Elapsed $t))"
    if ($code -ne 0 -or $failed -gt 0) {
        Add-Summary "FAILED: $line. See the test-*.txt and .trx files." 'Red'
        foreach ($f in ($failures | Select-Object -First 40)) { Add-Summary $f }
        if ($failures.Count -eq 0) {
            foreach ($project in $testProjects) {
                $name = [System.IO.Path]::GetFileNameWithoutExtension($project.Name)
                foreach ($l in (Read-Lines (Join-Path $runDir "test-$name.txt") | Where-Object { $_ -match 'error' } | Select-Object -First 10)) { Add-Summary "  ${name}: $l" }
            }
        }
        $script:ok = $false
    }
    else { Add-Summary $line 'Green' }
    if ($connection) {
        if (Test-Path -LiteralPath (Join-Path $runDir 'unmapped-tables.txt')) { Add-Summary 'Tables not mapped by the C# yet: unmapped-tables.txt' }
        if (Test-Path -LiteralPath (Join-Path $runDir 'schema-differences.txt')) { Add-Summary 'C# mapping compared with the schema: schema-differences.txt' }
        if (Test-Path -LiteralPath (Join-Path $runDir 'lookup-timings.txt')) {
            $first = @(Read-Lines (Join-Path $runDir 'lookup-timings.txt') | Select-Object -First 2)
            Add-Summary ('Lookup pages on real rows: ' + ($first -join ' '))
        }
    }
    elseif (-not $env:MHL_LIMS_TEST_DB) { Add-Summary 'Database checks: skipped (run again with -Database MhlLims_App to include them).' }

    # ---- 6. point the web app at the database (optional) ----
    if ($SetAppConnection -and $connection) {
        $readOnlyValue = if ($script:AppReadOnly) { 'true' } else { 'false' }
        # Read-only first: the connection string changes only once the right mode is stored, so a failure can never
        # leave the app pointed at the migration database with read-only mode off.
        $code2 = Invoke-Dotnet "user-secrets set Lims:ReadOnly $readOnlyValue --project `"$webProject`"" (Join-Path $runDir 'user-secrets-readonly.txt') $root
        if ($code2 -eq 0) { $code = Invoke-Dotnet "user-secrets set ConnectionStrings:Lims `"$connection`" --project `"$webProject`"" (Join-Path $runDir 'user-secrets.txt') $root }
        else { $code = -1 }
        if ($code -eq 0 -and $script:NasConnection) {
            $code3 = Invoke-Dotnet "user-secrets set ConnectionStrings:Nas `"$($script:NasConnection)`" --project `"$webProject`"" (Join-Path $runDir 'user-secrets-nas.txt') $root
            if ($code3 -eq 0) { Add-Summary 'Web app: NAS feed set to the PHL source database in sources.psd1 (read-only).' }
            else { Add-Summary "WARNING: could not set the NAS feed connection (exit $code3; see user-secrets-nas.txt)." 'Yellow' }
        }
        elseif ($code -eq 0) {
            # No usable PHL source: do not leave an old feed connection behind.
            $null = Invoke-Dotnet "user-secrets remove ConnectionStrings:Nas --project `"$webProject`"" (Join-Path $runDir 'user-secrets-nas.txt') $root
            Add-Summary 'Web app: no PHL source in sources.psd1, so the NAS feed is not set up.'
        }
        if ($code -eq 0 -and $script:ZaphodConnection) {
            $code4 = Invoke-Dotnet "user-secrets set ConnectionStrings:Zaphod `"$($script:ZaphodConnection)`" --project `"$webProject`"" (Join-Path $runDir 'user-secrets-zaphod.txt') $root
            if ($code4 -eq 0) { Add-Summary 'Web app: Zaphod set to the ZAPHOD source database in sources.psd1 (read-only, for its studies).' }
            else { Add-Summary "WARNING: could not set the Zaphod connection (exit $code4; see user-secrets-zaphod.txt)." 'Yellow' }
        }
        elseif ($code -eq 0) {
            $null = Invoke-Dotnet "user-secrets remove ConnectionStrings:Zaphod --project `"$webProject`"" (Join-Path $runDir 'user-secrets-zaphod.txt') $root
            Add-Summary 'Web app: no ZAPHOD source in sources.psd1, so studies are not read from Zaphod.'
        }
        if ($code -eq 0 -and $code2 -eq 0) {
            $mode = if ($script:AppReadOnly) { 'READ-ONLY (migration database)' } else { 'read and write' }
            Add-Summary "Web app: now uses $Database, $mode (user secrets). Start it with: dotnet run --project src\MhlLims.Web" 'Green'
        }
        else {
            Add-Summary "WARNING: could not set the web app's database (exit $code / $code2; see user-secrets*.txt). The app may still use the previous database." 'Yellow'
            $script:ok = $false
        }
    }
}

try { Invoke-Steps }
catch {
    Add-Summary "FAILED: $($_.Exception.Message)" 'Red'
    $script:ok = $false
}
finally {
    Add-Summary ''
    Add-Summary "Results: $runDir"
    Save-Summary
}
if ($script:ok) { Write-Host 'Done.' -ForegroundColor Green; exit 0 } else { exit 1 }
