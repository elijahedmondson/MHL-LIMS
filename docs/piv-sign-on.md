# Signing in to the MHL LIMS with an NIH PIV card

**Status:** proposal, December 2026. This is for the production LIMS (`src/`). The pilot (`pilot/`) stays as it is: one person on one computer, initials typed in.

The lab wants staff to sign in the way they sign in to other NIH web applications: the LIMS sends them to NIH Login, which asks them to insert their PIV card and enter its PIN, then sends them back signed in. This page lists what that needs, who provides each part, and what changes in the code. ADR 0006 records the decision; questions still open are 67 to 71 in `open-questions.md`.

## What staff will see

1. They open the LIMS address in Edge or Chrome on an NIH computer.
2. The LIMS redirects them to NIH Login (`auth.nih.gov`), which shows "Insert your PIV card into your smart card reader or sign in using your mobile PIV-D credentials."
3. They choose their PIV certificate and type the card's PIN.
4. NIH Login returns them to the LIMS, signed in. The LIMS looks up their profile: name, initials (used on worksheets and tracking sheets) and roles.

Someone already signed in to NIH Login today, or whose NIH computer was unlocked with the PIV card, may go straight through without a second prompt; CIT describes the "NIH Staff" button as reducing how often NIH staff are asked to sign in. Sessions end on **Sign out** or after a period of inactivity, which the lab and the ISSO set (open question 70).

## Recommended approach: NIH Login over OpenID Connect

NIH Login (also known as iTrust) is CIT's central sign-in and single sign-on service for NIH web applications. Using it means the LIMS never handles the card or its certificates. NIH Login does all of the following:

- checks the PIV certificate against the Federal PKI, checks it has not been revoked, and verifies the PIN;
- links the card to the person's NIH Active Directory account;
- handles derived PIV (PIV-D) on phones and people with a PIV exemption;
- keeps a log of each sign-in.

CIT's documentation describes an NIH PIV sign-in as an NIH AD identity at identity assurance level 3, authenticated at authenticator assurance level 3. That meets the federal requirement for phishing-resistant multi-factor authentication at the application layer (OMB M-19-17 and M-22-09). It is also the route other NCI applications already offer NIH staff: "log in with your NIH domain username and password or your NIH PIV card".

The LIMS would be an OpenID Connect relying party: a confidential server-side client using the authorization code flow with PKCE. ASP.NET Core supports this out of the box, and NIH Login also offers SAML 2.0 if CIT prefers it for this kind of application.

