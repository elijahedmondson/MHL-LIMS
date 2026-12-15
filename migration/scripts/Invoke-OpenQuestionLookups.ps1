<#
.SYNOPSIS
  READ-ONLY lookups in FASDATA and ZAPHOD that answer open questions (docs/open-questions.md, "Lookup NN").

.DESCRIPTION
  Uses the same config file as Invoke-LegacySchemaSnapshot.ps1 and takes the server of the sources whose
  Database is FASDATA and ZAPHOD. Connects with Windows authentication and ApplicationIntent=ReadOnly, runs
  SELECT statements only, and writes one CSV per lookup to the output folder (lookup-NN-name.csv) plus
  lookup-summary.csv (row count or error for each lookup). A lookup that fails does not stop the others.

  The results hold codes, counts, dates and dollar amounts only: no names, e-mail addresses, descriptions
  or comments. They are still internal data, so they go to migration\out, which is git-ignored.

  Written without access to SQL Server or PowerShell to test it (December 2026); if a lookup fails,
  lookup-summary.csv has the message.

.PARAMETER ConfigPath  Path to sources.psd1 (the same file the snapshot uses).
.PARAMETER OutDir      Where the CSV files go (default: migration\out).
.PARAMETER Only        Optional lookup number as two digits (01 to 26). With powershell.exe -File give one only.

.EXAMPLE
  powershell.exe -ExecutionPolicy Bypass -File .\Invoke-OpenQuestionLookups.ps1 -ConfigPath ..\config\sources.psd1
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)] [string] $ConfigPath,
    [string] $OutDir,
    [string[]] $Only
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$config = Import-PowerShellDataFile -Path $ConfigPath
if (-not $OutDir) {
    # Worked out here, not as a param() default: Windows PowerShell 5.1 leaves $PSScriptRoot empty there
    # when the script is started with powershell.exe -File.
    $scriptDir = $PSScriptRoot
    if (-not $scriptDir) { try { $scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path } catch { $scriptDir = $null } }
    if (-not $scriptDir) { $scriptDir = (Get-Location).Path }
    $OutDir = Join-Path $scriptDir '..\out'
}
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$OutDir = (Resolve-Path -LiteralPath $OutDir).Path

function Open-ReadOnlyConnection([string] $server, [string] $database) {
    $csb = New-Object System.Data.SqlClient.SqlConnectionStringBuilder
    $csb['Data Source'] = $server
    $csb['Initial Catalog'] = $database
    $csb['Integrated Security'] = $true          # Windows authentication only
    $csb['ApplicationIntent'] = 'ReadOnly'
    $csb['Application Name'] = 'MHL-LIMS-open-question-lookups'
    $csb['Connect Timeout'] = 30
    $csb['Encrypt'] = $true
    $csb['TrustServerCertificate'] = $true       # internal servers often have private certificates
    $cn = New-Object System.Data.SqlClient.SqlConnection($csb.ConnectionString)
    $cn.Open()
    return $cn
}

function Invoke-Select([System.Data.SqlClient.SqlConnection] $cn, [string] $sql) {
    # Safety net: this script must only ever read.
    if ($sql -notmatch '^\s*(SELECT|WITH)\b') { throw "Refusing to run non-SELECT statement: $sql" }
    if ($sql -match '\b(INSERT|UPDATE|DELETE|MERGE|DROP|ALTER|CREATE|TRUNCATE|EXEC|EXECUTE|GRANT|REVOKE|DENY)\b') { throw "Refusing to run a statement that could change something: $sql" }
    $cmd = $cn.CreateCommand(); $cmd.CommandText = $sql; $cmd.CommandTimeout = 300
    $da = New-Object System.Data.SqlClient.SqlDataAdapter($cmd)
    $dt = New-Object System.Data.DataTable
    [void]$da.Fill($dt)
    return , $dt
}

function Export-Table($dt, [string] $path) {
    if ($dt.Rows.Count -eq 0) {
        # Export-Csv writes nothing for no rows; keep the header so an empty answer is visible.
        $names = @($dt.Columns | ForEach-Object { '"' + $_.ColumnName + '"' })
        Set-Content -Path $path -Value ($names -join ',') -Encoding UTF8
        return
    }
    $dt | Select-Object * -ExcludeProperty RowError, RowState, Table, ItemArray, HasErrors | Export-Csv -NoTypeInformation -Encoding UTF8 -Path $path
}

