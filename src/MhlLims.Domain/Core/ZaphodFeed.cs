using System.Globalization;

namespace MhlLims.Domain.Core;

/// <summary>One row of the investigator registry (FASDATA dbo.ssg_investigators), which PHL.exe and Zaphod share.</summary>
public sealed record SsgInvestigatorRow(int InvesNo, string? Sys, string? LastName, string? FirstName, string? Title, string? Institute,
    string? Division, string? Email, string? Phone, string? ActInact, DateTime? UpdatedAt);

/// <summary>One study in Zaphod (ZAPHOD dbo.tblStudies). InvestigatorId is the registry's i_inves_no.</summary>
public sealed record ZaphodStudyRow(string? ZapNumber, int InvestigatorId, string? Title, string? Remarks, bool Obsolete, DateTime? DateEntered,
    int? NecropsyProtocolId = null, int? TrimProtocolId = null);

/// <summary>One group of a Zaphod study (ZAPHOD dbo.tblGroup).</summary>
public sealed record ZaphodGroupRow(string? ZapNumber, string? GroupId, string? GroupNumber, string? Sex, string? Name, string? Genotype,
    string? Treatment, string? Description);

/// <summary>What the LIMS keeps of a registry investigator (lims.Investigator).</summary>
public sealed record ZaphodInvestigator(int InvesNo, string LastName, string? FirstName, string? Title, string? Institute, string? Division,
    string? Email, string? Phone, bool IsActive);

/// <summary>What the LIMS keeps of a Zaphod study (lims.Study). InvesNo: the registry number of its investigator.</summary>
/// <param name="NecropsyZaphodId">Zaphod's id of the study's necropsy protocol (tblStudies.NecropsyProtocolID); TrimZaphodId likewise.</param>
public sealed record ZaphodStudy(string ZapNumber, int InvesNo, string? Title, string? Remarks, bool IsObsolete, int? NecropsyZaphodId = null, int? TrimZaphodId = null);

/// <summary>What the LIMS keeps of a Zaphod group (lims.StudyGroup).</summary>
public sealed record ZaphodGroup(string ZapNumber, string GroupCode, string? Name, string? Sex, string? Genotype, string? Treatment);

/// <summary>Add: new in the LIMS. Link: an investigator made in the LIMS gets the registry number. Update: fields change.</summary>
public enum ZaphodPlanKind { Add, Link, Update }

public sealed record ZaphodInvestigatorItem(ZaphodInvestigator Record, ZaphodPlanKind Kind, int? LimsId);

/// <param name="InvestigatorUnknown">The study's investigator is in neither the registry nor the LIMS: it goes to the placeholder investigator.</param>
public sealed record ZaphodStudyItem(ZaphodStudy Record, ZaphodPlanKind Kind, int? LimsId, IReadOnlyList<NasFieldChange> Changes, bool InvestigatorUnknown);

public sealed record ZaphodGroupItem(ZaphodGroup Record, ZaphodPlanKind Kind, int? LimsId, IReadOnlyList<NasFieldChange> Changes);

/// <summary>What bringing the LIMS up to date from Zaphod would do, and what it cannot settle.</summary>
public sealed record ZaphodSyncPlan(
    IReadOnlyList<ZaphodInvestigatorItem> Investigators, IReadOnlyList<ZaphodStudyItem> Studies, IReadOnlyList<ZaphodGroupItem> Groups,
    IReadOnlyList<string> Issues, int StudiesRead, int GroupsRead, int RegistryRead)
{
    public int StudiesAdded => Studies.Count(s => s.Kind == ZaphodPlanKind.Add);
    public int StudiesChanged => Studies.Count(s => s.Kind == ZaphodPlanKind.Update);
    public int GroupsAdded => Groups.Count(g => g.Kind == ZaphodPlanKind.Add);
    public int GroupsChanged => Groups.Count(g => g.Kind == ZaphodPlanKind.Update);
    public int InvestigatorsAdded => Investigators.Count(i => i.Kind == ZaphodPlanKind.Add);
    public int InvestigatorsLinked => Investigators.Count(i => i.Kind == ZaphodPlanKind.Link);
    public bool HasChanges => Investigators.Count + Studies.Count + Groups.Count > 0;
}

