using MhlLims.Domain.Core;
using MhlLims.Infrastructure.Data;
using MhlLims.Infrastructure.Services;
using Microsoft.EntityFrameworkCore;

namespace MhlLims.Integration.Tests;

/// <summary>
/// The New request page's lookups and preview against real rows: the options, finding NAS requests and
/// investigators, and a full preview (next request number, due date, priced estimate, what is left on the NAS
/// request). Read-only: creating a request is not tried here.
/// </summary>
public class NewRequestPreviewTests(ITestOutputHelper output)
{
    private sealed class Factory : IDbContextFactory<LimsDbContext>
    {
        public LimsDbContext CreateDbContext() => TestDatabase.CreateContext();
    }

    private sealed class Nobody : ICurrentUser
    {
        public string AccountName => "system";
    }

    [DatabaseFact]
    public async Task Lookups_and_preview_run_against_real_rows()
    {
        var factory = new Factory();
        var intake = new RequestIntakeService(factory, new CallerAccess(factory, new Nobody(), new LimsDatabaseMode(ReadOnly: true)));

        var options = await intake.OptionsAsync();
        Assert.NotEmpty(options.RequestTypes);
        Assert.NotEmpty(options.Species);
        Assert.NotEmpty(options.Fixatives);

        await using var db = TestDatabase.CreateContext();
        var someNas = await db.NasRequests.Where(n => n.DateWorkCancelled == null)
            .OrderByDescending(n => n.DateSubmitted).Select(n => n.RequestDisplayId).FirstOrDefaultAsync();
        var someInvestigator = await db.Investigators.Where(i => i.IsActive).OrderBy(i => i.Id).Select(i => new { i.Id, i.LastName }).FirstOrDefaultAsync();

        NasChoice? nas = null;
        if (someNas is not null)
        {
            var found = await intake.FindNasAsync(someNas);
            nas = Assert.Single(found, n => n.DisplayId == someNas);
            Assert.NotNull(await intake.GetNasAsync(nas.Id));
            _ = await intake.SuggestInvestigatorAsync(nas.Id);
        }
        if (someInvestigator is not null && someInvestigator.LastName.Length >= 2)
            Assert.Contains(await intake.FindInvestigatorsAsync(someInvestigator.LastName), i => i.Id == someInvestigator.Id);

        var type = options.RequestTypes.FirstOrDefault(t => t.Code == "NEC-PATH") ?? options.RequestTypes[0];
        var plan = RequestTypePlans.For(type.Code);
        var input = new NewRequestInput(
            nas?.Id, NoCharge: nas is null, someInvestigator?.Id, type.Code, DateOnly.FromDateTime(DateTime.Today), "R",
            options.Species[0].Code, options.Fixatives[0].Code, "", null, "Preview test", null, 3, [],
            plan.Lines.Select(l => new NewEstimateLine(l.SectionCode, l.ChargeCode, l.UnitsPerSubject * 3)).ToList());
        var preview = await intake.PreviewAsync(input);

        Assert.Matches(@"^\d{6}$|^\(none left", preview.NextNumber);
        Assert.Equal(plan.Lines.Count, preview.Estimate.Count);
        output.WriteLine($"Next request number {preview.NextNumber}; due {preview.DueDate:yyyy-MM-dd}; estimate {preview.EstimateTotal:C}; " +
                         $"problems: {string.Join(" | ", preview.Problems)}; warnings: {string.Join(" | ", preview.Warnings)}");
        if (someInvestigator is not null) Assert.Empty(preview.Problems);
    }

    [DatabaseFact]
    public async Task A_follow_on_plan_and_preview_run_against_a_real_family()
    {
        var factory = new Factory();
        var intake = new RequestIntakeService(factory, new CallerAccess(factory, new Nobody(), new LimsDatabaseMode(ReadOnly: true)));
        await using var db = TestDatabase.CreateContext();
        var child = await db.Requests.Where(r => r.FollowOfRequestId != null).OrderByDescending(r => r.Id)
            .Select(r => new { r.Id, Root = r.FollowOfRequestId!.Value }).FirstOrDefaultAsync();
        var any = child?.Id ?? await db.Requests.OrderByDescending(r => r.Id).Select(r => (int?)r.Id).FirstOrDefaultAsync();
        if (any is null)
        {
            output.WriteLine("No requests in this database: nothing to check.");
            return;
        }

        var plan = await intake.FollowOnPlanAsync(any.Value);
        Assert.NotNull(plan);
        if (child is not null) Assert.Equal(child.Root, plan.RootId);   // a follow-on of a follow-on hangs off the first request
        Assert.All(plan.Lines, l => Assert.False(string.IsNullOrWhiteSpace(l.PhlNumber)));
        Assert.Equal(plan.Lines.Count, plan.Lines.Select(l => l.SubjectId).Distinct().Count());
        output.WriteLine($"Follow-on of {plan.RootNumber}: next {plan.NextNumber}, {plan.Lines.Count} animals.");
        if (plan.Lines.Count == 0 || plan.NextNumber is null) return;

        var options = await intake.OptionsAsync();
        var type = options.RequestTypes.FirstOrDefault(t => t.Code == "MCRT-STAIN") ?? options.RequestTypes[0];
        var ids = plan.Lines.Take(2).Select(l => l.SubjectId).ToList();
        var input = new NewRequestInput(
            plan.NasRequestId, NoCharge: plan.NasRequestId is null, plan.InvestigatorId, type.Code, DateOnly.FromDateTime(DateTime.Today), "R",
            plan.SpeciesCode, plan.FixativeCode, "", null, "Follow-on preview test", null, ids.Count, [], [],
            FollowOfRequestId: plan.RootId, FollowOnSubjectIds: ids);
        var preview = await intake.PreviewAsync(input);
        Assert.Equal(plan.NextNumber, preview.NextNumber);
        output.WriteLine($"Preview problems: {string.Join(" | ", preview.Problems)}; warnings: {string.Join(" | ", preview.Warnings)}");
        Assert.DoesNotContain(preview.Problems, p => p.Contains("Only MHL numbers", StringComparison.Ordinal));
    }
}
