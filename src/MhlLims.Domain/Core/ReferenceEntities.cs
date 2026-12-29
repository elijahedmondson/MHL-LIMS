namespace MhlLims.Domain.Core;

// Reference tables (db/010_reference_and_security.sql) that pages need for names and initials. Read-mostly: the
// reference data is seeded by db/100_seed_reference_data.sql and the migration adds legacy codes and users.

/// <summary>A person who uses the LIMS (sec.AppUser). Migrated history points at inactive LEGACY\... users.</summary>
public class AppUser
{
    public int Id { get; set; }
    public string AdAccount { get; set; } = string.Empty;     // e.g. NIH\jdoe; LEGACY\<initials> for migrated history
    public string DisplayName { get; set; } = string.Empty;
    public string Initials { get; set; } = string.Empty;
    public string? Email { get; set; }
    public bool IsPathologist { get; set; }
    public bool IsActive { get; set; } = true;
    public DateTime CreatedAt { get; set; }
    public List<UserRole> Roles { get; set; } = new();

    public bool IsLegacy => AdAccount.StartsWith("LEGACY\\", StringComparison.OrdinalIgnoreCase);
}

/// <summary>A role (sec.Role). The codes are in <see cref="MhlLims.Domain.Security.Roles"/>.</summary>
public class Role
{
    public string Code { get; set; } = string.Empty;
    public string Name { get; set; } = string.Empty;
    public string? Description { get; set; }
}

/// <summary>A role given to a user (sec.UserRole).</summary>
public class UserRole
{
    public int UserId { get; set; }
    public string RoleCode { get; set; } = string.Empty;
    public DateTime GrantedAt { get; set; }
    public string? GrantedBy { get; set; }
}

/// <summary>A tracking area (ref.WorkArea), e.g. NECRO, TRIMM, EMBED, MICRO, STAIN, QC-HP. Codes kept from PHL.exe.</summary>
public class WorkArea
{
    public string Code { get; set; } = string.Empty;
    public string Name { get; set; } = string.Empty;
    public string? LabCode { get; set; }
    public bool IsTerminal { get; set; }
    public int SortOrder { get; set; }
    public bool IsActive { get; set; } = true;
}

/// <summary>A request type (ref.RequestType), e.g. NEC-PATH; PHL.exe's REQTY codes.</summary>
public class RequestType
{
    public string Code { get; set; } = string.Empty;
    public string Name { get; set; } = string.Empty;
    public string LabCode { get; set; } = string.Empty;
    public string StartAreaCode { get; set; } = string.Empty;
    public int? TurnaroundDays { get; set; }
    public int SortOrder { get; set; }
    public bool IsActive { get; set; } = true;
}

/// <summary>A lab (ref.Lab): HP (MHL histotechnology) and PA (pathology, no longer takes its own requests).</summary>
public class Lab
{
    public string Code { get; set; } = string.Empty;
    public string Name { get; set; } = string.Empty;
    public int SortOrder { get; set; }
    public bool IsActive { get; set; } = true;
}

/// <summary>A species (ref.Species); the migration maps PHL.exe's SPECI codes onto these.</summary>
public class Species
{
    public string Code { get; set; } = string.Empty;
    public string Name { get; set; } = string.Empty;
    public bool IsActive { get; set; } = true;
}

/// <summary>A fixative (ref.Fixative); PHL.exe's FIXAT codes.</summary>
public class Fixative
{
    public string Code { get; set; } = string.Empty;
    public string Name { get; set; } = string.Empty;
    public bool IsActive { get; set; } = true;
}

/// <summary>A priority (ref.Priority): R routine, P priority, S STAT.</summary>
public class Priority
{
    public string Code { get; set; } = string.Empty;
    public string Name { get; set; } = string.Empty;
    public int SortOrder { get; set; }
}

/// <summary>What a subject is (ref.SubjectType). Restricted types (human material) need the human tissue role.</summary>
public class SubjectType
{
    public string Code { get; set; } = string.Empty;
    public string Name { get; set; } = string.Empty;
    public bool IsRestrictedAccess { get; set; }
    public bool IsActive { get; set; } = true;
}

/// <summary>A kind of specimen (ref.SpecimenType), e.g. TISSUE, BLOOD.</summary>
public class SpecimenType
{
    public string Code { get; set; } = string.Empty;
    public string Name { get; set; } = string.Empty;
    public bool IsActive { get; set; } = true;
}

/// <summary>A block's embedding medium (ref.EmbeddingMedium), e.g. PARAFFIN, OCT.</summary>
public class EmbeddingMedium
{
    public string Code { get; set; } = string.Empty;
    public string Name { get; set; } = string.Empty;
    public bool IsActive { get; set; } = true;
}

/// <summary>A billing section of the price list (ref.ServiceSection), e.g. NECRO, STAIN, PATH.</summary>
public class ServiceSection
{
    public string Code { get; set; } = string.Empty;
    public string Name { get; set; } = string.Empty;
    public string DefaultAreaCode { get; set; } = string.Empty;
    public int SortOrder { get; set; }
}

/// <summary>
/// One line of the audit log (audit.EventLog): who did what to which record, and when. Written in the same save as
/// the change itself. Actions such as PRICE_LIST_APPROVED, USER_SAVED, REFERENCE_CHANGED.
/// </summary>
public class AuditEvent
{
    public long Id { get; set; }
    public DateTime OccurredAt { get; set; }
    public string UserAccount { get; set; } = string.Empty;
    public string EntityType { get; set; } = string.Empty;
    public string EntityId { get; set; } = string.Empty;
    public string Action { get; set; } = string.Empty;
    public string? Reason { get; set; }
    public string? DetailsJson { get; set; }
}
