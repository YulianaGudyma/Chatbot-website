import OpenAI from "openai";
import { z } from "zod";

import type { Persona } from "./types";

const MODEL = "gpt-4o";

const personaSchema = z.object({
  name: z.string().min(2),
  email: z.string().email(),
  password: z.string().min(8),
  age: z.number().int().min(28).max(45),
  child_name: z.string().min(2),
  child_age_months: z.number().int().min(6).max(144),
  personality: z.enum([
    "stressad och söker snabba svar",
    "nyfiken och utforskar allt",
    "analytisk och läser noggrant",
    "osäker och behöver bekräftelse",
    "engagerad och ambitiös",
  ]),
  main_challenge: z.enum([
    "utbrott",
    "tålamod",
    "sömn",
    "uppväxtmönster",
    "kommunikation",
  ]),
  device: z.enum(["mobile", "desktop"]),
});

function extractJson(content: string): unknown {
  const trimmed = content.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const firstBrace = trimmed.indexOf("{");
    const lastBrace = trimmed.lastIndexOf("}");

    if (firstBrace !== -1 && lastBrace !== -1 && lastBrace > firstBrace) {
      return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
    }

    const firstBracket = trimmed.indexOf("[");
    const lastBracket = trimmed.lastIndexOf("]");

    if (firstBracket !== -1 && lastBracket !== -1 && lastBracket > firstBracket) {
      return JSON.parse(trimmed.slice(firstBracket, lastBracket + 1));
    }

    throw new Error("OpenAI returned invalid JSON.");
  }
}

function normalize(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[^\w\s-]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function matchToCandidate(value: string, candidates: string[]): string {
  if (candidates.length === 0) {
    throw new Error("No candidates were provided.");
  }

  const exact = candidates.find((candidate) => normalize(candidate) === normalize(value));
  if (exact) {
    return exact;
  }

  const contains = candidates.find((candidate) => {
    const normalizedCandidate = normalize(candidate);
    const normalizedValue = normalize(value);

    return (
      normalizedCandidate.includes(normalizedValue) ||
      normalizedValue.includes(normalizedCandidate)
    );
  });

  return contains ?? candidates[0];
}

async function requestJson<T>({
  openai,
  systemPrompt,
  userPrompt,
  schema,
  temperature = 0.7,
}: {
  openai: OpenAI;
  systemPrompt: string;
  userPrompt: string;
  schema: z.ZodSchema<T>;
  temperature?: number;
}): Promise<T> {
  const completion = await openai.chat.completions.create({
    model: MODEL,
    temperature,
    response_format: { type: "json_object" },
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt },
    ],
  });

  const content = completion.choices[0]?.message?.content;
  if (!content) {
    throw new Error("OpenAI returned an empty response.");
  }

  return schema.parse(extractJson(content));
}

export async function requestText({
  openai,
  systemPrompt,
  userPrompt,
  temperature = 0.7,
}: {
  openai: OpenAI;
  systemPrompt: string;
  userPrompt: string;
  temperature?: number;
}): Promise<string> {
  const completion = await openai.chat.completions.create({
    model: MODEL,
    temperature,
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt },
    ],
  });

  const content = completion.choices[0]?.message?.content?.trim();
  if (!content) {
    throw new Error("OpenAI returned an empty text response.");
  }

  return content;
}

export function createOpenAIClient(): OpenAI {
  const apiKey = process.env.OPENAI_API_KEY;

  if (!apiKey) {
    throw new Error("Missing OPENAI_API_KEY in environment.");
  }

  return new OpenAI({ apiKey });
}

export async function generatePersona(openai: OpenAI): Promise<Persona> {
  const randomId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const userPrompt = `Generate a realistic Swedish parent persona for testing a parenting app.
Return JSON with these fields:
{
  "name": string (Swedish first name),
  "email": string (use format: test+${randomId}@foraldrakorkortet.com),
  "password": string (random, min 8 chars),
  "age": number (between 28-45),
  "child_name": string (Swedish child name),
  "child_age_months": number (between 6-144),
  "personality": string (one of: "stressad och söker snabba svar",
    "nyfiken och utforskar allt", "analytisk och läser noggrant",
    "osäker och behöver bekräftelse", "engagerad och ambitiös"),
  "main_challenge": string (one of: "utbrott", "tålamod",
    "sömn", "uppväxtmönster", "kommunikation"),
  "device": string (one of: "mobile", "desktop")
}

Return only JSON. Use the provided email pattern exactly.`;

  const persona = await requestJson({
    openai,
    systemPrompt:
      "You create realistic Swedish parent personas for QA testing. Use authentic but privacy-safe details.",
    userPrompt,
    schema: personaSchema,
    temperature: 0.9,
  });

  if (!persona.email.endsWith("@foraldrakorkortet.com") || !persona.email.startsWith("test+")) {
    persona.email = `test+${randomId}@foraldrakorkortet.com`;
  }

  return persona;
}

