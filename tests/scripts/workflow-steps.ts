import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { expect } from "vitest";

/** The text of a workflow file below .github/workflows. */
export function readWorkflow(file: string): string {
  return readFileSync(new URL(`../../.github/workflows/${file}`, import.meta.url), "utf8");
}

export type WorkflowJob = { readonly job: string; readonly steps: readonly string[] };

export function workflowJob(file: string, jobName: string): WorkflowJob {
  const job = readWorkflow(file)
    .split(/^  (?=[\w-]+:)/m)
    .find((section) => section.startsWith(`${jobName}:\n`));
  expect(job, `${file} has no job ${jobName}`).toBeDefined();
  const steps = job
    ?.split(/^    steps:\s*$/m)[1]
    ?.split(/^      - /m)
    .slice(1);
  expect(steps?.length).toBeGreaterThan(0);
  return { job: job ?? "", steps: steps ?? [] };
}

export function stepNamed(steps: readonly string[], name: string): string {
  const step = steps.find((candidate) => candidate.startsWith(`name: ${name}\n`));
  expect(step, `no step named ${name}`).toBeDefined();
  return step ?? "";
}

/** Run the shell script of a step with bash, as the runner does. */
export function runStep(
  step: string,
  options: { cwd?: string; env: Record<string, string | undefined> },
): { status: number | null; stdout: string; stderr: string } {
  const script = step.match(/^        run: \|\n((?: {10}.*\n|\n)+)/m)?.[1]?.replace(/^ {10}/gm, "");
  expect(script).toBeDefined();
  const { status, stdout, stderr } = spawnSync("bash", ["-c", script ?? ""], {
    encoding: "utf8",
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    env: { ...process.env, ...options.env },
  });
  return { status, stdout, stderr };
}
