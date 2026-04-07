import "dotenv/config";

import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { chromium } from "playwright";

import {
  createOpenAIClient,
  generatePersona,
  generateSummary,
  generateUxObservations,
  generateUxReflection,
} from "./persona";
import { TestReporter } from "./reporter";
import {
  registerNewAccount,
  runAiCoachScenario,
  runChecklistScenario,
  runDashboardScenario,
  runEducationalProgramScenario,
  runProblemFinderScenario,
  runSelfTestScenario,
} from "./scenarios";
import type { ProgramRecommendation } from "./types";

async function ensureDirectories(agentRoot: string): Promise<{
  screenshotsDir: string;
  reportsDir: string;
}> {
  const screenshotsDir = path.join(agentRoot, "screenshots");
  const reportsDir = path.join(agentRoot, "reports");

  await mkdir(screenshotsDir, { recursive: true });
  await mkdir(reportsDir, { recursive: true });

  return { screenshotsDir, reportsDir };
}

async function writeFailureMarker(reportsDir: string, message: string): Promise<string> {
  const filePath = path.join(
    reportsDir,
    `registration-failure-${new Date().toISOString().replace(/[:.]/g, "-")}.log`
  );
  await writeFile(filePath, `${message}\n`, "utf8");
  return filePath;
}

async function main(): Promise<void> {
  const startTime = Date.now();
  const baseUrl = process.env.TEST_BASE_URL || "https://www.foraldrakorkortet.com";
  const agentRoot = path.resolve(__dirname);
  const { screenshotsDir, reportsDir } = await ensureDirectories(agentRoot);
  const openai = createOpenAIClient();
  const persona = await generatePersona(openai);
  const reporter = new TestReporter(persona);

  reporter.info(`Generated persona ${persona.name}`, undefined, persona);
  if (openai) {
    reporter.info("OpenAI mode enabled for persona and decisions.");
  } else {
    reporter.warn("OPENAI_API_KEY missing; running in local fallback mode.");
  }

  const browser = await chromium.launch({
    headless: process.env.HEADLESS !== "false",
  });

  const context = await browser.newContext(
    persona.device === "mobile"
      ? {
          viewport: { width: 390, height: 844 },
          isMobile: true,
          hasTouch: true,
        }
      : {
          viewport: { width: 1280, height: 800 },
        }
  );

  const page = await context.newPage();

  const env = {
    page,
    openai,
    persona,
    reporter,
    directories: {
      screenshots: screenshotsDir,
      reports: reportsDir,
    },
    baseUrl,
  };

  let recommendation: ProgramRecommendation | undefined;

  try {
    await registerNewAccount(env);
    reporter.info("Registration and onboarding completed", "Registration");
  } catch (error) {
    const screenshotPath = path.join(
      screenshotsDir,
      `registration-failure-${Date.now()}.png`
    );
    await page.screenshot({ path: screenshotPath, fullPage: true }).catch(() => null);

    const message = `Registration failed: ${
      error instanceof Error ? error.message : String(error)
    }. Screenshot: ${screenshotPath}`;
    reporter.error(message, "Registration");
    await writeFailureMarker(reportsDir, message);
    await browser.close();
    process.exitCode = 1;
    return;
  }

  const scenarioRuns = [
    runProblemFinderScenario,
    runSelfTestScenario,
  ] as const;

  for (const runScenario of scenarioRuns) {
    const runResult = await runScenario(env);
    reporter.addResult(runResult.result);

    if (runResult.result.status === "fail") {
      reporter.addBug(`${runResult.result.scenario}: ${runResult.result.notes}`);
    }

    if (runResult.recommendedProgram) {
      recommendation = runResult.recommendedProgram;
    }
  }

  const educationalProgramResult = await runEducationalProgramScenario(env, recommendation);
  reporter.addResult(educationalProgramResult.result);
  if (educationalProgramResult.result.status === "fail") {
    reporter.addBug(
      `${educationalProgramResult.result.scenario}: ${educationalProgramResult.result.notes}`
    );
  }

  const remainingRuns = [runAiCoachScenario, runDashboardScenario, runChecklistScenario] as const;
  for (const runScenario of remainingRuns) {
    const runResult = await runScenario(env);
    reporter.addResult(runResult.result);

    if (runResult.result.status === "fail") {
      reporter.addBug(`${runResult.result.scenario}: ${runResult.result.notes}`);
    }
  }

  const executionLog = reporter.renderExecutionLog();
  const [uxObservations, summary, uxReflection] = await Promise.all([
    generateUxObservations({
      openai,
      persona,
      executionLog,
    }),
    generateSummary({
      openai,
      persona,
      executionLog,
    }),
    generateUxReflection({
      openai,
      persona,
      executionLog,
    }),
  ]);

  const durationSeconds = Math.round((Date.now() - startTime) / 1000);
  const { filePath } = await reporter.saveReport({
    reportsDir,
    durationSeconds,
    uxObservations,
    summary,
    uxReflection,
  });

  reporter.info(`Saved report to ${filePath}`);

  await context.close();
  await browser.close();
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