export async function chooseBestOption(params: {
  openai: OpenAI;
  persona: Persona;
  question: string;
  options: string[];
  instructions: string;
}): Promise<{ selectedOption: string; rationale: string }> {
  const choiceSchema = z.object({
    selected_option: z.string().min(1),
    rationale: z.string().min(1),
  });

  const selection = await requestJson({
    openai: params.openai,
    systemPrompt:
      "You are simulating a realistic Swedish parent using a fixed persona. Choose the option that best matches the persona's personality, situation, and goals. Return only JSON.",
    userPrompt: `Persona:
${JSON.stringify(params.persona, null, 2)}

Question:
${params.question}

Options:
${params.options.map((option, index) => `${index + 1}. ${option}`).join("\n")}

Instructions:
${params.instructions}

Return JSON with:
{
  "selected_option": string,
  "rationale": string
}`,
    schema: choiceSchema,
    temperature: 0.4,
  });

  return {
    selectedOption: matchToCandidate(selection.selected_option, params.options),
    rationale: selection.rationale,
  };
}

export async function chooseBestItem(params: {
  openai: OpenAI;
  persona: Persona;
  items: string[];
  instructions: string;
}): Promise<{ selectedItem: string; rationale: string }> {
  const selection = await requestJson({
    openai: params.openai,
    systemPrompt:
      "You pick the most relevant option for a realistic Swedish parent persona. Return only JSON.",
    userPrompt: `Persona:
${JSON.stringify(params.persona, null, 2)}

Items:
${params.items.map((item, index) => `${index + 1}. ${item}`).join("\n")}

Instructions:
${params.instructions}

Return JSON with:
{
  "selected_item": string,
  "rationale": string
}`,
    schema: z.object({
      selected_item: z.string().min(1),
      rationale: z.string().min(1),
    }),
    temperature: 0.5,
  });

  return {
    selectedItem: matchToCandidate(selection.selected_item, params.items),
    rationale: selection.rationale,
  };
}

export async function generateFreeTextAnswer(params: {
  openai: OpenAI;
  persona: Persona;
  prompt: string;
  instructions: string;
  maxSentences?: number;
}): Promise<string> {
  const maxSentences = params.maxSentences ?? 3;

  return requestText({
    openai: params.openai,
    systemPrompt:
      "You are roleplaying as a realistic Swedish parent. Answer in natural Swedish, consistent with the persona, without sounding robotic.",
    userPrompt: `Persona:
${JSON.stringify(params.persona, null, 2)}

Prompt:
${params.prompt}

Instructions:
${params.instructions}

Keep the answer to at most ${maxSentences} sentences.`,
    temperature: 0.8,
  });
}

export async function generateCoachQuestions(params: {
  openai: OpenAI;
  persona: Persona;
}): Promise<string[]> {
  const response = await requestJson({
    openai: params.openai,
    systemPrompt:
      "You generate realistic Swedish questions that a parent would ask an AI coach.",
    userPrompt: `Persona:
${JSON.stringify(params.persona, null, 2)}

Generate 4 distinct Swedish questions this parent would ask an AI coach about their main challenge.
The questions should sound human, specific, and emotionally believable.

Return JSON:
{
  "questions": string[]
}`,
    schema: z.object({
      questions: z.array(z.string().min(8)).length(4),
    }),
    temperature: 0.8,
  });

  return response.questions;
}

export async function generateUxObservations(params: {
  openai: OpenAI;
  persona: Persona;
  executionLog: string;
}): Promise<string[]> {
  const response = await requestJson({
    openai: params.openai,
    systemPrompt:
      "You summarize a product testing run as concise UX observations in Swedish.",
    userPrompt: `Persona:
${JSON.stringify(params.persona, null, 2)}

Execution log:
${params.executionLog}

Generate 4 concise Swedish UX observations based on what this persona experienced.
Return JSON:
{
  "observations": string[]
}`,
    schema: z.object({
      observations: z.array(z.string().min(8)).min(3).max(5),
    }),
    temperature: 0.5,
  });

  return response.observations;
}

export async function generateSummary(params: {
  openai: OpenAI;
  persona: Persona;
  executionLog: string;
}): Promise<string> {
  return requestText({
    openai: params.openai,
    systemPrompt:
      "You summarize QA/UX test runs in plain Swedish for internal reports.",
    userPrompt: `Persona:
${JSON.stringify(params.persona, null, 2)}

Execution log:
${params.executionLog}

Write a 2-3 sentence Swedish summary of the run, covering what worked, what failed, and any paywalls or friction that mattered.`,
    temperature: 0.5,
  });
}

export async function generateUxReflection(params: {
  openai: OpenAI;
  persona: Persona;
  executionLog: string;
}): Promise<string> {
  return requestText({
    openai: params.openai,
    systemPrompt:
      "You answer UX reflection questions in Swedish from the perspective of the tested persona.",
    userPrompt: `You just completed Föräldrakörkortet as ${params.persona.name},
a ${params.persona.personality} parent whose main challenge is
${params.persona.main_challenge}.

Full test log:
${params.executionLog}

Based on what you experienced, answer:

1. What felt genuinely useful in the free version?
2. What was confusing or frustrating?
3. Would this persona convert to premium? Why / why not?
4. What one thing would most improve this parent's experience?

Answer in Swedish, 2-3 sentences per question.`,
    temperature: 0.7,
  });
}
