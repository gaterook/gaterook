# Security bounty triage

Use this GateRook adaptation to assess an existing report against the maintained code and coordinate a fix with the responsible owner.

1. Record the report's scope, software version and claimed impact. Keep identifying information in the approved disclosure channel.
2. Read the implicated authorization checks, parsing and storage paths. Describe the caller's expected capabilities and the boundary the code must enforce.
3. Separate evidence visible in source and existing logs from assumptions. Record the file, affected versions and which prerequisite remains unverified.
4. Recommend a narrow fix at the enforcement point. Add tests using ordinary fixture values for denied access, stale state or invalid inputs as applicable.
5. Verify the corrected behavior against the supported configurations and give maintainers the affected versions, impact, mitigation and regression coverage.
