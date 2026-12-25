/** Three pages rendered on the server by the real components: a run report, a conversation, and one of many families. */
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Source, Sources, SourcesContent, SourcesTrigger } from "@port4439/ui/agentic/Sources";
import { ChangeSummary } from "@port4439/ui/artifacts/ChangeSummary";
import { TestResults, TestResultsProgress } from "@port4439/ui/artifacts/TestResults";
import { Breadcrumbs } from "@port4439/ui/breadcrumbs";
import { Calendar } from "@port4439/ui/calendar/Calendar";
import { ChatMessage } from "@port4439/ui/chat/ChatMessage";
import { ChatTranscript } from "@port4439/ui/chat/ChatTranscript";
import { presentationComponents as ui } from "@port4439/ui/presentation/components";
import { PlanTree } from "@port4439/ui/workbench/PlanTree";
import { generatedViews } from "./views.tsx";

const {
  Alert, AlertDescription, AlertTitle, Badge, Button, Card, CardContent, CardHeader, CardTitle, KpiStat, StatusPill,
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} = ui;

const states = ["succeeded", "running", "failed", "waiting_approval", "cancelled", "cached"] as const;
const noon = Date.UTC(2026, 6, 27, 12);

const Report = ({ rows }: { rows: number }) => (
  <main>
    <Breadcrumbs items={[{ label: "Runs", href: "#runs" }, { label: "Nightly" }]} />
    <h1>Nightly run</h1>
    <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 10 }}>
      <KpiStat label="Tasks" value={String(rows)} /><KpiStat label="Passed" value="83%" /><KpiStat label="Wall time" value="42m" />
    </div>
    <Alert variant="destructive"><AlertTitle>One task failed</AlertTitle><AlertDescription>The upload step ran out of memory.</AlertDescription></Alert>
    <Card><CardHeader><CardTitle>Tasks</CardTitle></CardHeader><CardContent><Table>
      <TableHeader><TableRow><TableHead>Task</TableHead><TableHead>State</TableHead><TableHead>Attempt</TableHead><TableHead>Action</TableHead></TableRow></TableHeader>
      <TableBody>{Array.from({ length: rows }, (_, row) => (
        <TableRow key={row}><TableCell>step-{row + 1}</TableCell><TableCell><StatusPill status={states[row % states.length]!} /></TableCell>
          <TableCell><Badge variant="muted">{(row % 3) + 1}</Badge></TableCell><TableCell><Button size="sm" variant="outline">Open</Button></TableCell></TableRow>
      ))}</TableBody></Table></CardContent></Card>
  </main>
);

const Conversation = ({ messages }: { messages: number }) => (
  <main style={{ display: "flex", flexDirection: "column", height: "100vh" }}><ChatTranscript>{Array.from({ length: messages }, (_, index) => (
    <ChatMessage key={index} role={index % 2 === 0 ? "user" : "assistant"} actions={<Button variant="ghost" size="sm">Copy</Button>}
      meta={index % 6 === 0 ? <Badge variant="muted">Queued</Badge> : undefined}>
      {index % 2 === 0 ? "Why did the last import skip a file?" : "The second file had no header row, so the reader stopped. I added a check and ran it again: all four files loaded."}
    </ChatMessage>
  ))}</ChatTranscript></main>
);

const Families = () => (
  <main>
    <Calendar events={[{ id: "a", title: "Review", start: noon, end: noon + 3_600_000, href: "#a" }]} now={noon} view="week" />
    <TestResults suites={[{ id: "api", name: "api", tests: [{ id: "ok", name: "responds", status: "passed" }, { id: "todo", name: "retries", status: "todo" }] }]}><TestResultsProgress /></TestResults>
    <Sources defaultOpen><SourcesTrigger count={2} /><SourcesContent><Source title="Notes" /><Source title="Log" /></SourcesContent></Sources>
    <ChangeSummary additions={12} deletions={4} filesChanged={3} compact />
    <PlanTree onSelect={() => {}} nodes={[{ id: "a", title: "Qualification", milestone: "Release", status: "done", depth: 0, sources: ["docs/check.md"] }]} />
    {generatedViews.map(([name, html]) => <section key={name} dangerouslySetInnerHTML={{ __html: html }} />)}
  </main>
);

const render = (page: ReactElement) => renderToStaticMarkup(page);

/** The pages by name, as body HTML without any style element. */
export const pages: Readonly<Record<string, string>> = {
  report: render(<Report rows={300} />),
  short: render(<Report rows={12} />),
  conversation: render(<Conversation messages={60} />),
  families: render(<Families />),
};

export { generatedViews };
export { exactSheet, fullSheet, presentationSheet, reportSheet } from "./sheets.ts";
export { styleHash } from "../src/exact.ts";
