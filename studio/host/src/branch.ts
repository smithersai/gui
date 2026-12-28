/**
 * The one local branch that a task revision may create.
 *
 *   smithers/make-slugs-unique-1f0c2a9b-r1
 *            words of the request, start of the task id, revision
 *
 * The words help a person find the branch. The tail ties the name to its task and revision, so a
 * launch can never name the branch of another task. Two tasks that still meet in one name are safe:
 * Apply creates a branch only when it is absent and otherwise reports a conflict.
 */
const PREFIX = "smithers/"
const WORDS_LENGTH = 40
const NAME = /^smithers\/[a-z0-9]+(?:-[a-z0-9]+)*$/
const NAME_LENGTH = 120

const tailOf = (task: string, revision: number): string => `${task.split("-", 1)[0]}-r${revision}`

/** Names the branch for the request `text`. */
export function taskBranch(task: string, revision: number, text: string): string {
  const plain = text.normalize("NFKD").replace(/[\p{M}'’]/gu, "").toLowerCase()
  let words = ""
  for (const [word] of plain.matchAll(/[a-z0-9]+/g)) {
    if (words.length + word.length >= WORDS_LENGTH) break
    words += `${word}-`
  }
  return `${PREFIX}${words}${tailOf(task, revision)}`
}

/** Tells whether `branch` may belong to this revision. Some task ids are valid and cannot name a branch. */
export function ownsBranch(branch: string, task: string, revision: number): boolean {
  if (!Number.isSafeInteger(revision) || revision < 0 || branch.length > NAME_LENGTH || !NAME.test(branch)) return false
  const tail = tailOf(task, revision)
  return branch === `${PREFIX}${tail}` || branch.endsWith(`-${tail}`)
}
