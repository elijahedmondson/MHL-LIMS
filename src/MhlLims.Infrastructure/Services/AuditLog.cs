using System.Text.Json;
using MhlLims.Domain.Core;
using MhlLims.Infrastructure.Data;

namespace MhlLims.Infrastructure.Services;

/// <summary>
/// Adds a line to the audit log (audit.EventLog) in the same save as the change it describes, so the change and its
/// record are written together or not at all.
/// </summary>
internal static class AuditLog
{
    private static readonly JsonSerializerOptions Json = new() { WriteIndented = false };

    public static void Add(LimsDbContext db, string? account, string entityType, string entityId, string action, object? details = null, string? reason = null)
    {
        db.AuditEvents.Add(new AuditEvent
        {
            OccurredAt = DateTime.UtcNow,
            UserAccount = Clip(string.IsNullOrWhiteSpace(account) ? "unknown" : account, 100),
            EntityType = Clip(entityType, 50),
            EntityId = Clip(entityId, 50),
            Action = Clip(action, 50),
            Reason = reason is null ? null : Clip(reason, 1000),
            DetailsJson = details is null ? null : JsonSerializer.Serialize(details, Json),
        });
    }

    private static string Clip(string text, int max) => text.Length <= max ? text : text[..max];
}
