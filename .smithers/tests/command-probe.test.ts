import { expect, test } from "bun:test";
import { CommandProbe, commandProbeOutputSchema } from "../components/CommandProbe";

test("CommandProbe builds a task with the requested command as data", () => {
  const command = "git --version";
  const task = CommandProbe({ id: "check-git", command });
  expect(task).toMatchObject({
    props: {
      id: "check-git",
      output: commandProbeOutputSchema,
      children: { command, available: true },
    },
  });
});

test("probe results require a boolean and preserve extra fields", () => {
  const result = { command: "git", available: false, reason: "missing" };
  expect(commandProbeOutputSchema.parse(result)).toEqual(result);
  expect(commandProbeOutputSchema.safeParse({ ...result, available: "false" }).success).toBe(false);
});
