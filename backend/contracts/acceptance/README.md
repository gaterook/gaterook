# Workspace acceptance inputs

[The manifest](baseline.json) pins the source application, the transition specification, the decision file, the original and revised handoffs, Studio source files and the 125 exported runtime files. The two handoffs are independent snapshots. The current handoff adds browser, sign-in, Mac permission and usage checks. Neither a reference scenario nor a matching digest proves the desktop behavior.

## Scope

[The original scenario index](design-cases.csv) preserves D001–D101 byte for byte. [The revised index](studio-v3.csv) retains those IDs at their new declaration lines and assigns S001–S026 to the additional scenarios. The S cases use decision IDs. Their numbers do not replace release acceptance cases.

[The interface matrix](scope.csv) inventories 94 HTTP pairs, 17 task tools, 29 browser tools and 19 desktop operations. HTTP paths omit the common `/api/development` prefix except for the five internal routes. The original columns retain the first handoff's W line numbers, statuses, boundaries and owners. The last two columns apply [the decision register](decisions.csv) to each row. For example, HTTP 80 adds reviewed Git controls under P19. P15 delivery automation stays undecided. An approved feature adds only the reviewed behavior, never an old endpoint, agent grant or migration permission. Undecided extensions stay unavailable.

The register cites related current handoff lines. P10–P12 and P19 extend those workflows by explicit decision. A named owner must resolve gaps in interaction design or provider support before enabling sensitive actions. A URL, imported state, history entry or fixture cannot establish consent.

| Delivery | Scope and acceptance evidence |
| --- | --- |
| W01 | Both design trees, decision overlay, exported assets, [source versions](../migration/legacy-v1.json) and [conversion matrix](../migration/connector-map.csv) |
| W02 | GRAI bootstrap and live IDE discovery on default, HUB-01–HUB-04 |
| W03 | Service import and [receipt](../migration/connection-receipt-v1.schema.json), C01–C08 |
| W04 | Protected Go store, private desktop transport, synthetic profiles and restart |
| W05 | Signed transition reader and independent verified service, tracker and AI account destinations |
| W06 | Direct AI adapters, UX-02, UX-03, UX-07 and P10–P13 |
| W07 | Tracker and Git identities, UX-04–UX-06, UX-08 and P19 |
| W08 | Shell, setup and settings, UX-01–UX-04, UX-09, P01–P04 and P13 |
| W09 | Scoped tickets, editing and launch, UX-05–UX-06 |
| W10 | Runs, drafts and checkouts, UX-03–UX-04, UX-07, P01–P05, P10–P13 and P19 |
| W11 | Review, checks by the agent, publication, UX-08, P05 and P19 |
| W12 | Independent history, compatibility and recovery, M01–M07, P10 and P13 |
| W13 | Side-by-side qualification and cutover after W01–W12, M08–M09 |

Only GRAI handles generic service access. The desktop mediates OS consent, sign-in entry and protected storage. Go owns tracker and IDE sessions, workspace records, repository access and Git actions. Check actor, scope, recipient, revision and revocation at execution. Use isolated synthetic homes and disposable repositories for automated checks. Never mirror writes or use production credentials.

## Verification

From the backend directory run `go test -count=1 ./contracts/acceptance`. The ordinary check uses only committed application inputs. It checks raw bytes, counts, decision mappings and stable scenario identities. For a source comparison, set these variables to the corresponding original files and design directories before running `go test -v -count=1 ./contracts/acceptance`.

| Variable | Input |
| --- | --- |
| `GATEROOK_SPEC_HTML` | Original workspace specification HTML |
| `GATEROOK_DECISIONS` | Original owner decision file |
| `GATEROOK_ORIGINAL_DESIGN` | Design directory at the original revision in the manifest |
| `GATEROOK_V3_DESIGN` | Design directory at the current revision in the manifest |

Each omitted source comparison reports a skip in verbose output. Each supplied tree must match the manifest and the indexed Studio declarations. Review revisions, decisions, line mappings and runtime exports together before changing the baseline.
