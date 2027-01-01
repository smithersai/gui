/** Eight generated views, written with the component subset a generated view may import, rendered as the realm renders them. */
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { presentationComponents as ui } from "@port4439/ui/presentation/components";

const {
  Alert, AlertDescription, AlertTitle, Badge, Button, Card, CardAction, CardContent, CardDescription, CardFooter,
  CardHeader, CardTitle, EmptyState, Eyebrow, Field, Input, KpiStat, Label, Progress, SectionHeader, Separator,
  StatusPill, Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow, Textarea,
} = ui;

const builds = [
  ["api", "succeeded", "2m 11s"], ["web", "running", "0m 48s"], ["worker", "failed", "1m 05s"],
  ["docs", "waiting_approval", "0m 09s"], ["mobile", "cancelled", "3m 40s"], ["cli", "cached", "0m 01s"],
] as const;

const views: Record<string, () => ReactElement> = {
  builds: () => (
    <Card>
      <CardHeader><CardTitle>Nightly builds</CardTitle><CardDescription>Six packages, one still running</CardDescription>
        <CardAction><Button size="sm" variant="outline" data-event="refresh">Refresh</Button></CardAction></CardHeader>
      <CardContent><Table><TableCaption>Started 02:00 UTC</TableCaption>
        <TableHeader><TableRow><TableHead>Package</TableHead><TableHead>State</TableHead><TableHead>Time</TableHead></TableRow></TableHeader>
        <TableBody>{builds.map(([name, status, time]) => (
          <TableRow key={name}><TableCell>{name}</TableCell><TableCell><StatusPill status={status} /></TableCell><TableCell>{time}</TableCell></TableRow>
        ))}</TableBody></Table></CardContent>
    </Card>
  ),
  numbers: () => (
    <section><SectionHeader>This week</SectionHeader>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 10 }}>
        <KpiStat label="Runs" value="1,284" /><KpiStat label="Passed" value="97.2%" /><KpiStat label="Median time" value="1m 32s" />
      </div></section>
  ),
  feedback: () => (
    <Card><CardHeader><CardTitle>How did the import go?</CardTitle></CardHeader>
      <CardContent><form data-event="send">
        <Field><Label htmlFor="who">Name</Label><Input id="who" name="who" placeholder="Ada" /></Field>
        <Field><Label htmlFor="what">What happened</Label><Textarea id="what" name="what" rows={4} placeholder="The second file was skipped" /></Field>
        <Button type="submit" variant="solid">Send</Button></form></CardContent></Card>
  ),
  warning: () => (
    <section><Alert variant="destructive"><AlertTitle>The disk is almost full</AlertTitle>
      <AlertDescription>Two caches hold 41 GB between them.</AlertDescription></Alert><Separator />
      <Button variant="destructive" data-event="clear">Clear caches</Button> <Button variant="ghost" data-event="later">Later</Button></section>
  ),
  progress: () => (
    <Card><CardHeader><CardTitle>Copying photos</CardTitle><Badge variant="muted">3 of 4</Badge></CardHeader>
      <CardContent>{[100, 100, 64, 0].map((value, index) => <Progress key={index} value={value} aria-label={`Folder ${index + 1}`} />)}</CardContent>
      <CardFooter><Button variant="secondary" data-event="pause">Pause</Button></CardFooter></Card>
  ),
  empty: () => <EmptyState title="Nothing to review" description="New changes show up here as soon as they are pushed." />,
  seats: () => (
    <section><Eyebrow>Hall B</Eyebrow><div role="group" aria-label="Seats" style={{ display: "grid", gridTemplateColumns: "repeat(8, 36px)", gap: 6 }}>
      {Array.from({ length: 32 }, (_, seat) => <Button key={seat} size="icon" variant={seat % 5 === 0 ? "solid" : "outline"} disabled={seat % 7 === 3} data-event={`seat:${seat}`}>{seat + 1}</Button>)}
    </div></section>
  ),
  mixed: () => (
    <Card><CardHeader><CardTitle>Release 2.4</CardTitle><StatusPill status="waiting_approval" /></CardHeader>
      <CardContent><p>Fourteen changes, two need a second look.</p><Separator />
        <Alert><AlertTitle>One check is slow</AlertTitle><AlertDescription>It has run for nine minutes.</AlertDescription></Alert></CardContent>
      <CardFooter><Button data-event="approve">Approve</Button><Button variant="link" data-event="notes">Notes</Button></CardFooter></Card>
  ),
};

/** Each view's name and the HTML the frame receives. */
export const generatedViews: ReadonlyArray<readonly [string, string]> = Object.entries(views).map(([name, view]) => [name, renderToStaticMarkup(view())]);
