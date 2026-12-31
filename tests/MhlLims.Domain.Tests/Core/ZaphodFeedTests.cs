using MhlLims.Domain.Core;

namespace MhlLims.Domain.Tests.Core;

/// <summary>Studies, groups and registry investigators read from Zaphod while it is still in use. Made-up people and studies.</summary>
public class ZaphodFeedTests
{
    private static SsgInvestigatorRow Ssg(int no, string last, string? first = "Ana", string sys = "PHL", string? act = "A", int day = 1) =>
        new(no, sys, last, first, null, "NCI", null, null, null, act, new DateTime(2026, 1, day));

    private static ZaphodStudyRow Zs(string zap, int inves, string title = "Efficacy study", bool obsolete = false, int day = 1) =>
        new(zap, inves, title, null, obsolete, new DateTime(2026, 1, day));

    private static ZaphodGroupRow Zg(string zap, string code, string sex = "M", string name = "Vehicle", string? treatment = "Vehicle", string? description = null, string number = "01") =>
        new(zap, code, number, sex, name, "WT", treatment, description);

    [Fact]
    public void The_registry_is_the_PHL_system_with_the_latest_row_of_each_number()
    {
        var r = ZaphodFeed.Registry(
        [
            Ssg(10, "Quill", day: 1), Ssg(10, "Quill-Moss", day: 5), Ssg(11, "Vance", sys: "NAS"), Ssg(12, "Okon", act: "I"), Ssg(13, " ", first: null),
        ]);
        Assert.Equal(new[] { 10, 12, 13 }, r.Select(i => i.InvesNo));
        Assert.Equal("Quill-Moss", r[0].LastName);
        Assert.False(r[1].IsActive);
        Assert.Equal(("(unknown)", true), (r[2].LastName, r[2].IsActive));
    }

    [Fact]
    public void Studies_and_groups_are_cleaned_as_the_migration_cleans_them()
    {
        var studies = ZaphodFeed.Studies([Zs(" ZAP2301 ", 10, day: 2), Zs("zap2301", 11, title: "Later copy", day: 9), Zs(" ", 10), Zs("ZAP2302", 10, title: "  ")]);
        Assert.Equal(new[] { "ZAP2301", "ZAP2302" }, studies.Select(s => s.ZapNumber));
        Assert.Equal((10, "Efficacy study"), (studies[0].InvesNo, studies[0].Title));
        Assert.Null(studies[1].Title);

        var groups = ZaphodFeed.Groups(
        [
            Zg("ZAP2301", "M01", sex: "Male", treatment: "Drug A", description: "10 mg/kg"),
            Zg("ZAP2301", "m01", number: "02", name: "Duplicate"),
            Zg("ZAP2301", "F01", sex: "both", treatment: null, description: null),
            Zg("ZAP2301", "U01", sex: "?", treatment: " ", description: "satellite"),
            Zg("ZAP2301", " ", sex: "F"),
        ]);
        Assert.Equal(new[] { "M01", "F01", "U01" }, groups.Select(g => g.GroupCode));
        Assert.Equal(("M", "Drug A | 10 mg/kg"), (groups[0].Sex, groups[0].Treatment));
        Assert.Equal<(string?, string?)>(("U", null), (groups[1].Sex, groups[1].Treatment));
        Assert.Equal<(string?, string?)>((null, "| satellite"), (groups[2].Sex, groups[2].Treatment));
    }

    [Fact]
    public void A_new_registry_investigator_is_added_or_linked_to_the_same_person_made_in_the_LIMS()
    {
        var lims = new[]
        {
            new Investigator { Id = 1, LastName = "Quill", FirstName = "Ana", LegacySsgInvesNo = 10 },
            new Investigator { Id = 2, LastName = "okon", FirstName = "ana" },                 // made in the LIMS: linked
            new Investigator { Id = 3, LastName = "Brandt", FirstName = "Ana" },               // two of the same name: not linked
            new Investigator { Id = 4, LastName = "Brandt", FirstName = "Ana" },
        };
        var registry = ZaphodFeed.Registry([Ssg(10, "Quill"), Ssg(12, "Okon"), Ssg(14, "Brandt"), Ssg(15, "Vance")]);
        var plan = ZaphodFeed.Plan(registry, [], [], lims, [], []);
        Assert.Equal(new (int, ZaphodPlanKind, int?)[] { (12, ZaphodPlanKind.Link, 2), (14, ZaphodPlanKind.Add, null), (15, ZaphodPlanKind.Add, null) },
            plan.Investigators.Select(i => (i.Record.InvesNo, i.Kind, i.LimsId)));
        Assert.Contains(plan.Issues, i => i.Contains("share", StringComparison.Ordinal));
        Assert.Equal((2, 1), (plan.InvestigatorsAdded, plan.InvestigatorsLinked));
    }

