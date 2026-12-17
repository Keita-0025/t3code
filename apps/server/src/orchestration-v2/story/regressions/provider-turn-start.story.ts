import { assert, describe, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderSetupError,
  type ThreadId,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as EffectAcpErrors from "effect-acp/errors";

import {
  ANTIGRAVITY_AUTH_REFRESH_NETWORK_MESSAGE,
  ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE,
} from "../../../provider/antigravityAuthSupport.ts";
import { classifyOpenSessionFailure } from "../../ProviderTurnStartService.ts";
import { Provider, Story, Thread } from "../Story.ts";

const scripted = Story.make({
  name: "provider-turn-start-errors",
  providers: { codex: { scriptOpenSession: true, scriptResumeThread: true } },
});
const retryDelays = [100, 200, 400, 800].map(Duration.millis);

const openError = (
  requiresSignIn = false,
  cause: unknown = new Error("Session initialization failed"),
) =>
  Story.fail(
    Provider.openSession,
    ({ driver, providerSessionId }) =>
      new ProviderAdapter.ProviderAdapterOpenSessionError({
        driver,
        providerSessionId,
        ...(requiresSignIn ? { requiresSignIn: true } : {}),
        cause,
      }),
  );

const assertStartupFailure = (thread: ThreadId, title: string) =>
  Story.projection(thread, ({ attempts, nodes, runs, turnItems }) => {
    assert.equal(runs.at(-1)?.status, "failed");
    assert.isNull(runs.at(-1)?.startedAt);
    assert.equal(attempts.at(-1)?.status, "failed");
    assert.isNull(attempts.at(-1)?.startedAt);
    assert.equal(nodes.find((node) => node.id === runs.at(-1)?.rootNodeId)?.status, "failed");
    assert.equal(turnItems.findLast((item) => item.type === "error")?.title, title);
  });

describe("Regressions: Provider turn startup", () => {
  it.effect(
    "[#16367] fails immediately without retrying when opening a session requires sign-in",
    () => {
      const thread = Thread.ref("session-open-sign-in");
      return scripted(
        Story.when(Thread.create(thread)),
        Story.when(Thread.send(thread, "Start my work")),
        Story.call(Provider.openSession, { threadId: thread }),
        openError(true),
        Story.advance("2 seconds"),
        assertStartupFailure(thread, "Provider session failed to open"),
        Story.projection(thread, ({ turnItems }) => {
          const failure = turnItems.findLast((item) => item.type === "error")?.failure;
          assert.equal(failure?.class, "permission_error");
          assert.equal(failure?.code, "auth_required");
          assert.equal(failure?.retryable, false);
        }),
      );
    },
  );

  it.effect(
    "fails immediately without retrying when session-open cause is ACP -32000 auth_required",
    () => {
      const thread = Thread.ref("session-open-acp-auth-required");
      return scripted(
        Story.when(Thread.create(thread)),
        Story.when(Thread.send(thread, "Start my work")),
        Story.call(Provider.openSession, { threadId: thread }),
        openError(false, EffectAcpErrors.AcpRequestError.authRequired()),
        Story.advance("2 seconds"),
        assertStartupFailure(thread, "Provider session failed to open"),
        Story.projection(thread, ({ turnItems }) => {
          const failure = turnItems.findLast((item) => item.type === "error")?.failure;
          assert.equal(failure?.class, "permission_error");
          assert.equal(failure?.code, "auth_required");
          assert.equal(failure?.retryable, false);
        }),
      );
    },
  );

  it.effect(
    "retries network transport session-open failures and settles with retryable transport_error",
    () => {
      const thread = Thread.ref("session-open-transport-error");
      const dnsError = Object.assign(new Error("getaddrinfo ENOTFOUND oauth2.googleapis.com"), {
        code: "ENOTFOUND",
      });
      const transportFailure = openError(
        false,
        new EffectAcpErrors.AcpTransportError({
          detail: "Antigravity could not verify the stored Google sign-in.",
          cause: dnsError,
        }),
      );
      return scripted(
        Story.when(Thread.create(thread)),
        Story.when(Thread.send(thread, "Start my work")),
        Story.call(Provider.openSession, { threadId: thread }),
        transportFailure,
        ...retryDelays.flatMap((delay) => [
          Story.runs(thread, ["starting"]),
          Story.advance(delay),
          Story.call(Provider.openSession, { threadId: thread }),
          transportFailure,
        ]),
        assertStartupFailure(thread, "Provider session failed to open"),
        Story.projection(thread, ({ turnItems }) => {
          const failure = turnItems.findLast((item) => item.type === "error")?.failure;
          assert.equal(failure?.class, "transport_error");
          assert.equal(failure?.code, "ENOTFOUND");
          assert.equal(failure?.retryable, true);
        }),
      );
    },
  );

  it.effect(
    "retries and classifies wrapped Antigravity stored-token offline refresh fallback as transport_error",
    () => {
      const thread = Thread.ref("session-open-wrapped-auth-refresh");
      const wrappedOfflineFallback = openError(
        false,
        new EffectAcpErrors.AcpTransportError({
          detail: ANTIGRAVITY_AUTH_REFRESH_NETWORK_MESSAGE,
          cause: new EffectAcpErrors.AcpTransportError({
            detail: ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE,
            cause: undefined,
          }),
        }),
      );
      return scripted(
        Story.when(Thread.create(thread)),
        Story.when(Thread.send(thread, "Start my work")),
        Story.call(Provider.openSession, { threadId: thread }),
        wrappedOfflineFallback,
        ...retryDelays.flatMap((delay) => [
          Story.runs(thread, ["starting"]),
          Story.advance(delay),
          Story.call(Provider.openSession, { threadId: thread }),
          wrappedOfflineFallback,
        ]),
        assertStartupFailure(thread, "Provider session failed to open"),
        Story.projection(thread, ({ turnItems }) => {
          const failure = turnItems.findLast((item) => item.type === "error")?.failure;
          assert.equal(failure?.class, "transport_error");
          assert.equal(failure?.code, "transport_error");
          assert.equal(failure?.retryable, true);
        }),
      );
    },
  );

  it("classifies ProviderAdapterOpenSessionError causes into transport_error, permission_error, or provider_error", () => {
    const wrapOpenSession = (cause: unknown, requiresSignIn?: true) =>
      new ProviderAdapter.ProviderAdapterOpenSessionError({
        driver: ProviderDriverKind.make("antigravity"),
        providerSessionId: ProviderSessionId.make("provider-session-classify"),
        ...(requiresSignIn ? { requiresSignIn } : {}),
        cause,
      });

    assert.deepEqual(classifyOpenSessionFailure(wrapOpenSession(new Error("boom"), true)), {
      class: "permission_error",
      code: "auth_required",
      retryable: false,
    });
    assert.deepEqual(
      classifyOpenSessionFailure(
        wrapOpenSession(
          new EffectAcpErrors.AcpRequestError({
            code: -32000,
            errorMessage: "Authentication required",
          }),
        ),
      ),
      { class: "permission_error", code: "auth_required", retryable: false },
    );
    assert.deepEqual(
      classifyOpenSessionFailure(
        wrapOpenSession(
          new Error("oauth2: invalid_grant after getaddrinfo ENOTFOUND oauth2.googleapis.com"),
        ),
      ),
      { class: "permission_error", code: "auth_required", retryable: false },
    );
    assert.deepEqual(
      classifyOpenSessionFailure(
        wrapOpenSession(
          new EffectAcpErrors.AcpTransportError({
            detail: ANTIGRAVITY_AUTH_REFRESH_NETWORK_MESSAGE,
            cause: new EffectAcpErrors.AcpTransportError({
              detail: ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE,
              cause: undefined,
            }),
          }),
        ),
      ),
      { class: "transport_error", code: "transport_error", retryable: true },
    );
    assert.deepEqual(
      classifyOpenSessionFailure(
        Cause.fail(
          wrapOpenSession(
            new Error(
              "Post https://oauth2.googleapis.com/token: dial tcp: lookup host: no such host",
            ),
          ),
        ),
      ),
      { class: "transport_error", code: "transport_error", retryable: true },
    );
    assert.deepEqual(
      classifyOpenSessionFailure(
        wrapOpenSession({ _tag: "HttpClientError", reason: { _tag: "TransportError" } }),
      ),
      { class: "transport_error", code: "transport_error", retryable: true },
    );
    assert.deepEqual(
      classifyOpenSessionFailure(
        wrapOpenSession(
          new EffectAcpErrors.AcpTransportError({
            detail: "Incompatible runtime",
            cause: new ProviderSetupError({
              instanceId: ProviderInstanceId.make("antigravity-test"),
              operation: "runtime",
              detail: "Update Antigravity (fetch failed: ENOTFOUND)",
            }),
          }),
        ),
      ),
      { class: "provider_error" },
    );
    assert.deepEqual(
      classifyOpenSessionFailure(new Error("getaddrinfo ENOTFOUND host"), {
        workspaceMissing: true,
      }),
      { class: "provider_error" },
    );
    assert.deepEqual(
      classifyOpenSessionFailure(wrapOpenSession(new Error("Session initialization failed"))),
      { class: "provider_error" },
    );
  });

  it.effect("[PR #21045] does not replace a native conversation held by another client", () => {
    const thread = Thread.ref("native-in-use");
    const detail = "This conversation is open in another Codex client.";
    const held = [
      Story.call(Provider.resumeThread, {
        threadId: thread,
        nativeThreadId: `native:codex:${thread}`,
      }),
      Story.fail(
        Provider.resumeThread,
        ({ driver, providerThreadId }) =>
          new ProviderAdapter.ProviderAdapterThreadInUseError({
            driver,
            providerThreadId,
            detail,
            cause: new Error("Native conversation already has a writer"),
          }),
      ),
    ];
    return scripted(
      Story.when(Thread.create(thread)),
      Story.when(Thread.send(thread, "Establish conversation")),
      Story.call(Provider.openSession, { threadId: thread }),
      Story.succeed(Provider.openSession),
      Story.turnStarts(thread, "Establish conversation"),
      Story.emit(Provider.turnCompleted(thread)),
      Story.emit(Provider.streamEnded(thread)),

      Story.when(Thread.send(thread, "Continue here")),
      Story.call(Provider.openSession, { threadId: thread }),
      Story.succeed(Provider.openSession),
      held,
      ...retryDelays.map((delay) => [Story.advance(delay), ...held]),
      Story.runs(thread, ["completed", "failed"]),
      Story.projection(thread, ({ contextHandoffs, providerThreads, turnItems }) => {
        assert.deepEqual(
          providerThreads.map((item) => item.nativeThreadRef?.nativeId),
          [`native:codex:${thread}`],
        );
        assert.isEmpty(contextHandoffs);
        assert.equal(turnItems.findLast((item) => item.type === "error")?.failure?.message, detail);
      }),
    );
  });

  it.effect("[PR #15784] drops stale startup work after stop", () => {
    const thread = Thread.ref("stale-start-stop");
    return scripted(
      Story.when(Thread.create(thread)),
      Story.when(Thread.send(thread, "Original")),
      Story.call(Provider.openSession, { threadId: thread }),
      Story.when(Thread.stop(thread)),
      Story.projection(thread, ({ runs, providerThreads, providerTurns }) => {
        assert.equal(runs[0]?.status, "interrupted");
        assert.isNull(providerThreads[0]?.nativeThreadRef);
        assert.isEmpty(providerTurns);
      }),
    );
  });
});