/// <summary>
/// While Zaphod is still used for necropsy and pathology, it owns studies: staff make a study (its ZAP number, title,
/// investigator and groups) in Zaphod, and the LIMS reads it, read-only, from Zaphod's tblStudies and tblGroup and the
/// investigator registry (ssg_investigators), with the migration's rules (migration/sql/100_load_reference.sql and
/// 210_load_zaphod_studies.sql):
/// <list type="bullet">
/// <item>Investigators: the registry's PHL system, the latest row per number. One the LIMS lacks is added, unless an
/// investigator made in the LIMS has the same last and first names and no registry number: that one gets the number
/// (so Zaphod's studies and the LIMS's requests name the same person). Investigators the LIMS has are not changed.</item>
/// <item>Studies: by ZAP number (letter case ignored). New ones are added; the title, remarks, obsolete flag and
/// investigator of one that came from Zaphod follow Zaphod. A study made in the LIMS under the same number is left
/// alone and reported.</item>
/// <item>Groups: by study and group code. New ones are added; name, sex, genotype and treatment (with Zaphod's
/// description after " | ") follow Zaphod. Groups the LIMS added to a study are left alone.</item>
/// </list>
/// Nothing is ever deleted.
/// </summary>
public static class ZaphodFeed
{
    /// <summary>The investigator a study gets when Zaphod's InvestigatorID is in neither the registry nor the LIMS (the migration's placeholder).</summary>
    public const string PlaceholderInvestigator = "(no investigator on legacy request)";

    // ---------- the rows, cleaned as the migration cleans them ----------

    public static IReadOnlyList<ZaphodInvestigator> Registry(IEnumerable<SsgInvestigatorRow> rows) =>
        rows.Where(r => string.Equals(Trim(r.Sys), "PHL", StringComparison.OrdinalIgnoreCase) && r.InvesNo > 0)
            .GroupBy(r => r.InvesNo)
            .Select(g => g.OrderByDescending(r => r.UpdatedAt ?? DateTime.MinValue).First())
            .Select(r => new ZaphodInvestigator(r.InvesNo, Clip(r.LastName, 100) ?? "(unknown)", Clip(r.FirstName, 100), Clip(r.Title, 100),
                Clip(r.Institute, 100), Clip(r.Division, 100), Clip(r.Email, 256), Clip(r.Phone, 50),
                !(Trim(r.ActInact) is { } a && (a.Equals("I", StringComparison.OrdinalIgnoreCase) || a.Equals("N", StringComparison.OrdinalIgnoreCase)))))
            .OrderBy(i => i.InvesNo)
            .ToList();

    public static IReadOnlyList<ZaphodStudy> Studies(IEnumerable<ZaphodStudyRow> rows) =>
        rows.Select(r => (Row: r, Zap: Clip(r.ZapNumber, 20)))
            .Where(x => x.Zap is not null)
            .GroupBy(x => x.Zap!, StringComparer.OrdinalIgnoreCase)
            .Select(g => g.OrderBy(x => x.Row.DateEntered ?? DateTime.MaxValue).First())
            .Select(x => new ZaphodStudy(x.Zap!, x.Row.InvestigatorId, Clip(x.Row.Title, 400), Trim(x.Row.Remarks), x.Row.Obsolete,
                x.Row.NecropsyProtocolId is > 0 ? x.Row.NecropsyProtocolId : null, x.Row.TrimProtocolId is > 0 ? x.Row.TrimProtocolId : null))
            .OrderBy(s => s.ZapNumber, StringComparer.OrdinalIgnoreCase)
            .ToList();

    public static IReadOnlyList<ZaphodGroup> Groups(IEnumerable<ZaphodGroupRow> rows) =>
        rows.Select(r => (Row: r, Zap: Clip(r.ZapNumber, 20), Code: Clip(r.GroupId, 20)))
            .Where(x => x.Zap is not null && x.Code is not null)
            .GroupBy(x => (Zap: x.Zap!.ToUpperInvariant(), Code: x.Code!.ToUpperInvariant()))
            .Select(g => g.OrderBy(x => x.Row.GroupNumber ?? string.Empty, StringComparer.Ordinal).First())
            .Select(x => new ZaphodGroup(x.Zap!, x.Code!, Clip(x.Row.Name, 200), Sex(x.Row.Sex), Clip(x.Row.Genotype, 200),
                Clip(SqlTrim(x.Row.Description) is { } d ? $"{SqlTrim(x.Row.Treatment)} | {d}" : x.Row.Treatment, 400)))
            .ToList();

