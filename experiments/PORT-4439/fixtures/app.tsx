/** A client-rendered page the way the package's guide writes one. `?rows=` sets its size; `?styles=host` leaves the sheet to the host's HTML. */
import { createRoot } from "react-dom/client";
import { presentationComponents as ui } from "@port4439/ui/presentation/components";
import { SmithersUiStyles } from "@port4439/ui/styles";

const { Badge, Button, Card, CardContent, CardHeader, CardTitle, StatusPill } = ui;
const query = new URLSearchParams(location.search);
const rows = Number(query.get("rows") ?? 1);

const App = () => (
  <>
    {query.get("styles") === "host" ? null : <SmithersUiStyles withTheme />}
    {Array.from({ length: rows }, (_, row) => (
      <Card key={row}><CardHeader><CardTitle>Run {row}</CardTitle><StatusPill status="running" /></CardHeader>
        <CardContent><Badge variant="muted">nightly</Badge> <Button>Launch</Button></CardContent></Card>
    ))}
  </>
);

const root = createRoot(document.getElementById("app")!);
Object.assign(window, {
  mount: () => new Promise<number>((resolve) => {
    const start = performance.now();
    root.render(<App />);
    const wait = () => document.querySelector("button") === null
      ? requestAnimationFrame(wait)
      : requestAnimationFrame(() => setTimeout(() => resolve(performance.now() - start)));
    requestAnimationFrame(wait);
  }),
});