# Each lookup: number, file name, database, the open questions it answers, and one SELECT (or WITH ... SELECT).
$lookups = @(
    @{
        Id = '01'; Name = 'contract-years'; Db = 'FASDATA'; Questions = '1, 84'
        Sql = @'
SELECT t_table_code AS ContractYear, t_table_descrip AS BeginAndEndDates
FROM dbo.fas_sys_table
WHERE t_table_sys = 'FAS' AND t_table_set = 'CYDTS'
ORDER BY t_table_code
'@
    }
    @{
        Id = '02'; Name = 'phl-key'; Db = 'FASDATA'; Questions = '84'
        Sql = @'
SELECT phl_key AS PhlKey, effective_date AS EffectiveDate
FROM dbo.phl_key
'@
    }
    @{
        # Request IDs are typed by hand in PHL.exe, so this shows the convention staff followed, not a counter.
        Id = '03'; Name = 'request-year-by-month'; Db = 'FASDATA'; Questions = '84'
        Sql = @'
SELECT CONVERT(char(7), r_rec_date, 120) AS ReceivedMonth, r_lab AS Lab, LEFT(r_req_id, 2) AS RequestYear,
       COUNT(*) AS Requests, MIN(r_req_id) AS LowestRequest, MAX(r_req_id) AS HighestRequest
FROM dbo.phl_request
WHERE r_rec_date >= '20240701' AND r_rec_date < DATEADD(day, 1, GETDATE())
GROUP BY CONVERT(char(7), r_rec_date, 120), r_lab, LEFT(r_req_id, 2)
ORDER BY ReceivedMonth, Lab, RequestYear
'@
    }
    @{
        # Each PHL number counted once, in the month of the first request that has it (follow-ons and PA copies repeat numbers).
        Id = '04'; Name = 'phl-number-year-by-month'; Db = 'FASDATA'; Questions = '84'
        Sql = @'
WITH firstSeen AS (
    SELECT p.p_phl_no, MIN(r.r_rec_date) AS FirstReceived
    FROM dbo.phl_phl_no AS p
    JOIN dbo.phl_request AS r ON r.r_lab = p.p_lab AND r.r_req_id = p.p_req_id
    GROUP BY p.p_phl_no
)
SELECT CONVERT(char(7), FirstReceived, 120) AS FirstReceivedMonth, LEFT(p_phl_no, 2) AS PhlYear,
       COUNT(*) AS PhlNumbers, MIN(p_phl_no) AS LowestPhl, MAX(p_phl_no) AS HighestPhl
FROM firstSeen
WHERE FirstReceived >= '20240701' AND FirstReceived < DATEADD(day, 1, GETDATE())
GROUP BY CONVERT(char(7), FirstReceived, 120), LEFT(p_phl_no, 2)
ORDER BY FirstReceivedMonth, PhlYear
'@
    }
    @{
        # TEAMS is left out (its descriptions may be staff names), and AREPA's descriptions are withheld:
        # PHL.exe also uses that set as its pathologist pick list. Turnaround times (TURNA) live in phl_sys_table.
        Id = '05'; Name = 'phl-code-sets'; Db = 'FASDATA'; Questions = '14, 42'
        Sql = @'
SELECT 'fas_sys_table' AS SourceTable, t_table_set AS CodeSet, t_table_code AS Code,
       CASE WHEN t_table_set = 'AREPA' THEN NULL ELSE t_table_descrip END AS Description
FROM dbo.fas_sys_table
WHERE t_table_sys = 'PHL'
  AND t_table_set IN ('REQTY', 'SPECI', 'FIXAT', 'IDISP', 'PRIOR', 'STAIN', 'CHGTY', 'AREHP', 'AREPA')
UNION ALL
SELECT 'phl_sys_table', t_table_set, t_table_code, t_table_descrip
FROM dbo.phl_sys_table
WHERE t_table_set = 'TURNA'
ORDER BY 1, 2, 3
'@
    }
    @{
        # Sizes only, no values: some sets hold folders, servers or e-mail settings.
        Id = '06'; Name = 'phl-code-set-sizes'; Db = 'FASDATA'; Questions = '14'
        Sql = @'
SELECT 'fas_sys_table' AS SourceTable, t_table_sys AS SystemCode, t_table_set AS CodeSet, COUNT(*) AS Codes
FROM dbo.fas_sys_table
WHERE t_table_sys = 'PHL'
GROUP BY t_table_sys, t_table_set
UNION ALL
SELECT 'phl_sys_table', t_table_sys, t_table_set, COUNT(*)
FROM dbo.phl_sys_table
GROUP BY t_table_sys, t_table_set
ORDER BY 1, 2, 3
'@
    }
    @{
        Id = '07'; Name = 'requests-by-lab'; Db = 'FASDATA'; Questions = '85'
        Sql = @'
SELECT r_lab AS Lab, COUNT(*) AS Requests, MIN(r_rec_date) AS FirstReceived, MAX(r_rec_date) AS LastReceived
FROM dbo.phl_request
GROUP BY r_lab
ORDER BY r_lab
'@
    }
    @{
        Id = '08'; Name = 'request-ids-in-both-labs'; Db = 'FASDATA'; Questions = '85'
        Sql = @'
WITH d AS (
    SELECT r_req_id, MIN(r_lab) AS LabA, MAX(r_lab) AS LabB, MAX(r_rec_date) AS LastReceived
    FROM dbo.phl_request
    GROUP BY r_req_id
    HAVING COUNT(DISTINCT r_lab) > 1
)
SELECT LabA, LabB, YEAR(LastReceived) AS YearOfLaterRequest, COUNT(*) AS RequestIds
FROM d
GROUP BY LabA, LabB, YEAR(LastReceived)
ORDER BY YearOfLaterRequest DESC, LabA, LabB
'@
    }
    @{
        Id = '09'; Name = 'lettered-requests'; Db = 'FASDATA'; Questions = '91'
        Sql = @'
SELECT r.r_lab AS Lab, YEAR(r.r_rec_date) AS YearReceived, COUNT(*) AS LetteredRequests,
       COUNT(b.r_req_id) AS FirstRequestFound
FROM dbo.phl_request AS r
LEFT JOIN dbo.phl_request AS b ON b.r_lab = r.r_lab AND b.r_req_id = LEFT(r.r_req_id, 6)
WHERE r.r_req_id LIKE '[0-9][0-9][0-9][0-9][0-9][0-9][A-Za-z]'
GROUP BY r.r_lab, YEAR(r.r_rec_date)
ORDER BY YearReceived DESC, Lab
'@
    }
    @{
        Id = '10'; Name = 'follow-on-phl-numbers'; Db = 'FASDATA'; Questions = '91'
        Sql = @'
SELECT p.p_lab AS Lab, COUNT(*) AS LinesOnLetteredRequests, COUNT(q.p_phl_no) AS SamePhlOnFirstRequest
FROM dbo.phl_phl_no AS p
LEFT JOIN dbo.phl_phl_no AS q ON q.p_lab = p.p_lab AND q.p_phl_no = p.p_phl_no AND q.p_req_id = LEFT(p.p_req_id, 6)
WHERE p.p_req_id LIKE '[0-9][0-9][0-9][0-9][0-9][0-9][A-Za-z]'
GROUP BY p.p_lab
ORDER BY Lab
'@
    }
    @{
        Id = '11'; Name = 'zaphod-animal-rows-per-phl'; Db = 'ZAPHOD'; Questions = '91'
        Sql = @'
SELECT n AS AnimalRowsForOnePhlNumber, COUNT(*) AS PhlNumbers
FROM (SELECT PHLNbr, COUNT(*) AS n FROM dbo.tblAnimals
      WHERE LTRIM(RTRIM(ISNULL(PHLNbr, ''))) <> ''
      GROUP BY PHLNbr) AS x
GROUP BY n
ORDER BY n
'@
    }
    @{
        # NAS numbers compared without spaces or dashes, so "CS-012345" and "CS012345" count as one.
        Id = '12'; Name = 'requests-per-nas-number'; Db = 'FASDATA'; Questions = '52'
        Sql = @'
SELECT Lab, RequestsOnNasNumber, COUNT(*) AS NasNumbers
FROM (SELECT r_lab AS Lab, REPLACE(REPLACE(UPPER(r_apo_no), '-', ''), ' ', '') AS NasNumber, COUNT(*) AS RequestsOnNasNumber
      FROM dbo.phl_request
      WHERE LTRIM(RTRIM(ISNULL(r_apo_no, ''))) <> '' AND r_rec_date >= '20240101'
      GROUP BY r_lab, REPLACE(REPLACE(UPPER(r_apo_no), '-', ''), ' ', '')) AS x
GROUP BY Lab, RequestsOnNasNumber
ORDER BY Lab, RequestsOnNasNumber
'@
    }
    @{
        Id = '13'; Name = 'nas-service-areas'; Db = 'FASDATA'; Questions = '94'
        Sql = @'
SELECT ServiceAreaId, ServiceAreaName, COUNT(*) AS NasRows, COUNT(DISTINCT RequestDisplayId) AS NasRequests,
       MIN(DateRequestSubmitted) AS FirstSubmitted, MAX(DateRequestSubmitted) AS LastSubmitted
FROM dbo.nas_information
GROUP BY ServiceAreaId, ServiceAreaName
ORDER BY NasRows DESC
'@
    }
    @{
        # Only NAS requests that a PHL.exe request since 2023 names in r_apo_no (PHL.exe stores NAS's own form, CS012345),
        # with every service area on them. COLLATE: nas_information came from another server and may differ.
        Id = '14'; Name = 'nas-amounts'; Db = 'FASDATA'; Questions = '94'
        Sql = @'
WITH apo AS (
    SELECT DISTINCT REPLACE(REPLACE(UPPER(r_apo_no), '-', ''), ' ', '') COLLATE DATABASE_DEFAULT AS NasNumber
    FROM dbo.phl_request
    WHERE r_rec_date >= '20230101' AND LTRIM(RTRIM(ISNULL(r_apo_no, ''))) <> ''
)
SELECT n.RequestDisplayId, n.ServiceAreaId, n.ServiceAreaName, n.RequestStatus, n.FiscalAuthorityReviewedResult,
       n.TotalEstimatedCost, n.ServiceAreaEstimatedCost, n.ServiceAreaEstimatedCostAdjusted, n.AuthorizedAmount,
       n.DateRequestSubmitted, n.DateFullyReviewedAndAuthorized, n.DateWorkStarted, n.DateWorkCompleted, n.DateWorkCancelled
FROM dbo.nas_information AS n
JOIN apo ON apo.NasNumber = UPPER(LTRIM(RTRIM(n.RequestDisplayId))) COLLATE DATABASE_DEFAULT
ORDER BY n.RequestDisplayId, n.ServiceAreaId
'@
    }
    @{
        Id = '15'; Name = 'nas-number-forms'; Db = 'FASDATA'; Questions = '95'
        Sql = @'
SELECT r_lab AS Lab,
       CASE WHEN LTRIM(RTRIM(ISNULL(r_apo_no, ''))) = '' THEN 'blank'
            WHEN UPPER(LTRIM(r_apo_no)) LIKE 'CS-%' THEN 'starts with CS-'
            WHEN UPPER(LTRIM(r_apo_no)) LIKE 'CS%' THEN 'starts with CS'
            WHEN LTRIM(r_apo_no) LIKE '[0-9]%' THEN 'digits'
            ELSE 'other' END AS NasNumberForm,
       COUNT(*) AS Requests, MIN(r_rec_date) AS FirstReceived, MAX(r_rec_date) AS LastReceived
FROM dbo.phl_request
WHERE r_rec_date >= '20200101'
GROUP BY r_lab,
       CASE WHEN LTRIM(RTRIM(ISNULL(r_apo_no, ''))) = '' THEN 'blank'
            WHEN UPPER(LTRIM(r_apo_no)) LIKE 'CS-%' THEN 'starts with CS-'
            WHEN UPPER(LTRIM(r_apo_no)) LIKE 'CS%' THEN 'starts with CS'
            WHEN LTRIM(r_apo_no) LIKE '[0-9]%' THEN 'digits'
            ELSE 'other' END
ORDER BY Lab, Requests DESC
'@
    }
    @{
        Id = '16'; Name = 'zaphod-diagnosis-codes'; Db = 'ZAPHOD'; Questions = '21, 28'
        Sql = @'
SELECT 'tblDiagnosis.Code' AS List, CAST(NULL AS int) AS Id,
       COALESCE(NULLIF(LTRIM(RTRIM(Code)), ''), '(blank)') AS Entry, CAST(NULL AS varchar(10)) AS ListCode, COUNT(*) AS Diagnoses
FROM dbo.tblDiagnosis
GROUP BY COALESCE(NULLIF(LTRIM(RTRIM(Code)), ''), '(blank)')
UNION ALL SELECT 'tblHN', HNID, HN, Code, NULL FROM dbo.tblHN
UNION ALL SELECT 'tblNeoplasm', NeoplasmID, Neoplasm, Code, NULL FROM dbo.tblNeoplasm
UNION ALL SELECT 'tblSeverity', SeverityID, Severity, Code, NULL FROM dbo.tblSeverity
UNION ALL SELECT 'tblDistribution', DistributionID, Distribution, Code, NULL FROM dbo.tblDistribution
ORDER BY 1, 2, 3
'@
    }
    @{
        Id = '17'; Name = 'zaphod-diagnosis-qualifiers-used'; Db = 'ZAPHOD'; Questions = '21, 28'
        Sql = @'
SELECT CASE WHEN d.DiagnosisID IS NULL THEN '(diagnosis not in tblDiagnosis)'
            ELSE COALESCE(NULLIF(LTRIM(RTRIM(d.Code)), ''), '(blank)') END AS DiagnosisCode, COUNT(*) AS DiagnosesRecorded,
       SUM(CASE WHEN pd.SeverityID > 0 THEN 1 ELSE 0 END) AS WithSeverity,
       SUM(CASE WHEN pd.DistributionID > 0 THEN 1 ELSE 0 END) AS WithDistribution,
       SUM(CASE WHEN pd.NeoplasmID > 0 THEN 1 ELSE 0 END) AS WithNeoplasm,
       SUM(CASE WHEN pd.HNID > 0 THEN 1 ELSE 0 END) AS WithHN,
       SUM(CASE WHEN pd.PairedOrgansID > 0 THEN 1 ELSE 0 END) AS WithPairedOrganSide
FROM dbo.tblPathologyDiagnoses AS pd
LEFT JOIN dbo.tblDiagnosis AS d ON d.DiagnosisID = pd.DiagnosisID
GROUP BY CASE WHEN d.DiagnosisID IS NULL THEN '(diagnosis not in tblDiagnosis)'
              ELSE COALESCE(NULLIF(LTRIM(RTRIM(d.Code)), ''), '(blank)') END
ORDER BY DiagnosesRecorded DESC
'@
    }
    @{
        # sys.databases is visible to every login; it shows whether FASPROD exists on this server and how each database is set up.
        Id = '18'; Name = 'databases-on-server'; Db = 'FASDATA'; Questions = '103'
        Sql = @'
SELECT name AS DatabaseName, database_id AS DatabaseId, create_date AS Created, compatibility_level AS CompatibilityLevel,
       state_desc AS DatabaseState, user_access_desc AS UserAccess, is_read_only AS IsReadOnly,
       is_published AS IsPublished, is_subscribed AS IsSubscribed, is_merge_published AS IsMergePublished,
       recovery_model_desc AS RecoveryModel, @@SERVERNAME AS ServerName
FROM sys.databases
WHERE name LIKE 'FAS%' OR name LIKE 'ZAPHOD%' OR name LIKE 'CSAS%' OR name LIKE 'PHL%'
ORDER BY name
'@
    }
    @{
        # c_extract_date before 1950 is a placeholder, treated as never sent (as 130_load_charges.sql does).
        Id = '19'; Name = 'unsent-legacy-charges'; Db = 'FASDATA'; Questions = '105'
        Sql = @'
SELECT c.c_lab AS Lab, YEAR(c.c_charge_date) AS ChargeYear, COUNT(*) AS UnsentCharges,
       SUM(c.c_charge_units * c.c_charge_price) AS Amount,
       SUM(CASE WHEN r.r_charge_type IN ('N', 'L') THEN 1 ELSE 0 END) AS OnNoChargeOrCancelledRequests,
       SUM(CASE WHEN r.r_req_id IS NULL THEN 1 ELSE 0 END) AS WithNoRequest
FROM dbo.phl_charge AS c
LEFT JOIN dbo.phl_request AS r ON r.r_lab = c.c_lab AND r.r_req_id = c.c_req_id
WHERE c.c_extract_date IS NULL OR c.c_extract_date < '19500101'
GROUP BY c.c_lab, YEAR(c.c_charge_date)
ORDER BY ChargeYear DESC, Lab
'@
    }
    @{
        Id = '20'; Name = 'odd-dates'; Db = 'FASDATA'; Questions = '105'
        Sql = @'
SELECT 'phl_charge.c_charge_date' AS DateColumn, YEAR(c_charge_date) AS DateYear, COUNT(*) AS RowsFound,
       MIN(c_charge_date) AS Earliest, MAX(c_charge_date) AS Latest
FROM dbo.phl_charge
WHERE c_charge_date < '19950101' OR c_charge_date > DATEADD(day, 31, GETDATE())
GROUP BY YEAR(c_charge_date)
UNION ALL
SELECT 'phl_request.r_rec_date', YEAR(r_rec_date), COUNT(*), MIN(r_rec_date), MAX(r_rec_date)
FROM dbo.phl_request
WHERE r_rec_date < '19950101' OR r_rec_date > DATEADD(day, 31, GETDATE())
GROUP BY YEAR(r_rec_date)
ORDER BY 1, 2
'@
    }
    @{
        Id = '21'; Name = 'portal-accounts'; Db = 'FASDATA'; Questions = '106'
        Sql = @'
SELECT COUNT(*) AS Accounts,
       SUM(CASE WHEN IsDeleted = 1 THEN 1 ELSE 0 END) AS Deleted,
       MIN(DateCreated) AS FirstCreated, MAX(DateCreated) AS LastCreated, MAX(LastModified) AS LastChanged,
       SUM(CASE WHEN DateCreated >= DATEADD(year, -1, GETDATE()) THEN 1 ELSE 0 END) AS CreatedInLastYear
FROM dbo.phl_User
'@
    }
    @{
        Id = '22'; Name = 'portal-roles'; Db = 'FASDATA'; Questions = '106'
        Sql = @'
SELECT r.Id AS RoleId, r.RoleName, COUNT(u.Id) AS Accounts
FROM dbo.phl_Role AS r
LEFT JOIN dbo.phl_User AS u ON u.RoleId = r.Id
GROUP BY r.Id, r.RoleName
ORDER BY r.Id
'@
    }
    @{
        Id = '23'; Name = 'portal-status-names'; Db = 'FASDATA'; Questions = '106'
        Sql = @'
SELECT Id, TrackingName, StatusName, Weight
FROM dbo.phl_HpStatus
ORDER BY Weight, Id
'@
    }
    # ---- Added 15 December 2026, after the first run ----
    @{
        # Each price PHL.exe charged for each HP code since August 2024, with the first and last date: shows when prices changed.
        Id = '24'; Name = 'prices-charged'; Db = 'FASDATA'; Questions = '1, 2'
        Sql = @'
SELECT c_charge_code AS ChargeCode, c_charge_price AS UnitPrice, COUNT(*) AS Charges,
       MIN(c_charge_date) AS FirstCharged, MAX(c_charge_date) AS LastCharged
FROM dbo.phl_charge
WHERE c_lab = 'HP' AND c_charge_date >= '20240801' AND c_charge_date < DATEADD(day, 1, GETDATE())
GROUP BY c_charge_code, c_charge_price
ORDER BY c_charge_code, FirstCharged
'@
    }
    @{
        # The dictionary terms that ask for an HN value or only a paired-organ side, and how often each was used.
        Id = '25'; Name = 'zaphod-hn-hx-terms'; Db = 'ZAPHOD'; Questions = '21, 28'
        Sql = @'
SELECT d.Code AS DiagnosisCode, o.Organ, d.Diagnosis, COUNT(pd.PathologyDiagnosisID) AS TimesUsed
FROM dbo.tblDiagnosis AS d
LEFT JOIN dbo.tblOrgans AS o ON o.OrganID = d.OrganID
LEFT JOIN dbo.tblPathologyDiagnoses AS pd ON pd.DiagnosisID = d.DiagnosisID
WHERE d.Code IN ('HN', 'Hx')
GROUP BY d.Code, o.Organ, d.Diagnosis
ORDER BY d.Code, TimesUsed DESC
'@
    }
    @{
        # Which lab's charge codes (first two letters) are charged on which lab's requests, by year, and how many were sent.
        Id = '26'; Name = 'charge-code-lab-by-request-lab'; Db = 'FASDATA'; Questions = '11, 108'
        Sql = @'
SELECT c_lab AS RequestLab, LEFT(c_charge_code, 2) AS CodeLab, YEAR(c_charge_date) AS ChargeYear,
       COUNT(*) AS Charges, SUM(CASE WHEN c_extract_date >= '19500101' THEN 1 ELSE 0 END) AS SentInRpt080
FROM dbo.phl_charge
WHERE c_charge_date >= '20180101' AND c_charge_date < DATEADD(day, 1, GETDATE())
GROUP BY c_lab, LEFT(c_charge_code, 2), YEAR(c_charge_date)
ORDER BY ChargeYear DESC, RequestLab, CodeLab
'@
    }
)

