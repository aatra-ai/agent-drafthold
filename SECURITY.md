# Security

Drafthold decides what an AI agent may do, so reports are very welcome.

**Please do not open a public issue for a vulnerability.** Report it privately through [GitHub](https://github.com/aatra-ai/agent-drafthold/security/advisories/new). We aim to answer within a week.

## In scope

- A held or refused call that reaches the tool without a person's approval.
- An approved call that is sent twice, or that differs from what the approver saw.
- Reading or deciding drafts without the right token, or those of another tenant.
- Changing the audit log without the check noticing.
- Leaks of tokens, keys, arguments or results.
- Text from an agent or a tool that misleads the approval page or runs in it.

## Known limits, not vulnerabilities

- Calls that do not go through Drafthold, such as a second connector the agent has.
- An agent that was given the approver token.
- Anything that needs access to the server, `deploy/.env` or the database owner's login.
