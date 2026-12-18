import { describe, expect, it } from "@effect/vitest";
import { NodeServices } from "@effect/platform-node";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { copilotUserResponseToLimits, readCopilotUsageLimits } from "./copilotUsageLimits.ts";

const checkedAt = "2026-12-18T00:00:00.000Z";
const noKeyring = () => Effect.die("must not read the keyring");
const userResponse = {
  id: 1,
  quota_reset_date_utc: "2027-01-01T00:00:00Z",
  quota_snapshots: {
    premium_interactions: { percent_remaining: 18.3, token_based_billing: true, unlimited: false },
  },
};
const respond = (
  check: (request: { url: string; headers: Record<string, string> }) => void,
  body: unknown = userResponse,
) =>
  HttpClient.make((request) => {
    check(request);
    return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(body)));
  });

describe("Copilot usage limits", () => {
  it("reports the monthly AI credit allowance", () => {
    expect(copilotUserResponseToLimits(userResponse, checkedAt).windows).toEqual([
      {
        id: "premium_interactions",
        kind: "monthly",
        label: "AI credits",
        usedPercent: 81.7,
        resetsAt: "2027-01-01T00:00:00.000Z",
        windowDurationMins: 31 * 24 * 60,
      },
    ]);
    expect(
      copilotUserResponseToLimits(
        {
          quota_snapshots: {
            premium_interactions: { percent_remaining: 40, token_based_billing: false },
          },
        },
        checkedAt,
      ).windows,
    ).toEqual([
      { id: "premium_interactions", kind: "monthly", label: "Premium requests", usedPercent: 60 },
    ]);
  });

  it("does not invent a limit for unlimited or missing allowances", () => {
    for (const response of [
      { quota_snapshots: { premium_interactions: { unlimited: true, percent_remaining: 100 } } },
      { quota_snapshots: null },
      {},
    ]) {
      expect(copilotUserResponseToLimits(response, checkedAt).unavailable?.reason).toBe(
        "unsupported",
      );
    }
  });

  it.effect("prefers the CLI's token environment variables and their host", () =>
    Effect.gen(function* () {
      const limits = yield* readCopilotUsageLimits(
        { GITHUB_TOKEN: "github-token", GH_TOKEN: "gh-token", GH_HOST: "ghe.example" },
        noKeyring,
      ).pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          respond((request) => {
            expect(request.url).toBe("https://api.ghe.example/copilot_internal/user");
            expect(request.headers.authorization).toBe("token gh-token");
          }),
        ),
        Effect.provide(NodeServices.layer),
      );
      expect(limits.windows[0]?.usedPercent).toBe(81.7);
      expect(limits.credentialFingerprint).toMatch(/^[0-9a-f]{64}$/);
    }),
  );

  it.effect("reads the stored CLI login from the keyring", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped();
      yield* fs.writeFileString(
        path.join(directory, "config.json"),
        '// User settings belong in settings.json.\n{"lastLoggedInUser":{"host":"https://github.com","login":"user"}}',
      );
      for (const platform of ["win32", "linux", "darwin"] as const) {
        const limits = yield* readCopilotUsageLimits({ COPILOT_HOME: directory }, (account) => {
          expect(account).toBe("https://github.com:user");
          return Effect.succeed("keyring-token");
        }).pipe(
          Effect.provideService(HostProcess.Platform, platform),
          Effect.provideService(
            HttpClient.HttpClient,
            respond((request) => {
              expect(request.url).toBe("https://api.github.com/copilot_internal/user");
              expect(request.headers.authorization).toBe("token keyring-token");
            }),
          ),
        );
        // Reading another app's Keychain item would prompt on macOS.
        if (platform === "darwin") expect(limits.unavailable?.reason).toBe("unsupported");
        else expect(limits.windows[0]?.usedPercent).toBe(81.7);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("reports failed requests without exposing credentials or response bodies", () =>
    Effect.gen(function* () {
      const limits = yield* readCopilotUsageLimits(
        { COPILOT_GITHUB_TOKEN: "private-token" },
        noKeyring,
      ).pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new Response("private response", { status: 401 }),
              ),
            ),
          ),
        ),
        Effect.provide(NodeServices.layer),
      );
      expect(limits.unavailable).toEqual({
        reason: "probeFailed",
        message: "GitHub Copilot could not read usage limits.",
      });
    }),
  );
});
