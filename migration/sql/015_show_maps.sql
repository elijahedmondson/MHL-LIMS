/* =============================================================================
   MHL LIMS migration  -  015_show_maps.sql   (READ ONLY)
   Shows the translation tables the loaders use, for the pathologists and the lab lead to review before a load
   (runbook step 7). Nothing is changed. Run with:
     Invoke-SqlFile.ps1 -ConfigPath ..\config\sources.psd1 -File ..\sql\015_show_maps.sql
   The full list is saved as a CSV in migration\out\runs\<date-time>-015_show_maps\.
   ============================================================================= */
SET NOCOUNT ON;

SELECT MapName, COUNT(*) AS Rows,
       SUM(CASE WHEN Notes LIKE N'%guess%' THEN 1 ELSE 0 END) AS MarkedGuess
FROM legacy.MapValue
GROUP BY MapName
ORDER BY MapName;

SELECT MapName, SourceValue, TargetValue, Notes
FROM legacy.MapValue
ORDER BY MapName, SourceValue;
GO