| Option | How PIV is used | Why not first choice |
|---|---|---|
| **NIH Login with OpenID Connect** (recommended) | NIH Login prompts for the card and PIN, then sends the LIMS a signed token | — |
| Windows authentication (Negotiate), as ADR 0001 planned | The card unlocks Windows; the browser passes a Kerberos ticket to the LIMS | There is no "Insert your PIV card" page. It works only on NIH domain computers. The LIMS cannot tell whether Windows was unlocked with the card or with an exemption password. Keep it for SSRS and as a fallback. |
| Client certificates (mutual TLS) on MHL's own server | The browser presents the PIV certificate straight to the LIMS server | MHL would rebuild what NIH Login already does: Federal PKI trust, revocation checks, and mapping cards to accounts. |
| Microsoft Entra ID (NIH's tenant) | Entra certificate-based authentication, or federation | Only if CIT steers new internal applications there. The code is the same OpenID Connect code with a different authority. Ask CIT (open question 67). |

## What is needed

### 1. People and computers

- **An NIH PIV card for every user.** Each card must be linked to an active NIH AD account, and that includes contractor staff. NIH policy 1443 makes the HHS ID badge (the PIV card) the credential for strong authentication to NIH systems.
- **A decision about people without a card.** New staff waiting for a badge, and anyone with a PIV exemption, would sign in through NIH Login's exemption route (NIH username, password and the authenticator app) or with PIV-D. The lab decides whether the LIMS accepts them, and CIT can tell us whether the application can be set to PIV only (open question 67).
- **A smart card reader at every computer used for the LIMS.** That includes shared bench computers in necropsy, trimming, microscopy, scanning and bloodwork. NIH-managed computers normally have readers and the card software; instrument PCs and anything not NIH-managed may not.
- **A plan for shared computers.** Taking the card out does not sign anyone out of a website. Use a short idle timeout in the LIMS and the Windows policy that locks the computer when the card is removed (open question 70).

### 2. Register the LIMS with NIH Login (CIT)

Open an NIH IT Service Desk ticket in the category **NIH Login/Federation (iTrust) & eVIP**, asking to integrate a new internal application. CIT runs separate NIH Login environments for development and testing (`authdev.nih.gov`, `authtest.nih.gov`) and production (`auth.nih.gov`). Expect a client registration for each LIMS environment, an end-to-end test in a lower environment, and test results sent to CIT before production. CIT's published onboarding checklist for its researcher-facing OpenID Connect service (RAS) lists those steps, so expect something similar here.

MHL provides:

- the application's name and owner;
- a technical contact and the ISSO;
- each environment's address, with the redirect and sign-out URLs;
- who the users are (NIH staff and contractors, about how many) and whether PIV is required;
- the user details the LIMS needs.

MHL receives:

- a client ID and credential for each environment;
- the discovery (metadata) address;
- the list of claims in the token, including which one is a stable unique identifier;
- the token lifetimes and how sign-out works.

A draft ticket:

```
Subject: NIH Login (OpenID Connect) integration for a new internal application: MHL LIMS (NCI at Frederick)

We are building the MHL LIMS, an internal web application for the Molecular Histopathology Laboratory
(NCI at Frederick, Laboratory Animal Sciences Program). We would like users to sign in through NIH Login
with their NIH PIV card, and ask to register the application as an OpenID Connect relying party.

Application:   MHL LIMS (ASP.NET Core, server side; confidential client, authorization code flow with PKCE)
Owner:         <name>, MHL
Technical:     <name, email, phone>
ISSO:          <name>
Users:         about <N> NIH staff and contractors, all with NIH PIV cards; no public or external users
Environments and redirect URIs:
  Development  https://<dev host>/signin-oidc    sign-out callback https://<dev host>/signout-callback-oidc
  Test         https://<test host>/signin-oidc   sign-out callback https://<test host>/signout-callback-oidc
  Production   https://<prod host>/signin-oidc   sign-out callback https://<prod host>/signout-callback-oidc
Authentication: PIV or PIV-D required. How are users with a PIV exemption handled, and does the token say
                which method was used?
User details:  a stable unique identifier, NIH username or UPN, first and last name, email.
               We do not need group membership; roles are kept in the application.
Questions:     the discovery URL for each environment; client authentication (client secret or private_key_jwt);
               token and session lifetimes; single sign-out; whether prompt=login or max_age=0 can require a
               fresh PIV sign-in (for electronic signatures); your testing and go-live steps.
```

### 3. Hosting and network (C&SS and NCI at Frederick IT)

- **A fixed HTTPS address for each environment** (development, test, production), with a certificate browsers trust. The address goes into the NIH Login registration, so it should not change after go-live.
- **Outbound HTTPS from the LIMS server to NIH Login.** The server fetches NIH Login's signing keys and exchanges the sign-in code for tokens directly with NIH Login, so any firewall or proxy must allow it.
- **The client credential kept out of the code and out of `appsettings.json`,** in the host's protected configuration or a secrets store, with an owner and a renewal date.
- **Server clocks synchronized,** because tokens are checked for expiry.

### 4. Security and privacy approvals (NCI ISSO)

- **An authority to operate (ATO) for the LIMS.** Its system security plan can name NIH Login, part of the CIT identity and access management general support system, as where PIV authentication comes from. That covers the NIST SP 800-53 controls for identification and authentication, including accepting PIV credentials.
- **A privacy threshold analysis, or privacy impact assessment if needed,** covering staff names, initials and emails. Include birthdays too if the lab calendar moves to production (open question 66).
- **A decision on whether pathology sign-out is an electronic signature.** If it is (21 CFR Part 11 applies if GLP work is in scope), the LIMS can ask NIH Login for a fresh PIV sign-in at the moment of sign-out. Confirm with CIT that NIH Login honors that request (open question 70).

### 5. Changes to the LIMS code (developers)

ADR 0001 anticipated this: only sign-on wiring changes.

- **`src/MhlLims.Web/Program.cs`:** replace `AddNegotiate()` with cookie authentication plus OpenID Connect (package `Microsoft.AspNetCore.Authentication.OpenIdConnect`).
  - Settings (authority, client ID, scopes, name claim) come from configuration. The credential comes from the secrets store.
  - The cookie is HTTPS-only and HttpOnly, with a sliding idle timeout and a maximum lifetime.
  - When a token arrives, the LIMS finds the person's active `sec.AppUser` row and adds their roles from `sec.UserRole`. Someone not registered sees an "ask MHL for access" page; they are not created automatically.
- **Sign-out:** clear the cookie, then send the person to NIH Login's sign-out if CIT supports single sign-out.
- **Blazor Server:** sign-in happens on the first HTTP request, and the live connection keeps that identity. A revalidating authentication state provider should re-check every few minutes that the user is still active, so a deactivated account stops working without waiting for the cookie to expire.
- **`SignedInUser`:** read the stable identifier claim instead of the Windows account name.
- **`sec.AppUser`:** add a column for the NIH Login subject (a stable identifier that survives name changes), and keep the AD account (UPN) and email. An administrator registers each user ahead of time with name, initials and roles; the first PIV sign-in fills in the subject.
- **Development sign-in:** a sign-in for the developer's own machine, with fictional users, so developers can work without NIH Login. It refuses to start outside the Development environment.
- **Background jobs** (instrument folders, scanner output folders, any NAS feed): these are not people and cannot use a PIV card. Run them under a service identity (a group managed service account, or an OAuth client if CIT offers one); the audit trail already records them as "system".
- **SSRS reports:** keep Windows authentication.
- **Tests:** an unknown user is refused, an inactive user is refused, roles map correctly, and the development sign-in is off outside Development.

### 6. What does not change

The pilot keeps typed initials; it only listens on the user's own computer and holds fictional data. Investigators do not sign in to the LIMS, because IHC and every other request is made by staff under New request. If a Phase 4 investigator portal is ever built, NIH Login can also accept outside users through Login.gov and InCommon (university) accounts. That would be a separate decision.

## Order of work

1. Settle open questions 67 to 69 with CIT, C&SS and the ISSO: which sign-in service, who has cards, and where the LIMS is hosted.
2. Open the NIH Login ticket for the development environment as soon as the development address exists; registration and testing take CIT's time as well as ours.
3. Build the code changes in section 5 against `authdev.nih.gov`, and test with several staff PIV cards, an exempt account if allowed, a shared bench computer, and a deactivated user.
4. Send the test results to CIT, register test and production, and include the sign-in design in the ATO package.

## Sources

- [NIH Login sign-in page](https://auth.nih.gov/iTrust/LoginHeaders.asp) ("Insert your PIV card into your smart card reader or sign in using your mobile PIV-D credentials") and [NIH Login help](https://auth.nih.gov/CertAuthV3/forms/mfa/Help.html) (the NIH Staff button, the authenticator app for people not using a PIV card)
- [NIH CIT IAM, Researcher Auth Service service offerings](https://auth.nih.gov/docs/RAS/serviceofferings.html): an NIH AD identity at IAL3 authenticated at AAL3 with an NIH-issued PIV card; OpenID Connect onboarding steps (lower environment, end-to-end test, results to the IAM OIDC team); the CIT IAM general support system is FISMA High
- [NIH Login OIDC test page (development)](https://authdev.nih.gov/client/dev.asp) and [NIH Login OIDC documentation](https://auth.nih.gov/docs/OIDC/) (sign-in required)
- [NIH IT Service Desk request categories](https://itservicedesk.nih.gov/) ("NIH Login/Federation (iTrust) & eVIP")
- [NCI single sign-on page](https://sso.nci.nih.gov/) (NIH staff sign in with an NIH domain account or NIH PIV card)
- [NIH Policy Manual 1443, HSPD-12 implementation](https://policymanual.nih.gov/1443): the HHS ID badge enables strong authentication to NIH networks and systems
- [OMB M-22-09, Federal Zero Trust Strategy](https://www.whitehouse.gov/wp-content/uploads/2022/01/M-22-09.pdf): phishing-resistant MFA for agency staff, enforced at the application layer; PIV as the primary credential (M-19-17)
- [NIST SP 800-63-3 implementation resources, federation scenarios](https://pages.nist.gov/800-63-3-Implementation-Resources/63C/Scenarios/): letting a specialized identity provider validate PIV and pass identity to applications by federation
- [IDManagement.gov, certificate-based authentication on Microsoft Entra ID](https://www.idmanagement.gov/implement/cba-azure/): the Entra option