    [Fact]
    public void New_studies_are_added_Zaphods_changes_followed_and_a_study_made_in_the_LIMS_left_alone()
    {
        var lims = new[] { new Investigator { Id = 1, LastName = "Quill", LegacySsgInvesNo = 10 }, new Investigator { Id = 2, LastName = "Vance", LegacySsgInvesNo = 11 } };
        var limsStudies = new[]
        {
            new Study { Id = 100, ZapNumber = "ZAP2301", Title = "Efficacy study", InvestigatorId = 1, IsLegacy = true },
            new Study { Id = 101, ZapNumber = "ZAP2302", Title = "Old title", InvestigatorId = 1, IsLegacy = true },
            new Study { Id = 102, ZapNumber = "ZAP2303", Title = "Made in the LIMS", InvestigatorId = 1, IsLegacy = false },
        };
        var studies = ZaphodFeed.Studies([Zs("ZAP2301", 10), Zs("ZAP2302", 11, title: "New title", obsolete: true), Zs("ZAP2303", 10), Zs("ZAP2304", 10), Zs("ZAP2305", 99)]);
        var groups = ZaphodFeed.Groups([Zg("ZAP2303", "M01")]);
        var plan = ZaphodFeed.Plan(ZaphodFeed.Registry([Ssg(10, "Quill"), Ssg(11, "Vance")]), studies, groups, lims, limsStudies, []);

        Assert.Equal(new[] { ("ZAP2302", ZaphodPlanKind.Update), ("ZAP2304", ZaphodPlanKind.Add), ("ZAP2305", ZaphodPlanKind.Add) },
            plan.Studies.Select(s => (s.Record.ZapNumber, s.Kind)));
        var changed = plan.Studies[0];
        Assert.Equal(101, changed.LimsId);
        Assert.Equal(new[] { "Title", "Obsolete", "Investigator" }, changed.Changes.Select(c => c.Field));
        Assert.Equal<(string?, string?)>(("10", "11"), (changed.Changes[2].Before, changed.Changes[2].After));
        Assert.True(plan.Studies[2].InvestigatorUnknown);
        Assert.Contains(plan.Issues, i => i.Contains("placeholder investigator", StringComparison.Ordinal));
        Assert.Contains(plan.Issues, i => i.Contains("ZAP2303", StringComparison.Ordinal));
        Assert.Empty(plan.Groups);   // the groups of a study made in the LIMS are left alone too
    }

    [Fact]
    public void Groups_are_added_and_followed_and_the_LIMSs_own_groups_left_alone()
    {
        var lims = new[] { new Investigator { Id = 1, LastName = "Quill", LegacySsgInvesNo = 10 } };
        var limsStudies = new[] { new Study { Id = 100, ZapNumber = "ZAP2301", Title = "Efficacy study", InvestigatorId = 1, IsLegacy = true } };
        var limsGroups = new[]
        {
            new StudyGroup { Id = 1, StudyId = 100, GroupCode = "m01", Name = "Vehicle", Sex = "M", Genotype = "WT", Treatment = "Vehicle" },
            new StudyGroup { Id = 2, StudyId = 100, GroupCode = "F01", Name = "Old name", Sex = "F", Genotype = "WT", Treatment = "Vehicle" },
            new StudyGroup { Id = 3, StudyId = 100, GroupCode = "G9", Name = "Added at New request" },
        };
        var studies = ZaphodFeed.Studies([Zs("ZAP2301", 10), Zs("ZAP2304", 10)]);
        var groups = ZaphodFeed.Groups([Zg("ZAP2301", "M01"), Zg("ZAP2301", "F01", sex: "F", name: "Drug A"), Zg("ZAP2304", "M01"), Zg("ZAP9999", "M01")]);
        var plan = ZaphodFeed.Plan(ZaphodFeed.Registry([Ssg(10, "Quill")]), studies, groups, lims, limsStudies, limsGroups);

        Assert.Equal(new[] { ("ZAP2301", "F01", ZaphodPlanKind.Update), ("ZAP2304", "M01", ZaphodPlanKind.Add) },
            plan.Groups.Select(g => (g.Record.ZapNumber, g.Record.GroupCode, g.Kind)));
        Assert.Equal(new[] { "Name" }, plan.Groups[0].Changes.Select(c => c.Field));
        Assert.Contains(plan.Issues, i => i.StartsWith("1 Zaphod group belongs to no Zaphod study", StringComparison.Ordinal));
    }

