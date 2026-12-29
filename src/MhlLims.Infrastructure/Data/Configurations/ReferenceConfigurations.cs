using MhlLims.Domain.Core;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;

namespace MhlLims.Infrastructure.Data.Configurations;

internal sealed class AppUserConfiguration : IEntityTypeConfiguration<AppUser>
{
    public void Configure(EntityTypeBuilder<AppUser> b)
    {
        b.ToTable("AppUser", "sec");
        b.HasKey(x => x.Id);
        b.Property(x => x.Id).HasColumnName("UserId");
        b.Property(x => x.AdAccount).HasMaxLength(100).IsRequired();
        b.HasIndex(x => x.AdAccount).IsUnique();
        b.Property(x => x.DisplayName).HasMaxLength(200).IsRequired();
        b.Property(x => x.Initials).HasMaxLength(4).IsRequired();
        b.Property(x => x.Email).HasMaxLength(256);
        b.Property(x => x.CreatedAt).HasColumnType("datetime2(0)").ValueGeneratedOnAdd();
        b.Ignore(x => x.IsLegacy);
        b.HasMany(x => x.Roles).WithOne().HasForeignKey(r => r.UserId);
    }
}

internal sealed class RoleConfiguration : IEntityTypeConfiguration<Role>
{
    public void Configure(EntityTypeBuilder<Role> b)
    {
        b.ToTable("Role", "sec");
        b.HasKey(x => x.Code);
        b.Property(x => x.Code).HasColumnName("RoleCode").HasMaxLength(30);
        b.Property(x => x.Name).HasMaxLength(100).IsRequired();
        b.Property(x => x.Description).HasMaxLength(400);
    }
}

internal sealed class UserRoleConfiguration : IEntityTypeConfiguration<UserRole>
{
    public void Configure(EntityTypeBuilder<UserRole> b)
    {
        b.ToTable("UserRole", "sec");
        b.HasKey(x => new { x.UserId, x.RoleCode });
        b.Property(x => x.RoleCode).HasMaxLength(30);
        b.HasOne<Role>().WithMany().HasForeignKey(x => x.RoleCode);
        b.Property(x => x.GrantedAt).HasColumnType("datetime2(0)");
        b.Property(x => x.GrantedBy).HasMaxLength(100);
    }
}

internal sealed class WorkAreaConfiguration : IEntityTypeConfiguration<WorkArea>
{
    public void Configure(EntityTypeBuilder<WorkArea> b)
    {
        b.ToTable("WorkArea", "ref");
        b.HasKey(x => x.Code);
        b.Property(x => x.Code).HasColumnName("AreaCode").HasMaxLength(10);
        b.Property(x => x.Name).HasMaxLength(100).IsRequired();
        b.Property(x => x.LabCode).HasMaxLength(4);
    }
}

internal sealed class RequestTypeConfiguration : IEntityTypeConfiguration<RequestType>
{
    public void Configure(EntityTypeBuilder<RequestType> b)
    {
        b.ToTable("RequestType", "ref");
        b.HasKey(x => x.Code);
        b.Property(x => x.Code).HasColumnName("RequestTypeCode").HasMaxLength(20);
        b.Property(x => x.Name).HasMaxLength(200).IsRequired();
        b.Property(x => x.LabCode).HasMaxLength(4).IsRequired();
        b.Property(x => x.StartAreaCode).HasMaxLength(10).IsRequired();
    }
}
