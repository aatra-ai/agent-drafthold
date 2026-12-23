# Module status

What was built, module by module. Open work is in the [issues](https://github.com/aatra-ai/agent-drafthold/issues).

| Module | Step | Branch | Notes |
|---|---|---|---|
| M0 scaffold and core | 9 Done | main | 8 review rounds; 26 cases; CI, gitleaks, audit |
| M1 schema and repositories | 9 Done | main | 5 review rounds; V15 SQL part; db code covered by test:int:cov |
| M2 audit chain | 9 Done | main | 4 review rounds; V1 audit part; fail-closed redaction |
| M3 identity | 9 Done | m03-identity | 5 review rounds; 18 cases; on main |
| M4 upstream catalog | 9 Done | m04-catalog | 13 review rounds each; 23 cases; on main |
| M5 policy engine | 9 Done | m05-policy | 17 cases; reviews rounds 1 to 35 fixed or reasoned; on main |
| M6 downstream server | 9 Done | m06-server | 17 cases + V1; one review round, fixed or reasoned; 861 unit, 1109 integration tests green; on main |
| M7 drafts and text tier | 9 Done | m07-drafts | 20 cases + V2; one review round, fixed or reasoned; 872 unit, 1138 integration tests green; on main |
| M8 decision API | 9 Done | m08-decisions | 23 cases + V4; one review round, fixed or reasoned; 875 unit, 1165 integration tests green; on main |
| M9 approval UI | 9 Done | m09-ui | 17 cases (V3 UI part, V13 reviewer part); one review round, fixed or reasoned; 890 unit, 1191 integration tests green; on main |
| M10 executor | 9 Done | m10-executor | V3, V5 (4 kill points), V7, V8; one review round, fixed or reasoned; 903 unit, 1234 integration tests green; executor branches 100%; on main |
| M11 reconciler | 9 Done | m11-reconcile | 14 cases + V5 b, V6, V16; one review round, fixed or reasoned; 914 unit, 1258 integration tests green; on main |
| M12 notify | 9 Done | m12-notify | 13 cases + V13 webhook part; one review round, fixed or reasoned; 929 unit, 1282 integration tests green; on main |
| M13 response tiers | 9 Done | m13-tiers | 13 cases + V9 part; URL elicitation deferred; one review round, fixed or reasoned; 957 unit, 1320 integration tests green; on main |
| M9b approval UI rebuild | 9 Done | m9b-ui | 19 cases + 5 review cases; axe-core zero violations on 27 page states; one review round plus a browser check, fixed or reasoned; 1087 unit, 381 integration tests green; on main |
| M15 CLI and ops | 9 Done | m15-cli | 16 cases + 7 review cases; compose smoke green on the real image; one review round, fixed or reasoned; 1112 unit, 393 integration tests green; on main |
| M14 observability | 9 Done | m14-observability | 10 cases + V1 span part + 4 review cases; one review round, fixed or reasoned; 1121 unit, 401 integration tests green; on main |
| M16 release gate | Done | main | V1 to V16; V12 10k run 0 duplicates; V9 Claude Code cassette; V11 image scan; MCP 2026-07-28 check (D9), evidence first (D8), local gates (D10) |
| M17 the look | Done | main | Aatra OS family look and mark; the real version everywhere |
| M18 shared packages | Done | main | `@aatra/core`, `@aatra/ui`, `@aatra/audit-format`; not published |
| M20 upstream OAuth | Done | main | 23 cases + V17 |
| Website and user guide | Done | main | `site/`, `docs/your-own-tool.md`, four recipes |
