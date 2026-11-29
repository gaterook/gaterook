# GateRook governance

GateRook is a founder-led project. Its founder and current lead maintainer is [Vadym Dobroskok (@w4p)](https://github.com/w4p). He has final responsibility for the project's direction, security decisions and releases.

## Roles and responsibilities

- **Contributors** can report bugs, propose features, review changes and submit pull requests. Authors explain the change, update affected documentation and run the checks relevant to their contribution. Every major new feature must include automated tests for its expected behavior and relevant failures. Reviewers check those tests before accepting the change. [Contributor instructions](AGENTS.md)
- **Maintainers** triage reports, review proposals for correctness, security and compatibility, and explain their decisions. A maintainer may merge changes within the scope the founder has assigned. Anyone may offer to maintain an area by describing the scope and linking examples of their work in a project issue. The founder records appointments, changes of scope and departures in this document. A maintainer may step down at any time.
- **The founder** sets priorities, resolves technical disagreements and authorizes releases. Decisions about repository administration, signing credentials, security boundaries and vulnerability disclosure require his approval. He retains control of the project accounts, domains and trademarks.

## Proposals and disagreements

Open an issue for a change in direction or a pull request for a concrete change. Describe the problem, who it affects and how the proposal can be evaluated. Reviewers explain any requested changes. If a disagreement persists, summarize the alternatives and the remaining question in the thread and ask the lead maintainer for a decision. He records the decision and its reasoning there. Anyone can ask for reconsideration with new evidence. Changes to these governance rules follow the same process and require the founder's approval.

For concerns about a participant's conduct, use the reporting process in the [Code of Conduct](CODE_OF_CONDUCT.md).

## Handling vulnerability reports

Report a suspected vulnerability through [GitHub private vulnerability reporting](https://github.com/gaterook/gaterook/security/advisories/new) or email [support@gaterook.com](mailto:support@gaterook.com). The lead maintainer acknowledges the report through the private channel, checks which versions and users are affected, and tells the reporter whether the issue is confirmed or what information is needed. Anyone helping assess it receives only the details needed for that work.

For a confirmed issue, the lead maintainer prioritizes a fix or mitigation based on impact, verifies it against the reported behavior, and coordinates release and disclosure with the reporter. When users need to act, the project publishes the affected versions, fixed version or mitigation, and credits the reporter according to their preference. If the report is closed without a fix, the maintainer explains the reason privately.