    /// <summary>M, F or U from Zaphod's sex column, as the migration maps it (legacy.MapValue SEX); anything else is left blank.</summary>
    public static string? Sex(string? value)
    {
        var s = (Trim(value) ?? string.Empty).ToUpperInvariant();
        return s switch
        {
            "M" or "MALE" => "M",
            "F" or "FEMALE" => "F",
            "U" or "UNKNOWN" or "MIXED" or "BOTH" => "U",
            _ => null,
        };
    }

    // ---------- the plan ----------

    /// <summary>
    /// Compares Zaphod (and the registry) with what the LIMS has. <paramref name="necropsyProtocols"/> and
    /// <paramref name="trimProtocols"/>: the LIMS's protocols by Zaphod's protocol id (LegacyZaphodProtocolId), with their
    /// names; a study's protocols follow Zaphod's when Zaphod's protocol is among them (null: protocols are not compared).
    /// </summary>
    public static ZaphodSyncPlan Plan(IReadOnlyList<ZaphodInvestigator> registry, IReadOnlyList<ZaphodStudy> studies, IReadOnlyList<ZaphodGroup> groups,
        IEnumerable<Investigator> limsInvestigators, IEnumerable<Study> limsStudies, IEnumerable<StudyGroup> limsGroups,
        IReadOnlyDictionary<int, (int Id, string Name)>? necropsyProtocols = null, IReadOnlyDictionary<int, (int Id, string Name)>? trimProtocols = null)
    {
        var investigators = limsInvestigators.ToList();
        var issues = new List<string>();

        // ---- investigators ----
        var byNumber = new Dictionary<int, Investigator>();
        foreach (var i in investigators.Where(i => i.LegacySsgInvesNo is not null).OrderBy(i => i.Id)) byNumber.TryAdd(i.LegacySsgInvesNo!.Value, i);
        var unnumbered = investigators.Where(i => i.LegacySsgInvesNo is null)
            .GroupBy(i => NameKey(i.LastName, i.FirstName), StringComparer.Ordinal)
            .ToDictionary(g => g.Key, g => g.ToList(), StringComparer.Ordinal);
        // The same person: same last name and first word of the first name (the registry adds a middle initial,
        // "John A"), and no different e-mail address on the two.
        static bool SameEmail(string? a, string? b) => Trim(a) is not { } x || Trim(b) is not { } y || string.Equals(x, y, StringComparison.OrdinalIgnoreCase);
        var investigatorItems = new List<ZaphodInvestigatorItem>();
        var linkedIds = new HashSet<int>();
        var ambiguous = 0;
        foreach (var r in registry)
        {
            if (byNumber.ContainsKey(r.InvesNo)) continue;
            var same = unnumbered.GetValueOrDefault(NameKey(r.LastName, r.FirstName))?
                .Where(i => !linkedIds.Contains(i.Id) && SameEmail(i.Email, r.Email)).ToList() ?? [];
            if (same.Count == 1)
            {
                linkedIds.Add(same[0].Id);
                investigatorItems.Add(new ZaphodInvestigatorItem(r, ZaphodPlanKind.Link, same[0].Id));
            }
            else
            {
                if (same.Count > 1) ambiguous++;
                investigatorItems.Add(new ZaphodInvestigatorItem(r, ZaphodPlanKind.Add, null));
            }
        }
        if (ambiguous > 0)
            issues.Add($"{ambiguous} registry investigator{S(ambiguous)} share{(ambiguous == 1 ? "s" : "")} a name with several investigators made in the LIMS, so {(ambiguous == 1 ? "it was" : "they were")} added as new; merge them by hand if they are the same person.");
        var known = new HashSet<int>(byNumber.Keys.Concat(registry.Select(r => r.InvesNo)));

        // ---- studies ----
        var limsStudyList = limsStudies.ToList();
        var studyByZap = new Dictionary<string, Study>(StringComparer.OrdinalIgnoreCase);
        foreach (var s in limsStudyList.OrderBy(s => s.Id)) studyByZap.TryAdd(s.ZapNumber.Trim(), s);
        var investigatorById = investigators.ToDictionary(i => i.Id);
        var studyItems = new List<ZaphodStudyItem>();
        var madeInLims = new List<string>();
        var unknownInvestigators = 0;
        var unknownProtocols = 0;
        foreach (var z in studies)
        {
            if ((necropsyProtocols is not null && z.NecropsyZaphodId is int zn && !necropsyProtocols.ContainsKey(zn))
                || (trimProtocols is not null && z.TrimZaphodId is int zt && !trimProtocols.ContainsKey(zt)))
                unknownProtocols++;
            var unknown = !known.Contains(z.InvesNo);
            if (!studyByZap.TryGetValue(z.ZapNumber, out var current))
            {
                if (unknown) unknownInvestigators++;
                studyItems.Add(new ZaphodStudyItem(z, ZaphodPlanKind.Add, null, [], unknown));
                continue;
            }
            if (!current.IsLegacy)
            {
                madeInLims.Add(current.ZapNumber);
                continue;
            }
            var changes = new List<NasFieldChange>();
            Text(changes, "Title", current.Title, z.Title);
            Text(changes, "Remarks", current.Remarks, z.Remarks);
            if (current.IsObsolete != z.IsObsolete) changes.Add(new NasFieldChange("Obsolete", Yes(current.IsObsolete), Yes(z.IsObsolete)));
            var currentNumber = investigatorById.GetValueOrDefault(current.InvestigatorId)?.LegacySsgInvesNo;
            if (!unknown && currentNumber != z.InvesNo)
                changes.Add(new NasFieldChange("Investigator", Number(currentNumber), Number(z.InvesNo)));
            Protocol(changes, "Necropsy protocol", current.NecropsyProtocolId, z.NecropsyZaphodId, necropsyProtocols);
            Protocol(changes, "Trim protocol", current.TrimProtocolId, z.TrimZaphodId, trimProtocols);
            if (changes.Count > 0) studyItems.Add(new ZaphodStudyItem(z, ZaphodPlanKind.Update, current.Id, changes, false));
        }
        if (unknownInvestigators > 0)
            issues.Add($"{unknownInvestigators} new stud{(unknownInvestigators == 1 ? "y names" : "ies name")} an investigator number that is not in the registry; {(unknownInvestigators == 1 ? "it goes" : "they go")} to the placeholder investigator \"{PlaceholderInvestigator}\".");
        if (unknownProtocols > 0)
            issues.Add($"{unknownProtocols} Zaphod stud{(unknownProtocols == 1 ? "y names" : "ies name")} a protocol the LIMS does not have (made in Zaphod after the migration, most likely); {(unknownProtocols == 1 ? "its" : "their")} protocol is left as it is. The final migration brings Zaphod's protocols across.");
        if (madeInLims.Count > 0)
            issues.Add($"Made in the LIMS and in Zaphod under the same number, so left as {(madeInLims.Count == 1 ? "it is" : "they are")} in the LIMS: {string.Join(", ", madeInLims.Take(10))}{(madeInLims.Count > 10 ? " …" : "")}.");

        // ---- groups ----
        var zaphodZaps = new HashSet<string>(studies.Select(s => s.ZapNumber), StringComparer.OrdinalIgnoreCase);
        var skipZaps = new HashSet<string>(madeInLims, StringComparer.OrdinalIgnoreCase);
        var zapByStudyId = limsStudyList.ToDictionary(s => s.Id, s => s.ZapNumber.Trim());
        var groupByKey = new Dictionary<(string, string), StudyGroup>();
        foreach (var g in limsGroups.OrderBy(g => g.Id))
            if (zapByStudyId.TryGetValue(g.StudyId, out var zap)) groupByKey.TryAdd((zap.ToUpperInvariant(), g.GroupCode.Trim().ToUpperInvariant()), g);
        var groupItems = new List<ZaphodGroupItem>();
        var orphans = 0;
        foreach (var z in groups)
        {
            if (!zaphodZaps.Contains(z.ZapNumber)) { orphans++; continue; }
            if (skipZaps.Contains(z.ZapNumber)) continue;
            if (!groupByKey.TryGetValue((z.ZapNumber.ToUpperInvariant(), z.GroupCode.ToUpperInvariant()), out var current))
            {
                groupItems.Add(new ZaphodGroupItem(z, ZaphodPlanKind.Add, null, []));
                continue;
            }
            var changes = new List<NasFieldChange>();
            Text(changes, "Name", current.Name, z.Name);
            Text(changes, "Sex", current.Sex, z.Sex);
            Text(changes, "Genotype", current.Genotype, z.Genotype);
            Text(changes, "Treatment", current.Treatment, z.Treatment);
            if (changes.Count > 0) groupItems.Add(new ZaphodGroupItem(z, ZaphodPlanKind.Update, current.Id, changes));
        }
        if (orphans > 0)
            issues.Add($"{orphans} Zaphod group{S(orphans)} belong{(orphans == 1 ? "s" : "")} to no Zaphod study, so {(orphans == 1 ? "it was" : "they were")} not read.");

        return new ZaphodSyncPlan(investigatorItems, studyItems, groupItems, issues, studies.Count, groups.Count, registry.Count);
    }

