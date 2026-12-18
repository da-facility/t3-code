import * as NodeModule from "node:module";

import type { ServerProviderUsageLimits, ServerProviderUsageWindow } from "@t3tools/contracts";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

const DEFAULT_HOST = "https://github.com";
const KEYRING_SERVICE = "copilot-cli";
const requireForKeyring = NodeModule.createRequire(import.meta.url);

const CopilotConfig = Schema.Struct({
  lastLoggedInUser: Schema.optional(
    Schema.Struct({
      host: Schema.optional(Schema.String),
      login: Schema.optional(Schema.String),
    }),
  ),
});
const decodeConfig = Schema.decodeEffect(Schema.fromJsonString(CopilotConfig));

const CopilotQuotaSnapshot = Schema.Struct({
  unlimited: Schema.optional(Schema.Boolean),
  percent_remaining: Schema.optional(Schema.Number),
  token_based_billing: Schema.optional(Schema.Boolean),
});

export const CopilotUserResponse = Schema.Struct({
  id: Schema.optional(Schema.Number),
  quota_reset_date_utc: Schema.optional(Schema.NullOr(Schema.String)),
  quota_snapshots: Schema.optional(
    Schema.NullOr(
      Schema.Struct({ premium_interactions: Schema.optional(Schema.NullOr(CopilotQuotaSnapshot)) }),
    ),
  ),
});

/** The monthly allowance that model requests draw from; chat and completions are unlimited on paid plans. */
export function copilotUserResponseToLimits(
  response: typeof CopilotUserResponse.Type,
  checkedAt: string,
): ServerProviderUsageLimits {
  const quota = response.quota_snapshots?.premium_interactions;
  const remaining = quota?.percent_remaining;
  if (
    !quota ||
    quota.unlimited === true ||
    remaining === undefined ||
    !Number.isFinite(remaining)
  ) {
    return makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
  }
  const reset = response.quota_reset_date_utc
    ? DateTime.make(response.quota_reset_date_utc)
    : Option.none();
  const window: ServerProviderUsageWindow = {
    id: "premium_interactions",
    kind: "monthly",
    label: quota.token_based_billing === false ? "Premium requests" : "AI credits",
    usedPercent: clampPercent(100 - remaining),
    ...(Option.isSome(reset)
      ? {
          resetsAt: DateTime.formatIso(reset.value),
          windowDurationMins: Math.round(
            (DateTime.toEpochMillis(reset.value) -
              DateTime.toEpochMillis(DateTime.subtract(reset.value, { months: 1 }))) /
              60_000,
          ),
        }
      : {}),
  };
  return makeUsageLimits({ checkedAt, windows: [window] });
}

function apiUrlForHost(host: string): string {
  const url = new URL(/^https?:\/\//i.test(host) ? host : `https://${host}`);
  return `${url.protocol}//api.${url.hostname}`;
}

export class CopilotKeyringReadError extends Schema.TaggedError<CopilotKeyringReadError>()(
  "CopilotKeyringReadError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "GitHub Copilot CLI credentials could not be read.";
  }
}

export type CopilotKeyringReader = (
  account: string,
) => Effect.Effect<string | null, CopilotKeyringReadError>;

const readKeyring: CopilotKeyringReader = (account) =>
  Effect.tryPromise({
    try: async () => {
      const { AsyncEntry } = requireForKeyring(
        "@napi-rs/keyring",
      ) as typeof import("@napi-rs/keyring");
      return (await new AsyncEntry(KEYRING_SERVICE, account).getPassword()) ?? null;
    },
    catch: (cause) => new CopilotKeyringReadError({ cause }),
  });

/** Resolves the token the Copilot CLI itself would use, in the CLI's documented order. */
const resolveCredential = Effect.fn("resolveCopilotCredential")(function* (
  environment: NodeJS.ProcessEnv,
  keyring: CopilotKeyringReader,
) {
  const envToken = [
    environment.COPILOT_GITHUB_TOKEN,
    environment.GH_TOKEN,
    environment.GITHUB_TOKEN,
  ]
    .map((value) => value?.trim())
    .find(Boolean);
  if (envToken) {
    const host = environment.COPILOT_GH_HOST?.trim() || environment.GH_HOST?.trim() || DEFAULT_HOST;
    return { token: envToken, host };
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home =
    environment.COPILOT_HOME?.trim() ||
    path.join(
      environment.HOME || environment.USERPROFILE || (yield* HostProcess.HomeDirectory),
      ".copilot",
    );
  const config = yield* fs.readFileString(path.join(home, "config.json")).pipe(
    Effect.map((text) => text.replace(/^\s*\/\/.*$/gm, "")),
    Effect.flatMap(decodeConfig),
    Effect.orElseSucceed(() => ({}) as typeof CopilotConfig.Type),
  );
  const login = config.lastLoggedInUser?.login?.trim();
  if (!login) return undefined;
  const host = config.lastLoggedInUser?.host?.trim() || DEFAULT_HOST;
  const token = (yield* keyring(`${host}:${login}`))?.trim();
  return token ? { token, host } : undefined;
});

export const readCopilotUsageLimits = Effect.fn("readCopilotUsageLimits")(function* (
  environment: NodeJS.ProcessEnv,
  keyring: CopilotKeyringReader = readKeyring,
) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  return yield* Effect.gen(function* () {
    const platform = yield* HostProcess.Platform;
    // Reading another app's Keychain item prompts on macOS, which a remote client cannot answer.
    const credential = yield* resolveCredential(
      environment,
      platform === "darwin" ? () => Effect.succeed(null) : keyring,
    );
    if (!credential) {
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message:
          platform === "darwin"
            ? "Set COPILOT_GITHUB_TOKEN to show GitHub Copilot usage."
            : "Sign in to GitHub Copilot CLI to show usage.",
      });
    }
    const apiUrl = apiUrlForHost(credential.host);
    const client = yield* HttpClient.HttpClient;
    const response = yield* client.execute(
      HttpClientRequest.get(`${apiUrl}/copilot_internal/user`).pipe(
        HttpClientRequest.setHeaders({
          authorization: `token ${credential.token}`,
          accept: "application/json",
          "user-agent": "t3-code",
        }),
      ),
    );
    const body = yield* HttpClientResponse.schemaBodyJson(CopilotUserResponse)(
      yield* HttpClientResponse.filterStatusOk(response),
    );
    const limits = copilotUserResponseToLimits(body, checkedAt);
    if (body.id === undefined || limits.unavailable) return limits;
    const crypto = yield* Crypto.Crypto;
    // The account id, not the per-machine token, lets environments pool one account.
    const credentialFingerprint = yield* crypto
      .digest("SHA-256", new TextEncoder().encode(`github-copilot\0${apiUrl}\0${body.id}`))
      .pipe(Effect.map(Hex.encode), Effect.orDie);
    return { ...limits, credentialFingerprint };
  }).pipe(
    Effect.timeout("10 seconds"),
    Effect.orElseSucceed(() =>
      makeUnavailableUsageLimits({
        checkedAt,
        reason: "probeFailed",
        message: "GitHub Copilot could not read usage limits.",
      }),
    ),
  );
});
