import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Story } from "@effect/ui/testing"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import {
  App, AppMessage, CheckRepositoryAdmission, CheckRepositorySource, CreateChangesetCmd, ForkSandboxCmd, LoadSession,
  MergeChangesetCmd, OpenWorkspaceForRoute, StopSandboxCmd,
} from "../src/ui/App.ts"
import { TerminalMount, TerminalMountEvent } from "../src/ui/TerminalMount.ts"
import { AppRoute } from "../src/ui/routes.ts"

const route = AppRoute.App()
const user = { id: "dev:alice", login: "alice", role: "maintainer" as const, avatarUrl: "" }
const quota = { activeSandboxes: 1, maxSandboxes: 2, forksToday: 0, maxForksPerDay: 10, computeMinutesToday: 0, maxComputeMinutesPerDay: 100, unlimited: false }
const sandbox = {
  id: "scratch", kind: "empty" as const, repo: null, branch: "shell", isMain: false, parentSandboxId: null,
  ownerId: user.id, ownerLogin: user.login, status: "ready" as const, headCommit: null, commits: [],
  lease: { driver: null, viewers: [], acquiredAt: null }, createdAt: 1, updatedAt: 1,
}
const session = AppMessage.SessionLoaded({ info: { authenticated: true, authMode: "dev", quota, user } })
const loaded = AppMessage.WorkspaceLoaded({ routeVersion: 0, activeSandbox: sandbox, sandboxes: [sandbox], changesets: [], quota })
const frame = { sandboxId: sandbox.id, attachmentId: 1, event: TerminalMountEvent.Connecting() }
const repo = { org: "test", repo: "source", defaultBranch: "main" }
const fork = { ...sandbox, id: "fork", kind: "repo" as const, repo, branch: "fix", parentSandboxId: "main" }
const changeset = {
  id: "cs_request", repo, sandboxId: fork.id, branch: fork.branch, baseBranch: "main",
  parentChangesetId: null, title: "First", status: "open" as const, commits: [],
  authorId: user.id, authorLogin: user.login, stackIndex: 0, createdAt: 1, mergedAt: null,
}
const repository = Effect.gen(function* () {
  const route = AppRoute.RepoSandbox({ params: { org: repo.org, repo: repo.repo, sandboxId: fork.id } })
  const story = yield* Story.make(App, { route })
  story.resolve(LoadSession, session)
    .resolve(CheckRepositoryAdmission, AppMessage.AdmissionLoaded({ routeVersion: 0, approved: true }))
    .resolve(CheckRepositorySource, AppMessage.SourceLoaded({
      routeVersion: 0, status: { state: "ready", canAdd: false, canResume: false },
    }))
    .resolve(OpenWorkspaceForRoute, AppMessage.WorkspaceLoaded({
      routeVersion: 0, activeSandbox: fork, sandboxes: [fork], quota,
      changesets: [{ ...changeset, status: "capturing" }, { ...changeset, id: "a" }, { ...changeset, id: "b" }],
    }))
  return story
})