    /// <summary>Copies a registry investigator onto a new LIMS investigator.</summary>
    public static Investigator NewInvestigator(ZaphodInvestigator r) => new()
    {
        LastName = r.LastName, FirstName = r.FirstName, Title = r.Title, Institute = r.Institute, Division = r.Division,
        Email = r.Email, Phone = r.Phone, LegacySsgInvesNo = r.InvesNo, IsActive = r.IsActive,
    };

    /// <summary>
    /// Copies what Zaphod owns onto a LIMS study (new or from Zaphod). The protocols are the LIMS's protocols for Zaphod's
    /// (from the same maps as <see cref="Plan"/>); one Zaphod names that the LIMS does not have leaves the study's as it is.
    /// </summary>
    public static void ApplyTo(Study target, ZaphodStudy z, int investigatorId,
        IReadOnlyDictionary<int, (int Id, string Name)>? necropsyProtocols = null, IReadOnlyDictionary<int, (int Id, string Name)>? trimProtocols = null)
    {
        target.ZapNumber = z.ZapNumber;
        target.Title = z.Title;
        target.Remarks = z.Remarks;
        target.IsObsolete = z.IsObsolete;
        target.InvestigatorId = investigatorId;
        target.IsLegacy = true;
        if (z.NecropsyZaphodId is int n && necropsyProtocols is not null && necropsyProtocols.TryGetValue(n, out var nec)) target.NecropsyProtocolId = nec.Id;
        if (z.TrimZaphodId is int t && trimProtocols is not null && trimProtocols.TryGetValue(t, out var trim)) target.TrimProtocolId = trim.Id;
    }

