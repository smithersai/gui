import { Button, EmptyState } from "@smthrs/ui"
import { useLiveQuery } from "@tanstack/react-db"
import { ChangedFiles } from "../../pulls/components/ChangedFiles"
import { CommitList } from "../../pulls/components/CommitList"
import { usePulls } from "../../pulls/components/PullsContext"
import { COMPARE, compareOf, type CompareView } from "../publishView"
import { useBranch } from "./BranchContext"
import "./publish.css"

// Compare (`?compare`, docs/features/branch-publish.md#the-branch-page): what the published branch's head adds to the
// base it was published from: its commits, then each file's diff, as a pull request's Commits and Files show them.
export function BranchCompare() {
  const { publishing } = useBranch()
  const { data: publication } = useLiveQuery(publishing.queries.publication)
  const { data: comparisons } = useLiveQuery(publishing.queries.comparisons)
  // How a file's diff shows is the pull requests' own, so a branch's Compare and a pull request's Files agree.
  const pulls = usePulls()
  const { data: shown } = useLiveQuery(pulls.queries.view)
  return (
    <BranchCompareContent
      view={compareOf(publication, comparisons)}
      hideWhitespace={shown?.hideWhitespace === true}
      onHideWhitespace={pulls.actions.hideWhitespace}
    />
  )
}

/** The comparison's receipts rendered with its partial lists. */
export function BranchCompareContent({ view, hideWhitespace, onHideWhitespace }: {
  readonly view: CompareView
  readonly hideWhitespace: boolean
  readonly onHideWhitespace: (hidden: boolean) => void
}) {
  return (
    <section className="branch-compare" aria-label={COMPARE}>
      {view.kind === "loading"
        ? null
        : view.kind === "ready"
        ? (
          <>
            {view.truncated || view.commitsTruncated ? (
              <div role="status">
                <span>Incomplete comparison</span>{" "}
                <Button asChild variant="outline">
                  <a href={view.githubUrl} target="_blank" rel="noopener noreferrer">View on GitHub ↗</a>
                </Button>
              </div>
            ) : null}
            <CommitList commits={view.commits} />
            <ChangedFiles files={view.files} hideWhitespace={hideWhitespace} onHideWhitespace={onHideWhitespace} />
          </>
        )
        : <EmptyState title={view.title} />}
    </section>
  )
}