    [Fact]
    public void A_studys_protocols_follow_Zaphods_when_the_LIMS_has_them()
    {
        var lims = new[] { new Investigator { Id = 1, LastName = "Quill", LegacySsgInvesNo = 10 } };
        var limsStudies = new[]
        {
            new Study { Id = 100, ZapNumber = "ZAP2301", Title = "Efficacy study", InvestigatorId = 1, IsLegacy = true, NecropsyProtocolId = 5, TrimProtocolId = 8 },
            new Study { Id = 101, ZapNumber = "ZAP2302", Title = "Efficacy study", InvestigatorId = 1, IsLegacy = true, NecropsyProtocolId = 5 },
        };
        var necropsy = new Dictionary<int, (int Id, string Name)> { [55] = (5, "Mouse full"), [56] = (6, "Tumor only") };
        var trim = new Dictionary<int, (int Id, string Name)> { [88] = (8, "Mouse full trim") };
        var studies = ZaphodFeed.Studies(
        [
            new ZaphodStudyRow("ZAP2301", 10, "Efficacy study", null, false, null, NecropsyProtocolId: 56, TrimProtocolId: 99),   // 99: not in the LIMS
            new ZaphodStudyRow("ZAP2302", 10, "Efficacy study", null, false, null, NecropsyProtocolId: 55, TrimProtocolId: 88),
            new ZaphodStudyRow("ZAP2303", 10, "New study", null, false, null, NecropsyProtocolId: 56, TrimProtocolId: 0),
        ]);
        var plan = ZaphodFeed.Plan(ZaphodFeed.Registry([Ssg(10, "Quill")]), studies, [], lims, limsStudies, [], necropsy, trim);
        var first = plan.Studies.Single(s => s.Record.ZapNumber == "ZAP2301");
        Assert.Equal(new[] { new NasFieldChange("Necropsy protocol", "Mouse full", "Tumor only") }, first.Changes);
        var second = plan.Studies.Single(s => s.Record.ZapNumber == "ZAP2302");
        Assert.Equal(new[] { new NasFieldChange("Trim protocol", null, "Mouse full trim") }, second.Changes);

        var added = new Study();
        ZaphodFeed.ApplyTo(added, plan.Studies.Single(s => s.Kind == ZaphodPlanKind.Add).Record, 1, necropsy, trim);
        Assert.Equal<(int?, int?)>((6, null), (added.NecropsyProtocolId, added.TrimProtocolId));   // trim id 0 means none
        Assert.Empty(ZaphodFeed.Plan(ZaphodFeed.Registry([Ssg(10, "Quill")]), studies.Take(2).ToList(), [], lims, limsStudies, []).Studies);   // no maps: not compared
    }

    [Fact]
    public void Once_applied_nothing_changes()
    {
        var registry = ZaphodFeed.Registry([Ssg(10, "Quill")]);
        var studies = ZaphodFeed.Studies([Zs("ZAP2301", 10, title: "Efficacy study")]);
        var groups = ZaphodFeed.Groups([Zg("ZAP2301", "M01", treatment: "Drug A", description: "10 mg/kg")]);
        var investigator = ZaphodFeed.NewInvestigator(registry[0]);
        investigator.Id = 1;
        var study = new Study { Id = 100 };
        ZaphodFeed.ApplyTo(study, studies[0], investigator.Id);
        var group = new StudyGroup { Id = 1, StudyId = 100 };
        ZaphodFeed.ApplyTo(group, groups[0]);

        var plan = ZaphodFeed.Plan(registry, studies, groups, [investigator], [study], [group]);
        Assert.False(plan.HasChanges);
        Assert.Empty(plan.Issues);
        Assert.True(study.IsLegacy);
        Assert.Equal(10, investigator.LegacySsgInvesNo);
    }
}
