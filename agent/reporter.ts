import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import type { ExecutionLogEntry, Persona, ScenarioResult, TestReport } from "./types";

function sanitizeFileComponent(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[^\w-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .toLowerCase();
}

export class TestReporter {
  private readonly createdAt = new Date();
  private readonly results: ScenarioResult[] = [];
  private readonly logs: ExecutionLogEntry[] = [];
  private readonly bugs = new Set<string>();
  private readonly paywalls = new Set<string>();

  constructor(private readonly persona: Persona) {}

  info(message: string, scenario?: string, data?: unknown): void {
    this.log("info", message, scenario, data);
  }

  warn(message: string, scenario?: string, data?: unknown): void {
    this.log("warn", message, scenario, data);
  }

  error(message: string, scenario?: string, data?: unknown): void {
    this.log("error", message, scenario, data);
  }

  addBug(bug: string): void {
    this.bugs.add(bug);
    this.warn(bug);
  }

  addPaywall(note: string): void {
    this.paywalls.add(note);
    this.info(note);
  }

  addResult(result: ScenarioResult): void {
    this.results.push(result);
  }

  getResults(): ScenarioResult[] {
    return [...this.results];
  }

  getLogEntries(): ExecutionLogEntry[] {
    return [...this.logs];
  }

  renderExecutionLog(): string {
    const eventLines = this.logs.map((entry) => {
      const scenarioPrefix = entry.scenario ? ` [${entry.scenario}]` : "";
      const dataSuffix = entry.data ? ` | data=${JSON.stringify(entry.data)}` : "";

      return `${entry.timestamp} ${entry.level.toUpperCase()}${scenarioPrefix}: ${entry.message}${dataSuffix}`;
    });

    const resultLines = this.results.map(
      (result) =>
        `RESULT ${result.scenario}: status=${result.status}, duration_ms=${result.duration_ms}, notes=${result.notes}, screenshot=${result.screenshot_path || "none"}`
    );

    return [...eventLines, ...resultLines].join("\n");
  }

  async saveReport(params: {
    reportsDir: string;
    durationSeconds: number;
    uxObservations: string[];
    summary: string;
    uxReflection: string;
  }): Promise<{ filePath: string; report: TestReport }> {
    await mkdir(params.reportsDir, { recursive: true });

    const timestamp = this.createdAt.toISOString();
    const filename = `test-report-${timestamp
      .replace(/[:.]/g, "-")
      .replace("T", "_")
      .replace("Z", "")}-${sanitizeFileComponent(this.persona.name)}.json`;
    const filePath = path.join(params.reportsDir, filename);

    const report: TestReport = {
      persona: this.persona,
      timestamp,
      duration_seconds: params.durationSeconds,
      results: this.getResults(),
      ux_observations: params.uxObservations,
      bugs_found: [...this.bugs],
      paywall_hits: [...this.paywalls],
      summary: params.summary,
      ux_reflection: params.uxReflection,
    };

    await writeFile(filePath, `${JSON.stringify(report, null, 2)}\n`, "utf8");

    return { filePath, report };
  }

  private log(
    level: ExecutionLogEntry["level"],
    message: string,
    scenario?: string,
    data?: unknown
  ): void {
    const entry: ExecutionLogEntry = {
      timestamp: new Date().toISOString(),
      level,
      scenario,
      message,
      data,
    };

    this.logs.push(entry);

    const scenarioPrefix = scenario ? ` [${scenario}]` : "";
    console.log(`${entry.timestamp} ${level.toUpperCase()}${scenarioPrefix}: ${message}`);
  }
}
