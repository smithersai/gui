# The commit that a task starts from, version 1

A task starts from one commit of the repository, its base. It keeps that commit for good. The person can commit, switch branches or rewrite history while an agent works, and the work goes on. Studio never rebases it, moves it to another commit or merges anything into it.

`plan.base` of the [task row](TASKS.md#row) holds the base. `base` of the repository row holds the commit at `HEAD`. When they differ, the repository has moved on. No frame and no row has a new field for this, so `proto` stays 1.

## What needs the current commit

| Step | Base is at `HEAD` | `HEAD` moved on and contains the base | `HEAD` does not contain the base |
|---|---|---|---|
| Start a new task from the base | Yes | Refused with `plan_mismatch` | Refused with `plan_mismatch` |
| Attempt that has its checkout | Goes on | Goes on | Goes on |
| Checks and reviews | Run | Run | Run |
| Follow-up or correction from a person | Starts from the base | Starts from the base | Starts from the base |
| Follow-up or correction from an agent or voice | Starts from the base | Refused with `plan_mismatch` | Refused with `plan_mismatch` |
| New queued message | Accepted | Refused with `plan_mismatch` | Refused with `plan_mismatch` |
| Message that already waits | Goes out | [Held](FOLLOWUP.md#when-it-is-held) | Held |
| Create the branch | One approval | Two approvals | Never |

The last column covers a rewritten or amended commit, and a switch to a branch that does not have the base.

## While an agent works

Each attempt has a private checkout outside the repository, detached at the base. The model gets the approved files of the base. The change is the difference from the base, and checks and reviews judge exactly that. Uncommitted work and later commits of the person never enter any of it.

`HEAD` is compared once, when the first attempt of a task gets its checkout. If the person commits before that, the attempt ends with `head_moved` and no model is asked. Sending the request again continues the task on its original commit.

The note of a finished attempt says so when the repository has moved by then.

> Your repository has moved to another commit. This change still starts from commit 0123456789ab.

Later revisions get their checkout at the same base, wherever `HEAD` is. A [source reference](../host/CONTEXT.md) must name the base as well. One from the current commit ends the attempt with `reference_moved`, because the model would read other text there. Start new work to refer to current source.

## Create the branch

The branch is one new commit whose parent is the base. Nothing in the person's checkout, index or branches changes. Before it is created, the host looks at `HEAD` again.

1. `HEAD` is at the base. The approval creates the branch.
2. `HEAD` moved on and its history contains the base. The first approval creates nothing and ends with `base_unconfirmed`. The person reads why and can ask for the branch again. The next approval creates it while `HEAD` is still at that commit. After another commit the host asks once more.
3. The history at `HEAD` does not contain the base. Every approval ends with `base_diverged`. The change stays ready. It can be used once `HEAD` is on a branch that contains the base.

Git repeats the comparison right before it creates the branch. When `HEAD` moves between the two looks, the approval ends with `base_unconfirmed` and nothing is created. The next approval judges that commit by the same three rules.

The host remembers a refusal as a notice in the evidence store. The notice covers the task, revision, change, base and the commit at `HEAD`, so it cannot count for any other case. It survives a restart. It is no approval, and only a person can press the decision that follows.

The Mac app and the browser say this before the person approves. The confirmation always names the commit that the branch starts from. When the repository row shows another commit, a warning above the details names both commits. It says that the branch needs two approvals, and that no approval creates it while the current branch lacks its commit. After `base_unconfirmed` it says instead that the last approval created no branch and that this one can. If the row changes while the confirmation is open, the confirmation closes and the person reviews the decision again.

The new branch can conflict with what the person committed since. Studio does not look for conflicts. To see them, merge or rebase the branch yourself with Git.

| Code | Shown to the person |
|---|---|
| `head_moved` | Your repository moved to another commit before this work started. Send it again to use the original commit, or start new work from the current one. |
| `base_unconfirmed` | Your repository moved on, so no branch was created yet. Create it again to use the original commit, or start new work from the current one. |
| `base_diverged` | Your current branch does not contain the commit that this work starts from. Switch to a branch that contains it and create the branch again, or start new work. |

## What still stops work

These checks run for the base and the repository before each step, also after the person was told that it moved.

- The Git config or attributes ask for something that Studio refuses. This is checked when the checkout is made, again right before the prompt leaves, when the change is sealed and before the branch.
- The private checkout was replaced, damaged or edited after the review.
- The repository row is not ready. Then no new attempt starts, also no follow-up.
- The permission changed, or the base is no longer in the repository.

## Repositories that Studio refuses

Studio never follows a symbolic link, enters a submodule, runs a content filter or downloads what a partial clone lacks. The repository row says which feature it is and what the person can do.

| Feature | Way around it |
|---|---|
| Submodules | Clone the project to change on its own |
| Tracked symbolic links | Replace them with ordinary files in a commit |
| Content filters such as Git LFS | Use a repository without them |
| Partial clone | Make a full clone without `--filter` |
| Sparse checkout, separate work folder or worktree settings, bare setting, links in `.git` | `git clone --no-local OLD NEW` |
| Linked worktree | Use the main folder of the repository |
| No commit yet | Make the first commit |

A commit that adds such a feature closes the repository for new work. An attempt that already has its checkout still finishes, because its base does not have the feature.

## Try it

Use a repository that you can change freely.

1. Start a task that takes a while. Wait a few seconds, so that the agent has its checkout. If you commit too early, the task says so and you can send it again.
2. In a terminal, stage something and run `git commit -m "Mine"`.
3. The task goes on. Once it is in review, its note names the original commit, and **Changes** shows nothing of yours.
4. Choose **Create branch…** and then **Review decision…**. The confirmation names the original commit and yours. Confirm. Studio creates nothing and says that the repository moved on.
5. Create it again and confirm. Check that `git rev-parse BRANCH^` prints the original commit, and that `git status` and `git log` of your branch are as you left them.
6. To see the other case, start another task, wait for its review and run `git commit --amend -m "Rewritten"`. The branch now stays closed. `git reset --soft ORIGINAL` opens it again, and keeps your files and your index.

## Rules for clients

- Compare `plan.base` with `base` of the repository row to say that a repository moved on. Do not disable **Create branch** for it, because the host decides.
- Name `plan.base` in the confirmation as the commit that the branch starts from. The row can be out of date, so call its commit the one where Studio last saw the repository and not the current one.
- Never say that an approval creates nothing. A crash or another problem can hide an earlier refusal from the person, and the next approval then creates the branch. Name a refusal only while `problem` is `base_unconfirmed`.
- After `base_unconfirmed`, let the person ask again. Never propose or press again by yourself.
- Do not change the base of a draft or a task in silence.
- Let an agent see `plan_mismatch` as it is. An agent cannot continue a task from an earlier commit, and a person can.

## Limits

- When the host dies after it has recorded the notice and before it has reported the refusal, the next approval counts as the second one. Only the person can give it, and the confirmation says that it can create the branch.
- `HEAD` can still move in the moment after the last comparison. The branch then starts behind it, as if the person had committed right afterwards.
- A branch without commits counts as one that does not contain the base.
- A shallow clone ends its history early. If the base lies beyond that point, it counts as not contained.

The rules live in `host/src/git.ts`, `host/src/enact.ts` and `host/src/catalog.ts`. `host/test/base.test.ts` runs them on a real dirty checkout. The words of the confirmation are in `crates/ui/src/review.rs` and `web/diff.mjs`, and `web/test/branch-start.test.ts` fails when they differ.