# Servers from the config: the sources whose database is FASDATA or ZAPHOD.
if ($Only) { $Only = @($Only | ForEach-Object { if ("$_" -match '^\d+$') { '{0:D2}' -f [int]"$_" } else { "$_" } }) }
$servers = @{}
foreach ($src in $config.Sources) {
    if ($src.Database -eq 'FASDATA' -or $src.Database -eq 'ZAPHOD') { $servers[[string]$src.Database] = [string]$src.Server }
}

$connections = @{}
$connectErrors = @{}
$summary = New-Object System.Collections.Generic.List[object]
try {
    foreach ($l in $lookups) {
        if ($Only -and ($Only -notcontains $l.Id)) { continue }
        $file = Join-Path $OutDir ('lookup-{0}-{1}.csv' -f $l.Id, $l.Name)
        $row = [ordered]@{ Lookup = $l.Id; Name = $l.Name; Database = $l.Db; Questions = $l.Questions; Rows = ''; Error = '' }
        try {
            if ($connectErrors.ContainsKey($l.Db)) { throw $connectErrors[$l.Db] }
            if (-not $servers.ContainsKey($l.Db)) { throw "No source with Database = '$($l.Db)' in $ConfigPath" }
            if (-not $connections.ContainsKey($l.Db)) {
                try { $connections[$l.Db] = Open-ReadOnlyConnection $servers[$l.Db] $l.Db }
                catch { $connectErrors[$l.Db] = "Cannot connect to $($l.Db): $($_.Exception.Message)"; throw $connectErrors[$l.Db] }
            }
            $dt = Invoke-Select $connections[$l.Db] $l.Sql
            Export-Table $dt $file
            $row.Rows = $dt.Rows.Count
            Write-Host ("{0} {1}: {2} rows" -f $l.Id, $l.Name, $dt.Rows.Count)
        }
        catch {
            $row.Error = $_.Exception.Message
            Write-Warning ("{0} {1}: {2}" -f $l.Id, $l.Name, $_.Exception.Message)
        }
        $summary.Add([pscustomobject]$row)
    }
}
finally {
    foreach ($cn in $connections.Values) { if ($cn) { $cn.Dispose() } }
}

$summaryPath = Join-Path $OutDir 'lookup-summary.csv'
$summary | Export-Csv -NoTypeInformation -Encoding UTF8 -Path $summaryPath
Write-Host "Done. CSV files are in $OutDir (summary: lookup-summary.csv)." -ForegroundColor Green
