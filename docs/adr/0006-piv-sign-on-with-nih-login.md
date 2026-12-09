# ADR 0006: Sign in with NIH Login and the NIH PIV card (OpenID Connect)

**Status:** Proposed (December 2026). If accepted, it replaces the sign-on part of ADR 0001.

## Context
The lab wants staff to sign in to the LIMS as they do to other NIH web applications: through NIH Login, with their NIH PIV card and PIN ("Insert your PIV card"). ADR 0001 chose Windows authentication (Negotiate). With Negotiate, the card unlocks Windows and the browser passes a Kerberos ticket to the LIMS. That approach has three limits:

- NIH Login's PIV page never appears.
- It only works on NIH domain computers.
- The LIMS cannot tell whether a user unlocked Windows with the card or with an exemption password.

Federal policy (OMB M-19-17 and M-22-09) makes PIV the primary credential for agency staff and asks for phishing-resistant MFA at the application layer. NIH Login is CIT's central service for exactly this. It validates PIV certificates against the Federal PKI, checks revocation, links each card to the person's NIH AD account, handles PIV-D and exemptions, and logs each sign-in.

## Decision
- **NIH Login is the identity provider.** The LIMS is an OpenID Connect relying party: a confidential client using the authorization code flow with PKCE. SAML 2.0 is acceptable if CIT prefers it. If CIT directs new internal applications to NIH's Microsoft Entra ID tenant instead, the same OpenID Connect code is pointed at that authority.
- **Sessions use a secure, HttpOnly cookie** with a sliding idle timeout and a maximum lifetime set with the ISSO.
- **The LIMS keeps who may use it and their roles** in `sec.AppUser` and `sec.UserRole`. Each user is registered by an administrator first, then bound at first sign-in to NIH Login's stable subject identifier. Nobody is created automatically by signing in.
- **The LIMS never handles certificates or card PINs.**
- **Windows authentication stays only for SSRS,** and as a fallback the lab may switch on.
- **A development-only sign-in with fictional users** lets developers work without NIH Login. It cannot run outside the Development environment.
- **Background jobs run under service identities,** not as people.

## Consequences
- CIT registers the LIMS separately in each environment: development and test against `authdev.nih.gov` or `authtest.nih.gov`, production against `auth.nih.gov`. CIT expects an end-to-end test before production.
- Each LIMS environment needs a fixed HTTPS address, outbound HTTPS to NIH Login, and a client credential kept in a secrets store with an owner and a renewal date.
- Every computer used for the LIMS needs a smart card reader. Shared bench computers need short idle timeouts and the Windows card-removal lock.
- Blazor Server keeps the identity for the life of a circuit. A revalidating authentication state provider re-checks every few minutes that the user is still active.
- `sec.AppUser` gains a column for the NIH Login subject. `SignedInUser` reads that claim instead of the Windows account name.
- Pathology sign-out can ask NIH Login for a fresh PIV sign-in if the lab treats sign-out as an electronic signature.
- Details, the draft CIT ticket and the order of work: `docs/piv-sign-on.md`. Open questions 67 to 71.
