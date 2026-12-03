# Web perimeter security audit

Review an application owner's supplied HTTP response metadata, dependency inventory, deployment manifests and configuration. Record the environment, response timestamp, route class and trust boundary associated with each observation.

- Compare the configured origin allowlist, credential policy and cache variation with documented authenticated and public routes.
- Inspect supplied TLS termination settings, redirect policy, content security policy, framing protections and cookie attributes. Note where application defaults depend on a proxy.
- Check which build artifacts, diagnostics and dependency manifests the deployment configuration publishes. Identify accidental publication from the artifact manifest and intended public-file list.
- Review session lifetime, authenticated cache isolation, dependency provenance and how administrators will learn when these controls drift.
- Map confirmed gaps to the applicable OWASP Top 10 category. Separate observations about configuration from unknown application behavior. Give the owner a corrective setting and a repeatable configuration or unit test.

This assessment uses existing evidence. Application authorization, cryptographic correctness and business logic require their own code reviews.
