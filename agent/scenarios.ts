import { mkdir } from "node:fs/promises";
import path from "node:path";

import type OpenAI from "openai";
import type { Locator, Page } from "playwright";

import {
  chooseBestItem,
  chooseBestOption,
  generateCoachQuestions,
  generateFreeTextAnswer,
} from "./persona";
import { TestReporter } from "./reporter";
import type { Persona, ProgramRecommendation, ScenarioResult, ScenarioStatus } from "./types";

interface ScenarioEnvironment {
  page: Page;
  openai: OpenAI | null;
  persona: Persona;
  reporter: TestReporter;
  directories: {
    screenshots: string;
    reports: string;
  };
  baseUrl: string;
}

interface ScenarioRunResult {
  result: ScenarioResult;
  recommendedProgram?: ProgramRecommendation;
}

const NAVIGATION_TIMEOUT_MS = 30_000;
const PERFORMANCE_THRESHOLD_MS = 10_000;

function randomInt(min: number, max: number): number {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function normalize(text: string): string {
  return text
    .normalize("NFKD")
    .replace(/[^\w\s-]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function sanitizeFileComponent(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[^\w-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .toLowerCase();
}

function absoluteUrl(baseUrl: string, route: string): string {
  return new URL(route, `${baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`}`).toString();
}

async function humanPause(minMs = 500, maxMs = 2000): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, randomInt(minMs, maxMs)));
}

async function isVisible(locator: Locator): Promise<boolean> {
  try {
    return await locator.first().isVisible();
  } catch {
    return false;
  }
}

async function firstVisible(locators: Locator[]): Promise<Locator | null> {
  for (const locator of locators) {
    if (await isVisible(locator)) {
      return locator.first();
    }
  }

  return null;
}

async function clickHuman(locator: Locator, persona: Persona): Promise<void> {
  await humanPause();
  if (persona.device === "mobile") {
    await locator.tap({ timeout: 10_000 });
  } else {
    await locator.click({ timeout: 10_000 });
  }
  await humanPause();
}

async function typeHuman(locator: Locator, value: string): Promise<void> {
  await locator.click({ timeout: 10_000 });
  await locator.fill("");
  await humanPause(300, 700);
  await locator.type(value, { delay: randomInt(45, 110) });
  await humanPause();
}

async function getVisibleTexts(page: Page, selector: string): Promise<string[]> {
  return page.locator(selector).evaluateAll((elements) =>
    elements
      .map((element) => {
        const htmlElement = element as HTMLElement;
        const style = window.getComputedStyle(htmlElement);
        const text = htmlElement.innerText?.replace(/\s+/g, " ").trim();

        if (!text || style.visibility === "hidden" || style.display === "none") {
          return "";
        }

        if (htmlElement.offsetWidth === 0 && htmlElement.offsetHeight === 0) {
          return "";
        }

        return text;
      })
      .filter(Boolean)
      .slice(0, 40)
  );
}

async function getBodyText(page: Page): Promise<string> {
  try {
    return (await page.locator("body").innerText()).replace(/\s+/g, " ").trim();
  } catch {
    return "";
  }
}

async function gotoWithMetrics(
  env: ScenarioEnvironment,
  routeOrUrl: string,
  label: string,
  scenario?: string
): Promise<void> {
  const url = routeOrUrl.startsWith("http") ? routeOrUrl : absoluteUrl(env.baseUrl, routeOrUrl);
  const startedAt = Date.now();

  await env.page.goto(url, {
    waitUntil: "domcontentloaded",
    timeout: NAVIGATION_TIMEOUT_MS,
  });

  await env.page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => null);

  const duration = Date.now() - startedAt;
  env.reporter.info(`Loaded ${label}`, scenario, { url, duration });

  if (duration > PERFORMANCE_THRESHOLD_MS) {
    env.reporter.addBug(`Performance issue: ${label} took ${duration} ms to load.`);
  }
}

async function captureScreenshot(
  env: ScenarioEnvironment,
  scenario: string,
  suffix: string
): Promise<string> {
  await mkdir(env.directories.screenshots, { recursive: true });

  const filePath = path.join(
    env.directories.screenshots,
    `${Date.now()}-${sanitizeFileComponent(scenario)}-${sanitizeFileComponent(suffix)}.png`
  );

  await env.page.screenshot({ path: filePath, fullPage: true });
  return filePath;
}

function buildResult(
  scenario: string,
  status: ScenarioStatus,
  notes: string,
  durationMs: number,
  screenshotPath = ""
): ScenarioResult {
  return {
    scenario,
    status,
    notes,
    screenshot_path: screenshotPath,
    duration_ms: durationMs,
  };
}

async function clickByTextPatterns(
  env: ScenarioEnvironment,
  patterns: RegExp[]
): Promise<boolean> {
  const locators: Locator[] = [];
  for (const pattern of patterns) {
    locators.push(
      env.page.getByRole("button", { name: pattern }),
      env.page.getByRole("link", { name: pattern }),
      env.page.getByText(pattern)
    );
  }

  const locator = await firstVisible(locators);
  if (!locator) {
    return false;
  }

  await clickHuman(locator, env.persona);
  return true;
}

async function fillField(
  page: Page,
  patterns: string[],
  value: string
): Promise<boolean> {
  const locators: Locator[] = [];

  for (const pattern of patterns) {
    const labelPattern = new RegExp(pattern, "i");
    locators.push(
      page.getByLabel(labelPattern),
      page.getByPlaceholder(labelPattern),
      page.locator(`input[name*="${pattern}"]`),
      page.locator(`input[id*="${pattern}"]`),
      page.locator(`textarea[name*="${pattern}"]`),
      page.locator(`textarea[id*="${pattern}"]`)
    );
  }

  const locator = await firstVisible(locators);
  if (!locator) {
    return false;
  }

  await typeHuman(locator, value);
  return true;
}

async function selectClosestAgeOption(page: Page, targetMonths: number): Promise<boolean> {
  const select = page.locator("select").first();
  if (!(await isVisible(select))) {
    return false;
  }

  const options = await select.locator("option").allTextContents();
  if (options.length === 0) {
    return false;
  }

  const targetYears = Math.max(0, Math.round(targetMonths / 12));
  const scored = options.map((optionText, index) => {
    const numbers = optionText.match(/\d+/g)?.map(Number) ?? [];
    const numericValue = numbers[0] ?? index;
    const score = Math.abs(numericValue - targetMonths) + Math.abs(numericValue - targetYears) / 10;

    return {
      optionText,
      score,
    };
  });

  scored.sort((a, b) => a.score - b.score);
  await select.selectOption({ label: scored[0].optionText }).catch(() => null);
  return true;
}

async function getQuestionContext(page: Page): Promise<string> {
  const texts = await getVisibleTexts(page, "h1, h2, h3, legend, label, p");
  return texts.slice(0, 12).join(" | ");
}

async function getChoiceTexts(page: Page): Promise<string[]> {
  const rawChoices = await getVisibleTexts(
    page,
    "button, label, [role='button'], [role='radio'], [role='option'], a"
  );

  const excluded = [
    /nästa/i,
    /fortsätt/i,
    /tillbaka/i,
    /skip/i,
    /hoppa/i,
    /spara/i,
    /stäng/i,
    /logga in/i,
    /logga ut/i,
    /öppna meny/i,
    /dashboard/i,
    /hem/i,
  ];

  return [...new Set(rawChoices)]
    .map((choice) => choice.trim())
    .filter((choice) => choice.length > 1 && choice.length < 120)
    .filter((choice) => !excluded.some((pattern) => pattern.test(choice)));
}

async function clickChoiceByText(
  env: ScenarioEnvironment,
  desiredChoice: string
): Promise<boolean> {
  const exactPattern = new RegExp(`^\\s*${escapeRegExp(desiredChoice)}\\s*$`, "i");
  const relaxedPattern = new RegExp(escapeRegExp(desiredChoice), "i");
  const locators = [
    env.page.getByRole("button", { name: exactPattern }),
    env.page.getByRole("link", { name: exactPattern }),
    env.page.getByText(exactPattern),
    env.page.getByRole("button", { name: relaxedPattern }),
    env.page.getByRole("link", { name: relaxedPattern }),
    env.page.getByText(relaxedPattern),
  ];

  const locator = await firstVisible(locators);
  if (!locator) {
    return false;
  }

  await clickHuman(locator, env.persona);
  return true;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function clickContinue(env: ScenarioEnvironment): Promise<boolean> {
  const locators: Locator[] = [
    env.page.getByRole("button", { name: /nästa/i }),
    env.page.getByRole("button", { name: /fortsätt/i }),
    env.page.getByRole("button", { name: /vidare/i }),
    env.page.getByRole("button", { name: /skicka/i }),
    env.page.getByRole("button", { name: /starta/i }),
    env.page.getByRole("button", { name: /slutför/i }),
    env.page.getByRole("button", { name: /klar/i }),
    env.page.getByRole("button", { name: /fortsätt till/i }),
    env.page.getByRole("button", { name: /starta min resa/i }),
    env.page.getByRole("button", { name: /börja testet/i }),
  ];

  for (const locator of locators) {
    const candidate = locator.first();
    if (!(await isVisible(candidate))) {
      continue;
    }
    if (await candidate.isDisabled().catch(() => false)) {
      continue;
    }
    await clickHuman(candidate, env.persona);
    return true;
  }

  return false;
}

async function detectPaywall(page: Page): Promise<string | null> {
  const bodyText = await getBodyText(page);
  const matches = [
    /premium/i,
    /uppgradera/i,
    /bli medlem/i,
    /gratis provperiod/i,
    /daglig gräns/i,
    /du har nått/i,
    /lås upp/i,
    /endast för medlemmar/i,
  ];

  const match = matches.find((pattern) => pattern.test(bodyText));
  return match ? bodyText.slice(0, 320) : null;
}

async function waitForPotentialResponse(page: Page): Promise<void> {
  await page.waitForTimeout(randomInt(1_500, 3_000));
  await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => null);
}

async function visibleTextarea(page: Page): Promise<Locator | null> {
  return firstVisible([
    page.locator("textarea"),
    page.getByRole("textbox"),
    page.locator("input[type='text']"),
  ]);
}

function mapAgeButtonPatterns(targetMonths: number): RegExp[] {
  if (targetMonths < 6) {
    return [/0–6 månader|0-6 månader/i];
  }
  if (targetMonths < 12) {
    return [/6–12 månader|6-12 månader/i];
  }
  if (targetMonths < 24) {
    return [/1–2 år|1-2 år/i];
  }
  if (targetMonths < 36) {
    return [/2–3 år|2-3 år/i];
  }
  if (targetMonths < 48) {
    return [/3–4 år|3-4 år/i, /3–5 år|3-5 år/i];
  }
  if (targetMonths < 60) {
    return [/4–5 år|4-5 år/i, /3–5 år|3-5 år/i];
  }
  return [/3–5 år|3-5 år/i, /4–5 år|4-5 år/i];
}

async function selectChildAgeButton(env: ScenarioEnvironment): Promise<boolean> {
  const patterns = mapAgeButtonPatterns(env.persona.child_age_months);
  return clickByTextPatterns(env, patterns);
}

async function startProblemFinderIfNeeded(env: ScenarioEnvironment, scenario: string): Promise<void> {
  const bodyText = await getBodyText(env.page);
  if (/fråga 1 av|del 1|textarea/i.test(bodyText) || (await env.page.locator("textarea").count()) > 0) {
    return;
  }

  await clickByTextPatterns(env, [/starta testet/i, /börja testet/i, /starta uppväxttestet/i]).catch(
    () => null
  );
  await waitForPotentialResponse(env.page);
  env.reporter.info("Started Problem Finder test", scenario);
}

async function answerFreeTextQuestion(
  env: ScenarioEnvironment,
  scenario: string,
  questionPrompt: string
): Promise<boolean> {
  const input = await visibleTextarea(env.page);
  if (!input) {
    return false;
  }

  const answer = await generateFreeTextAnswer({
    openai: env.openai,
    persona: env.persona,
    prompt: questionPrompt,
    instructions:
      "Answer the parenting reflection question in Swedish as this persona. Mention believable lived experience, keep it specific, and sound natural rather than clinical.",
    maxSentences: 4,
  });

  await typeHuman(input, answer);
  env.reporter.info(`Submitted free-text answer: ${answer.slice(0, 180)}`, scenario);
  return true;
}

async function solveProblemFinder(env: ScenarioEnvironment, scenario: string): Promise<number> {
  let answered = 0;

  for (let step = 0; step < 16; step += 1) {
    const bodyText = await getBodyText(env.page);
    if (/rekommend|personliga rekommendationer|dina analyser|resultat/i.test(bodyText)) {
      break;
    }

    const questionPrompt = await getQuestionContext(env.page);
    const answeredFreeText = await answerFreeTextQuestion(env, scenario, questionPrompt);
    if (answeredFreeText) {
      answered += 1;
    } else {
      const selection = await chooseFromVisibleOptions(
        env,
        scenario,
        "Choose the answer a realistic parent would select in the Uppväxttest."
      );
      if (selection && (await clickChoiceByText(env, selection.selectedOption))) {
        answered += 1;
      }
    }

    const continued = await clickContinue(env);
    if (!continued) {
      break;
    }
    await waitForPotentialResponse(env.page);
  }

  return answered;
}

async function openProgramFromDashboardIfNeeded(env: ScenarioEnvironment, scenario: string): Promise<boolean> {
  await gotoWithMetrics(env, "/dashboard", "dashboard", scenario);
  const candidateTexts = await getVisibleTexts(env.page, "button, a, h2, h3, article");
  const programs = candidateTexts.filter((text) => text.includes('"'));
  if (programs.length === 0) {
    return false;
  }

  const choice = await chooseBestItem({
    openai: env.openai,
    persona: env.persona,
    items: programs,
    instructions:
      "Choose the recommended educational program the persona would most likely open first from the dashboard.",
  });

  const clicked = await clickChoiceByText(env, choice.selectedItem);
  if (clicked) {
    await waitForPotentialResponse(env.page);
  }
  return clicked;
}

async function findModuleButtons(page: Page): Promise<string[]> {
  const buttonTexts = await getVisibleTexts(page, "button, a, h2, h3, li");
  return buttonTexts.filter((text) => /^\d+\s/.test(text) || /min$/i.test(text));
}

async function sendCoachMessage(page: Page): Promise<void> {
  const sendButton = await firstVisible([
    page.getByRole("button", { name: /skicka|send|fråga/i }),
    page.locator("button[type='submit']"),
    page.locator("button").filter({ has: page.locator("svg") }),
  ]);

  if (sendButton && !(await sendButton.isDisabled().catch(() => false))) {
    await sendButton.click({ timeout: 10_000 }).catch(() => null);
    return;
  }

  await page.keyboard.press("Enter");
}

async function chooseFromVisibleOptions(
  env: ScenarioEnvironment,
  scenario: string,
  instructions: string
): Promise<{ selectedOption: string; rationale: string } | null> {
  const options = await getChoiceTexts(env.page);
  if (options.length === 0) {
    return null;
  }

  const question = await getQuestionContext(env.page);
  const selection = await chooseBestOption({
    openai: env.openai,
    persona: env.persona,
    question,
    options,
    instructions,
  });

  env.reporter.info(`Selected option "${selection.selectedOption}"`, scenario, {
    rationale: selection.rationale,
  });

  return selection;
}

async function solveQuestionnaire(
  env: ScenarioEnvironment,
  scenario: string,
  instructions: string,
  stopWhen: () => Promise<boolean>
): Promise<number> {
  let answered = 0;

  for (let step = 0; step < 20; step += 1) {
    if (await stopWhen()) {
      break;
    }

    const selection = await chooseFromVisibleOptions(env, scenario, instructions);
    if (selection) {
      const clicked = await clickChoiceByText(env, selection.selectedOption);
      if (clicked) {
        answered += 1;
      }
    }

    if (!(await stopWhen())) {
      const continued = await clickContinue(env);
      if (!selection && !continued) {
        break;
      }
    }

    await humanPause(800, 2_000);
  }

  return answered;
}

async function findProgramTitles(page: Page): Promise<string[]> {
  const headings = await getVisibleTexts(page, "h2, h3, [data-testid*='program'], article");
  return headings
    .map((heading) => heading.trim())
    .filter((heading) => heading.length > 10)
    .filter(
      (heading) =>
        heading.includes('"') ||
        /(utbrott|tålamod|skriker|lyssnar|sömnen|utmattad|uppväxt|rädd|bråkar)/i.test(heading)
    );
}

async function navigateViaMenu(
  env: ScenarioEnvironment,
  scenario: string,
  routes: string[],
  labels: RegExp[]
): Promise<void> {
  for (const route of routes) {
    try {
      await gotoWithMetrics(env, route, `${scenario} route`, scenario);
      return;
    } catch (error) {
      env.reporter.warn(`Route ${route} failed`, scenario, {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const clicked = await clickByTextPatterns(env, labels);
  if (!clicked) {
    throw new Error(`Could not navigate to ${scenario}.`);
  }

  await waitForPotentialResponse(env.page);
}

export async function registerNewAccount(env: ScenarioEnvironment): Promise<void> {
  await gotoWithMetrics(env, "/auth", "auth page", "Registration");

  const switchedToSignup = await clickByTextPatterns(env, [
    /skapa ett/i,
    /skapa konto/i,
    /registrera/i,
    /sign up/i,
  ]);

  if (switchedToSignup) {
    await waitForPotentialResponse(env.page);
  }

  const emailFilled = await fillField(env.page, ["email", "e-post"], env.persona.email);
  const passwordFilled = await fillField(env.page, ["password", "losenord", "lösenord"], env.persona.password);
  const nameFilled = await fillField(env.page, ["name", "namn", "full-name", "full_name"], env.persona.name);

  if (!emailFilled || !passwordFilled) {
    throw new Error("Could not fill the registration form email/password fields.");
  }
  if (!nameFilled) {
    env.reporter.info("No name field in registration form; continuing without it.", "Registration");
  }

  const submitted = await clickByTextPatterns(env, [
    /skapa/i,
    /registrera/i,
    /starta/i,
    /kom igång/i,
    /fortsätt/i,
  ]);

  if (!submitted) {
    throw new Error("Could not submit the registration form.");
  }

  await waitForPotentialResponse(env.page);

  for (let step = 0; step < 8; step += 1) {
    const bodyText = await getBodyText(env.page);

    if (/vad heter du/i.test(bodyText)) {
      await fillField(env.page, ["name", "namn", "ditt namn"], env.persona.name);
    }

    if (/hur gammal är ditt barn/i.test(bodyText)) {
      await selectChildAgeButton(env).catch(() => null);
      await selectClosestAgeOption(env.page, env.persona.child_age_months).catch(() => null);
    }

    if (/vad heter ditt barn/i.test(bodyText)) {
      await fillField(env.page, ["child", "barn", "barnets namn"], env.persona.child_name);
    }

    const options = await getChoiceTexts(env.page);
    if (
      options.length >= 2 &&
      options.length <= 8 &&
      !/hur gammal är ditt barn|vad heter du|vad heter ditt barn/i.test(bodyText)
    ) {
      const selection = await chooseBestOption({
        openai: env.openai,
        persona: env.persona,
        question: bodyText.slice(0, 800),
        options,
        instructions:
          "Choose the onboarding option that best matches the persona's main challenge and personality.",
      });
      await clickChoiceByText(env, selection.selectedOption).catch(() => null);
    }

    const continued = await clickContinue(env);
    if (!continued) {
      break;
    }

    await waitForPotentialResponse(env.page);
  }
}

export async function runProblemFinderScenario(
  env: ScenarioEnvironment
): Promise<ScenarioRunResult> {
  const scenario = "Scenario A — Problem Finder Quiz";
  const startedAt = Date.now();
  let failScreenshot = "";
  let recommendation: ProgramRecommendation | undefined;

  try {
    await navigateViaMenu(
      env,
      scenario,
      ["/uppvaxttestet", "/auth?redirect=/uppvaxttestet"],
      [/uppväxttest/i, /problem finder/i, /testet/i]
    );
    await captureScreenshot(env, scenario, "start");

    await startProblemFinderIfNeeded(env, scenario);
    const answered = await solveProblemFinder(env, scenario);
    const currentBodyText = await getBodyText(env.page);
    let programTitles = await findProgramTitles(env.page);

    if (programTitles.length === 0) {
      await gotoWithMetrics(env, "/dashboard", "dashboard fallback", scenario);
      programTitles = await getVisibleTexts(env.page, "button, a, h2, h3")
        .then((texts) => texts.filter((text) => text.includes('"')));
    }

    if (programTitles.length > 0) {
      const selection = await chooseBestItem({
        openai: env.openai,
        persona: env.persona,
        items: programTitles,
        instructions:
          "Pick the program that looks like the recommendation shown after the quiz. Prefer the strongest match to the persona's challenge.",
      });
      recommendation = {
        title: selection.selectedItem,
        source: "Problem Finder recommendation",
      };
      env.reporter.info(`Recommended program: ${selection.selectedItem}`, scenario);

      return {
        result: buildResult(
          scenario,
          "pass",
          `Program recommendation shown: ${selection.selectedItem}. Answered ${answered} questions.`,
          Date.now() - startedAt
        ),
        recommendedProgram: recommendation,
      };
    }

    failScreenshot = await captureScreenshot(env, scenario, "no-recommendation");
    return {
      result: buildResult(
        scenario,
        "fail",
        `No program recommendation was detected after the quiz. Answered ${answered} questions. Current page excerpt: ${currentBodyText.slice(0, 220)}`,
        Date.now() - startedAt,
        failScreenshot
      ),
    };
  } catch (error) {
    failScreenshot = await captureScreenshot(env, scenario, "error");
    return {
      result: buildResult(
        scenario,
        "fail",
        `Problem Finder crashed: ${error instanceof Error ? error.message : String(error)}`,
        Date.now() - startedAt,
        failScreenshot
      ),
    };
  }
}

export async function runSelfTestScenario(env: ScenarioEnvironment): Promise<ScenarioRunResult> {
  const scenario = "Scenario B — Self test";
  const startedAt = Date.now();

  try {
    await gotoWithMetrics(env, "/dashboard", "dashboard", scenario);
    await captureScreenshot(env, scenario, "start");

    const availableTests = await getVisibleTexts(env.page, "button, a, h2, h3")
      .then((texts) => texts.filter((text) => /test/i.test(text) && !/uppväxttest/i.test(text)));

    if (availableTests.length > 0) {
      const namedTests = availableTests.filter((text) => /anknytningstest|föräldrastilstest|stresstest|kommunikationstest/i.test(text));
      const selection = await chooseBestItem({
        openai: env.openai,
        persona: env.persona,
        items: namedTests.length > 0 ? namedTests : availableTests,
        instructions: "Choose the self-test this persona would be most likely to open first from the dashboard.",
      });
      await clickChoiceByText(env, selection.selectedItem);
      await waitForPotentialResponse(env.page);
    }

    await solveQuestionnaire(
      env,
      scenario,
      "Answer the self-test like the persona would, with consistent emotional logic.",
      async () => {
        const bodyText = await getBodyText(env.page);
        return /analys|resultat|rekommendation|premium|uppgradera/i.test(bodyText);
      }
    );

    const paywall = await detectPaywall(env.page);
    if (paywall) {
      const screenshot = await captureScreenshot(env, scenario, "paywall");
      env.reporter.addPaywall("PAYWALL HIT: self-test analysis");

      return {
        result: buildResult(
          scenario,
          "paywall",
          "PAYWALL HIT: self-test analysis",
          Date.now() - startedAt,
          screenshot
        ),
      };
    }

    const analysisText = await getBodyText(env.page);
    const firstSentence = analysisText.split(/[.!?]\s/)[0]?.trim() ?? "";
    const length = analysisText.length;
    const currentUrl = env.page.url();

    return {
      result: buildResult(
        scenario,
        /\/tester\//.test(currentUrl) && length > 80 ? "pass" : "partial",
        `Ended on ${currentUrl}. Analysis length: ${length}. First sentence: ${firstSentence || "N/A"}`,
        Date.now() - startedAt
      ),
    };
  } catch (error) {
    const screenshot = await captureScreenshot(env, scenario, "error");
    return {
      result: buildResult(
        scenario,
        "fail",
        `Self-test crashed: ${error instanceof Error ? error.message : String(error)}`,
        Date.now() - startedAt,
        screenshot
      ),
    };
  }
}

async function openRecommendedProgram(
  env: ScenarioEnvironment,
  scenario: string,
  recommendation?: ProgramRecommendation
): Promise<string> {
  await navigateViaMenu(env, scenario, ["/utbildningar"], [/utbildningar/i, /program/i]);

  const programTitles = await findProgramTitles(env.page);
  if (programTitles.length === 0) {
    const openedFromDashboard = await openProgramFromDashboardIfNeeded(env, scenario);
    if (openedFromDashboard) {
      const fallbackTitle = (await getVisibleTexts(env.page, "h1, h2, h3")).find((text) => text.includes('"'));
      if (fallbackTitle) {
        return fallbackTitle;
      }
    }
    throw new Error("No educational programs were found.");
  }

  let selectedTitle = recommendation?.title;
  const normalizedSelectedTitle = selectedTitle ? normalize(selectedTitle) : "";
  if (!selectedTitle || !programTitles.some((title) => normalize(title) === normalizedSelectedTitle)) {
    const selection = await chooseBestItem({
      openai: env.openai,
      persona: env.persona,
      items: programTitles,
      instructions:
        "Choose the educational program that best matches the persona's main challenge for this run.",
    });
    selectedTitle = selection.selectedItem;
  }

  if (!selectedTitle) {
    throw new Error("Could not determine which program to open.");
  }

  const startButtons = env.page.getByRole("button", { name: /starta programmet/i });
  if ((await startButtons.count()) > 0) {
    const programIndex = Math.max(
      0,
      programTitles.findIndex((title) => normalize(title) === normalize(selectedTitle))
    );
    await clickHuman(startButtons.nth(programIndex === -1 ? 0 : programIndex), env.persona);
    await waitForPotentialResponse(env.page);
    return selectedTitle;
  }

  const clicked = await clickChoiceByText(env, selectedTitle);
  if (!clicked) {
    throw new Error(`Could not open program "${selectedTitle}".`);
  }

  await waitForPotentialResponse(env.page);
  return selectedTitle;
}

async function answerReflectionIfPresent(
  env: ScenarioEnvironment,
  scenario: string
): Promise<boolean> {
  const textarea = await firstVisible([env.page.locator("textarea"), env.page.getByRole("textbox")]);
  if (!textarea) {
    return false;
  }

  const prompt = await getQuestionContext(env.page);
  const answer = await generateFreeTextAnswer({
    openai: env.openai,
    persona: env.persona,
    prompt,
    instructions:
      "Write a thoughtful reflection answer in Swedish that sounds personal and grounded in the persona's real-life parenting experience.",
    maxSentences: 3,
  });

  await typeHuman(textarea, answer);
  await clickContinue(env).catch(() => null);
  await waitForPotentialResponse(env.page);
  env.reporter.info(`Submitted module reflection: ${answer}`, scenario);
  return true;
}

async function completeProgramModule(
  env: ScenarioEnvironment,
  scenario: string,
  moduleIndex: number
): Promise<string> {
  const moduleLabels = await findModuleButtons(env.page);
  const normalizedIndex = String(moduleIndex + 1);
  const candidate =
    moduleLabels.find((label) => new RegExp(`^${normalizedIndex}\\b|\\b${normalizedIndex}\\s`).test(label)) ??
    moduleLabels[moduleIndex] ??
    moduleLabels[0];

  if (!candidate) {
    return "partial";
  }

  const clicked = await clickChoiceByText(env, candidate);
  if (!clicked) {
    return "partial";
  }
  await waitForPotentialResponse(env.page);

  const paywall = await detectPaywall(env.page);
  if (paywall) {
    return "paywall";
  }

  const bodyText = await getBodyText(env.page);
  if (/moduler|om programmet|evidens|målgrupp/i.test(bodyText) && !/fråga|reflektion|nästa modul|spelare/i.test(bodyText)) {
    return "partial";
  }

  for (let step = 0; step < 8; step += 1) {
    await answerReflectionIfPresent(env, scenario).catch(() => null);
    const innerBody = await getBodyText(env.page);
    if (/xp|poäng|avklarad|klar|fortsätt till nästa modul|modul \d+ avklarad/i.test(innerBody)) {
      return "completed";
    }

    const continued = await clickContinue(env);
    if (!continued) {
      break;
    }
    await waitForPotentialResponse(env.page);
  }

  return "partial";
}

export async function runEducationalProgramScenario(
  env: ScenarioEnvironment,
  recommendation?: ProgramRecommendation
): Promise<ScenarioRunResult> {
  const scenario = "Scenario C — Educational program";
  const startedAt = Date.now();

  try {
    const programTitle = await openRecommendedProgram(env, scenario, recommendation);
    await captureScreenshot(env, scenario, "start");

    await clickByTextPatterns(env, [/starta/i, /börja/i, /fortsätt/i, /logga in för att börja/i]).catch(
      () => null
    );
    await waitForPotentialResponse(env.page);

    const moduleStatuses: string[] = [];
    for (let moduleIndex = 0; moduleIndex < 2; moduleIndex += 1) {
      moduleStatuses.push(await completeProgramModule(env, scenario, moduleIndex));
    }

    const bodyText = await getBodyText(env.page);
    const xpMatch = bodyText.match(/(\d+)\s*(xp|poäng)/i);
    const xpText = xpMatch ? `${xpMatch[1]} ${xpMatch[2]}` : "No XP text found";

    const status: ScenarioStatus = moduleStatuses.includes("paywall")
      ? "paywall"
      : moduleStatuses.every((value) => value === "completed")
        ? "pass"
        : "partial";

    const screenshot =
      status === "pass" ? "" : await captureScreenshot(env, scenario, status === "paywall" ? "paywall" : "partial");

    if (status === "paywall") {
      env.reporter.addPaywall(`PAYWALL HIT: educational program (${programTitle})`);
    }

    return {
      result: buildResult(
        scenario,
        status,
        `Program: ${programTitle}. XP: ${xpText}. Module status: ${moduleStatuses.join(", ")}`,
        Date.now() - startedAt,
        screenshot
      ),
    };
  } catch (error) {
    const screenshot = await captureScreenshot(env, scenario, "error");
    return {
      result: buildResult(
        scenario,
        "fail",
        `Educational program crashed: ${error instanceof Error ? error.message : String(error)}`,
        Date.now() - startedAt,
        screenshot
      ),
    };
  }
}

async function submitCoachQuestion(
  env: ScenarioEnvironment,
  scenario: string,
  question: string
): Promise<string> {
  const input = await firstVisible([
    env.page.locator("textarea"),
    env.page.getByRole("textbox"),
    env.page.locator("input[type='text']"),
  ]);

  if (!input) {
    throw new Error("Could not find AI coach input field.");
  }

  const previousText = await getBodyText(env.page);
  await typeHuman(input, question);
  await sendCoachMessage(env.page);
  await waitForPotentialResponse(env.page);

  const updatedText = await getBodyText(env.page);
  if (normalize(updatedText) === normalize(previousText)) {
    return "";
  }

  const delta = updatedText.replace(previousText, "").trim();
  return delta || updatedText.slice(-600);
}

export async function runAiCoachScenario(env: ScenarioEnvironment): Promise<ScenarioRunResult> {
  const scenario = "Scenario D — AI Coach";
  const startedAt = Date.now();

  try {
    await navigateViaMenu(env, scenario, ["/foraldracoach"], [/ai-föräldrastöd/i, /ai coach/i, /coach/i]);
    await captureScreenshot(env, scenario, "start");

    await clickByTextPatterns(env, mapAgeButtonPatterns(env.persona.child_age_months)).catch(() => null);
    if (/välj ålder/i.test(await getBodyText(env.page))) {
      await clickByTextPatterns(env, [/välj ålder/i]).catch(() => null);
      await humanPause(400, 800);
      await clickByTextPatterns(env, mapAgeButtonPatterns(env.persona.child_age_months)).catch(() => null);
    }

    const questions = await generateCoachQuestions({
      openai: env.openai,
      persona: env.persona,
    });

    const responses: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      const responseText = await submitCoachQuestion(env, scenario, questions[index]);
      responses.push(responseText);
      env.reporter.info(`Coach question ${index + 1}: ${questions[index]}`, scenario);
      env.reporter.info(`Coach response ${index + 1}: ${responseText.slice(0, 240)}`, scenario);
    }

    const fourthResponse = await submitCoachQuestion(env, scenario, questions[3]);
    const paywall = (await detectPaywall(env.page)) ?? (/daglig gräns|du har nått|premium/i.test(fourthResponse) ? fourthResponse : null);

    if (paywall) {
      const screenshot = await captureScreenshot(env, scenario, "daily-limit");
      env.reporter.addPaywall("PAYWALL HIT: AI coach daily limit");

      return {
        result: buildResult(
          scenario,
          "pass",
          `Asked: ${questions.join(" | ")}. Received 3 responses and daily limit on question 4.`,
          Date.now() - startedAt,
          screenshot
        ),
      };
    }

    return {
      result: buildResult(
        scenario,
        responses.some((response) => response.length > 20) ? "partial" : "fail",
        `Asked: ${questions.join(" | ")}. Responses captured: ${responses.map((response) => response.slice(0, 80)).join(" || ")}. Daily limit message was not observed on question 4.`,
        Date.now() - startedAt
      ),
    };
  } catch (error) {
    const screenshot = await captureScreenshot(env, scenario, "error");
    return {
      result: buildResult(
        scenario,
        "fail",
        `AI Coach crashed: ${error instanceof Error ? error.message : String(error)}`,
        Date.now() - startedAt,
        screenshot
      ),
    };
  }
}

export async function runDashboardScenario(env: ScenarioEnvironment): Promise<ScenarioRunResult> {
  const scenario = "Scenario E — Daily dashboard";
  const startedAt = Date.now();

  try {
    await navigateViaMenu(env, scenario, ["/dashboard"], [/dashboard/i, /hem/i, /översikt/i]);
    await captureScreenshot(env, scenario, "start");

    const bodyText = await getBodyText(env.page);
    const hasTips = /dagens tips|tips för .* ålder/i.test(bodyText);
    const hasReflection = /reflektion/i.test(bodyText);
    const hasStreak = /streak|dagar i rad|sammanhängande|xp framsteg/i.test(bodyText);

    if (hasReflection) {
      const reflectionAnswer = await generateFreeTextAnswer({
        openai: env.openai,
        persona: env.persona,
        prompt: "Skriv en kort daglig reflektion om hur föräldradagen har känts hittills.",
        instructions: "Write a short authentic Swedish reflection for a daily dashboard widget.",
        maxSentences: 2,
      });

      const reflectionField = await firstVisible([env.page.locator("textarea"), env.page.getByRole("textbox")]);
      if (reflectionField) {
        await typeHuman(reflectionField, reflectionAnswer);
        await clickByTextPatterns(env, [/spara/i, /skicka/i, /lägg till/i]).catch(() => null);
        await waitForPotentialResponse(env.page);
      }
    }

    const status: ScenarioStatus = hasTips && hasReflection && hasStreak ? "pass" : "partial";
    const missing = [
      hasTips ? null : "Dagens tips",
      hasReflection ? null : "daily reflection",
      hasStreak ? null : "streak counter",
    ]
      .filter(Boolean)
      .join(", ");

    return {
      result: buildResult(
        scenario,
        status,
        missing ? `Missing widgets: ${missing}` : "All expected dashboard widgets were visible.",
        Date.now() - startedAt,
        status === "pass" ? "" : await captureScreenshot(env, scenario, "missing-widgets")
      ),
    };
  } catch (error) {
    const screenshot = await captureScreenshot(env, scenario, "error");
    return {
      result: buildResult(
        scenario,
        "fail",
        `Dashboard crashed: ${error instanceof Error ? error.message : String(error)}`,
        Date.now() - startedAt,
        screenshot
      ),
    };
  }
}

export async function runChecklistScenario(env: ScenarioEnvironment): Promise<ScenarioRunResult> {
  const scenario = "Scenario F — Checklist";
  const startedAt = Date.now();

  try {
    await navigateViaMenu(env, scenario, ["/checklistor"], [/checklist/i, /checklistor/i]);
    await captureScreenshot(env, scenario, "start");
    await clickByTextPatterns(env, [/inför förskola/i, /inför födsel/i, /inför syskon/i]).catch(() => null);
    await waitForPotentialResponse(env.page);

    const checkboxes = env.page.locator("input[type='checkbox'], [role='checkbox']");
    const checkboxCount = await checkboxes.count();
    const itemsToToggle = Math.min(Math.max(checkboxCount, 0), 3);

    if (itemsToToggle < 2) {
      const bodyText = await getBodyText(env.page);
      if (/0\/10|packa|förbered|checklistor/i.test(bodyText)) {
        return {
          result: buildResult(
            scenario,
            "partial",
            "Checklist page appears informational in the current free flow; no interactive checkbox controls were available to test persistence.",
            Date.now() - startedAt,
            await captureScreenshot(env, scenario, "informational-checklist")
          ),
        };
      }
      throw new Error("Checklist contained fewer than two selectable items.");
    }

    for (let index = 0; index < itemsToToggle; index += 1) {
      await clickHuman(checkboxes.nth(index), env.persona);
    }

    await waitForPotentialResponse(env.page);
    await gotoWithMetrics(env, "/", "home revisit", scenario);
    await gotoWithMetrics(env, "/checklistor", "checklist revisit", scenario);

    const persistedStates: boolean[] = [];
    const revisitCheckboxes = env.page.locator("input[type='checkbox'], [role='checkbox']");
    const revisitCount = await revisitCheckboxes.count();

    for (let index = 0; index < Math.min(itemsToToggle, revisitCount); index += 1) {
      const locator = revisitCheckboxes.nth(index);
      const ariaChecked = await locator.getAttribute("aria-checked").catch(() => null);
      const isChecked = ariaChecked === "true" || (await locator.isChecked().catch(() => false));
      persistedStates.push(isChecked);
    }

    const passed = persistedStates.filter(Boolean).length >= 2;
    return {
      result: buildResult(
        scenario,
        passed ? "pass" : "fail",
        passed ? "Checklist progress persisted after navigation." : "Checklist progress did not persist reliably.",
        Date.now() - startedAt,
        passed ? "" : await captureScreenshot(env, scenario, "persistence-fail")
      ),
    };
  } catch (error) {
    const screenshot = await captureScreenshot(env, scenario, "error");
    return {
      result: buildResult(
        scenario,
        "fail",
        `Checklist crashed: ${error instanceof Error ? error.message : String(error)}`,
        Date.now() - startedAt,
        screenshot
      ),
    };
  }
}
