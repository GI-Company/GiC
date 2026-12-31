# GIC authenticated production checks

Use the Authenticated production smoke workflow on the reviewed `main` branch. It signs in through the public LooseMouth form, verifies Enhanced entitlement, opens Virtual Lab, imports synthetic CSV locally, and signs out. Record actual checks and failures from the run. The workflow does not deploy or invoke inference.

Configure `GIC_TEST_EMAIL` and `GIC_TEST_PASSWORD` in the GitHub Actions `production-smoke` environment, restricted to `main`. Use a dedicated product account with Enhanced and Virtual Lab access. Keep credentials, session tokens, screenshots and traces out of logs and artifacts. A missing credential fails the check as blocked.

Use local fixtures for quotas, payments, provider calls, and other checks that write production data. Keep the existing Vercel release safeguards and the distinction between public and authenticated smoke results.