describe("workspace actions", () => {
  it("offers an explicit restart after the last scratch sandbox stops", () => {
    Effect.gen(function* () {
      const scene = yield* HtmlScene.make(App, { route })
      scene.resolve(LoadSession, session)
        .resolve(OpenWorkspaceForRoute, loaded)
        .mounted(TerminalMount, frame)
        .click(HtmlLocator.role("button", { name: "Stop sandbox" }))
        .resolve(StopSandboxCmd, AppMessage.SandboxStopped({ sandboxId: sandbox.id, routeVersion: 0, quota: { ...quota, activeSandboxes: 0 } }))
        .expectNone()
        .expect(HtmlLocator.role("status")).toHaveText("Stopped")
        .click(HtmlLocator.role("button", { name: "Start sandbox" }))
        .expectExact(OpenWorkspaceForRoute.make({ route, routeVersion: 0 }))
        .expect(HtmlLocator.role("status")).toHaveText("Starting sandbox...")
        .expect(HtmlLocator.role("button", { name: "Start sandbox" })).toBeAbsent()
        .resolve(OpenWorkspaceForRoute, AppMessage.ScopedRequestFailed({ routeVersion: 0, message: "Busy" }))
        .expect(HtmlLocator.role("button", { name: "Retry" })).toBeDisabled(false)
        .expectNone()
    }).pipe(Effect.scoped, Effect.runSync)
  })

  it("issues one fork command for two rapid requests", () => {
    Effect.gen(function* () {
      const story = yield* Story.make(App, { route })
      const command = ForkSandboxCmd.make({ sourceSandboxId: sandbox.id, routeVersion: 0 })
      story.resolve(LoadSession, session)
        .resolve(OpenWorkspaceForRoute, loaded)
        .send(AppMessage.ClickedFork()).keepPending(ForkSandboxCmd)
        .send(AppMessage.ClickedFork()).expectExact(command)
        .resolve(ForkSandboxCmd, AppMessage.ForkFailed({ routeVersion: 0, message: "Retry" }))
        .expectNone()
    }).pipe(Effect.scoped, Effect.runSync)
  })

  it("disables the fork button until the pending fork fails", () => {
    Effect.gen(function* () {
      const scene = yield* HtmlScene.make(App, { route })
      const button = HtmlLocator.role("button", { name: "Fork" })
      const command = ForkSandboxCmd.make({ sourceSandboxId: sandbox.id, routeVersion: 0 })
      scene.resolve(LoadSession, session)
        .resolve(OpenWorkspaceForRoute, loaded)
        .mounted(TerminalMount, frame)
        .click(button)
        .expectExact(command)
        .expect(button).toBeDisabled(true)
        .resolve(ForkSandboxCmd, AppMessage.ForkFailed({ routeVersion: 0, message: "Retry" }))
        .expect(button).toBeDisabled(false)
        .click(button)
        .expectExact(command)
        .resolve(ForkSandboxCmd, AppMessage.ForkFailed({ routeVersion: 0, message: "Retry" }))
        .expectNone()
    }).pipe(Effect.scoped, Effect.runSync)
  })

  it("does not let a late fork failure unlock a newer route’s fork", () => {
    Effect.gen(function* () {
      const story = yield* Story.make(App, { route })
      const command = (routeVersion: number) => ForkSandboxCmd.make({ sourceSandboxId: sandbox.id, routeVersion })
      const next = AppRoute.AppSandbox({ params: { sandboxId: sandbox.id } })
      story.resolve(LoadSession, session)
        .resolve(OpenWorkspaceForRoute, loaded)
        .send(AppMessage.ClickedFork()).keepPending(command(0))
        .send(AppMessage.ChangedRoute({ route: next }))
        .resolve(OpenWorkspaceForRoute, AppMessage.WorkspaceLoaded({ ...loaded, routeVersion: 1 }))
        .send(AppMessage.ClickedFork()).keepPending(command(1))
        .resolve(command(0), AppMessage.ForkFailed({ routeVersion: 0, message: "Stale error" }))
        .send(AppMessage.ClickedFork()).expectExact(command(1))
        .resolve(command(1), AppMessage.ForkFailed({ routeVersion: 1, message: "Retry" }))
        .expectNone()
    }).pipe(Effect.scoped, Effect.runSync)
  })

  it("settles only the action that failed", () => {
    Effect.gen(function* () {
      const story = yield* repository
      const merge = (changesetId: string) => MergeChangesetCmd.make({ changesetId, routeVersion: 0 })
      story.send(AppMessage.ClickedCreateChangeset())
        .keepPending(CreateChangesetCmd)
        .send(AppMessage.ClickedMergeChangeset({ changesetId: "a" })).keepPending(merge("a"))
        .send(AppMessage.ClickedMergeChangeset({ changesetId: "b" })).keepPending(merge("b"))
        .send(AppMessage.ScopedRequestFailed({ routeVersion: 0, message: "Unrelated error" }))
      expect(story.current.model.mergingChangesets).toEqual(["a", "b"])
      expect(story.current.model.creatingChangeset).toBe(true)
      story.resolve(merge("b"), AppMessage.MergeChangesetFailed({ routeVersion: 0, message: "Error", changesetId: "b" }))
      expect(story.current.model.mergingChangesets).toEqual(["a"])
      expect(story.current.model.creatingChangeset).toBe(true)
      story.resolve(CreateChangesetCmd, AppMessage.CreateChangesetFailed({ routeVersion: 0, message: "Error" }))
      expect(story.current.model.creatingChangeset).toBe(false)
      expect(story.current.model.mergingChangesets).toEqual(["a"])
      story.resolve(merge("a"), AppMessage.MergeChangesetFailed({ routeVersion: 0, message: "Error", changesetId: "a" })).expectNone()
      expect(story.current.model.mergingChangesets).toEqual([])
    }).pipe(Effect.scoped, Effect.runSync)
  })

  it.each(["Second", "First"])("clears only the submitted draft with current title %s", (value) => {
    Effect.gen(function* () {
      const story = yield* repository
      story.send(AppMessage.ChangedChangesetTitle({ value: "First" }))
        .send(AppMessage.ClickedCreateChangeset()).keepPending(CreateChangesetCmd)
        .send(AppMessage.ChangedChangesetTitle({ value }))
        .resolve(CreateChangesetCmd, AppMessage.ChangesetCreated({ routeVersion: 0, changeset }))
        .expectNone()
      expect(story.current.model.changesetTitle).toBe(value === "First" ? "" : value)
    }).pipe(Effect.scoped, Effect.runSync)
  })

  it("keeps even a matching draft when retrying an earlier capture", () => {
    Effect.gen(function* () {
      const story = yield* repository
      story.send(AppMessage.ChangedChangesetTitle({ value: "First" }))
        .send(AppMessage.ClickedRetryChangesetCapture({ changesetId: changeset.id }))
        .resolve(CreateChangesetCmd, AppMessage.ChangesetCreated({ routeVersion: 0, changeset }))
        .expectNone()
      expect(story.current.model.changesetTitle).toBe("First")
    }).pipe(Effect.scoped, Effect.runSync)
  })
})
