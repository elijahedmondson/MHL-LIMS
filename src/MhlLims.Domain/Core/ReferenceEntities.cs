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
