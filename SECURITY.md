# Security policy

## Reporting a vulnerability

Please do not publish exploit details in a public issue or discussion.

Send a private report to **davidayodele847@gmail.com** with:
- the affected version or commit;
- the affected endpoint or component;
- the impact and conditions required to reproduce it;
- a minimal proof of concept that does not access another person's data.

Do not include real user data, credentials, session cookies, payment details or production secrets.

I will acknowledge reports as soon as practical, investigate the report, and coordinate a fix before public disclosure. There is currently no guaranteed response-time SLA.

## Supported versions

Only the latest version on the `main` branch is actively maintained. Older commits and releases may not receive security fixes.

## Scope

Reports about authentication, authorization, account data, tournament isolation, file access, payment verification, secrets, and deployment configuration are in scope. Denial-of-service testing against the live service, social engineering, and access to data belonging to other users are not authorized.