    private static void Protocol(List<NasFieldChange> changes, string field, int? current, int? zaphodId, IReadOnlyDictionary<int, (int Id, string Name)>? map)
    {
        if (map is null || zaphodId is not int z || !map.TryGetValue(z, out var wanted) || current == wanted.Id) return;
        var before = current is int c ? map.Values.Where(v => v.Id == c).Select(v => v.Name).FirstOrDefault() ?? $"#{c}" : null;
        changes.Add(new NasFieldChange(field, before, wanted.Name));
    }

    public static void ApplyTo(StudyGroup target, ZaphodGroup z)
    {
        target.GroupCode = z.GroupCode;
        target.Name = z.Name;
        target.Sex = z.Sex;
        target.Genotype = z.Genotype;
        target.Treatment = z.Treatment;
    }

    // ---------- helpers ----------

    private static string NameKey(string? last, string? first) =>
        $"{(Trim(last) ?? string.Empty).ToUpperInvariant()}|{FirstWord(first).ToUpperInvariant()}";

    private static string FirstWord(string? s) => (Trim(s) ?? string.Empty).Split(' ', 2)[0].TrimEnd('.');

    /// <summary>Trimmed as SQL Server's LTRIM/RTRIM trim (spaces only), so combined values match the migration's.</summary>
    private static string? SqlTrim(string? s) => s?.Trim(' ') is { Length: > 0 } t ? t : null;

    private static void Text(List<NasFieldChange> changes, string field, string? before, string? after)
    {
        if (!string.Equals(Trim(before), Trim(after), StringComparison.Ordinal)) changes.Add(new NasFieldChange(field, Trim(before), Trim(after)));
    }

    private static string? Trim(string? s) => string.IsNullOrWhiteSpace(s) ? null : s.Trim();

    private static string? Clip(string? s, int max)
    {
        var t = Trim(s);
        return t is null ? null : t.Length <= max ? t : t[..max].TrimEnd();
    }

    private static string Yes(bool b) => b ? "yes" : "no";

    private static string? Number(int? n) => n?.ToString(CultureInfo.InvariantCulture);

    private static string S(int n) => n == 1 ? string.Empty : "s";
}
