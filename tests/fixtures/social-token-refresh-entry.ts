/**
 * Test entry of `social-publishing:token-refresh` (issue #1778, audit L7).
 *
 * Runs the REAL `main` of `scripts/social-publishing-token-refresh.ts` with ONE
 * connector composed through the seam `main` takes, so the start-up refusals
 * that sit behind "a refresher is composed" (the `current_user` check of
 * `assertConnectedAsSocialTokenRole`) are reachable from a child process.
 * Spawned only by tests; never wired to a script, a job or the runner.
 *
 * The connector never succeeds and never touches the network: it fails every
 * refresh with a declared code, so a run that passes the start-up checks ends
 * as an ordinary audited outcome.
 */
import { main } from "../../scripts/social-publishing-token-refresh";

await main({
  factories: [
    {
      provider: "youtube",
      compose: () => ({
        refresher: {
          provider: "youtube",
          allowedScopes: ["scope_a"],
          failureCodes: ["PROVIDER_DOWN"],
          rotatesRefreshToken: false,
          async refresh() {
            return {
              outcome: "failed" as const,
              code: "PROVIDER_DOWN",
              permanent: false,
              unknown: false
            };
          }
        }
      })
    }
  ]
});
