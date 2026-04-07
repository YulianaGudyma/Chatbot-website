import OpenAI from "openai";
import { z } from "zod";

import type { Persona } from "./types";

const MODEL = "gpt-4o";
const SWEDISH_PARENT_NAMES = ["Emma", "Sara", "Marcus", "Johan", "Linnea", "Elin", "Anna", "Oskar"] as const;
const SWEDISH_CHILD_NAMES = ["Stella", "Lukas", "Oliver", "Maja", "Elsa", "Nils", "Astrid", "Milo"] as const;
const PERSONALITIES = [
  "stressad och söker snabba svar",
  "nyfiken och utforskar allt",
  "analytisk och läser noggrant",
  "osäker och behöver bekräftelse",
  "engagerad och ambitiös",
] as const;
const MAIN_CHALLENGES = ["utbrott", "tålamod", "sömn", "uppväxtmönster", "kommunikation"] as const;
const DEVICES = ["mobile", "desktop"] as const;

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

function pickRandom<T>(items: readonly T[]): T {
  return items[Math.floor(Math.random() * items.length)];
}

function randomString(length: number): string {
  const alphabet = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ23456789";
  return Array.from({ length }, () => alphabet[Math.floor(Math.random() * alphabet.length)]).join("");
}

function fallbackPersona(randomId: string): Persona {
  return {
    name: pickRandom(SWEDISH_PARENT_NAMES),
    email: `test+${randomId}@foraldrakorkortet.com`,
    password: `${randomString(10)}!`,
    age: 28 + Math.floor(Math.random() * 18),
    child_name: pickRandom(SWEDISH_CHILD_NAMES),
    child_age_months: 6 + Math.floor(Math.random() * 139),
    personality: pickRandom(PERSONALITIES),
    main_challenge: pickRandom(MAIN_CHALLENGES),
    device: pickRandom(DEVICES),
  };
}

function scoreTextForPersona(text: string, persona: Persona): number {
  const normalizedText = normalize(text);
  const keywordMap: Record<Persona["main_challenge"], string[]> = {
    utbrott: ["utbrott", "ilska", "arga", "temperament", "känslor", "raseri"],
    tålamod: ["tålamod", "skriker", "stress", "utmattad", "ilska", "trigger"],
    sömn: ["sömn", "somna", "natt", "läggning", "trött", "vaknar"],
    uppväxtmönster: ["uppväxt", "barndom", "mönster", "anknytning", "trauma", "bakgrund"],
    kommunikation: ["kommunikation", "lyssnar", "samarbete", "prata", "konflikt", "bråk"],
  };

  const personalityMap: Record<Persona["personality"], string[]> = {
    "stressad och söker snabba svar": ["snabb", "kort", "direkt", "enkelt", "nu"],
    "nyfiken och utforskar allt": ["utforska", "mer", "alla", "prova", "upptäck"],
    "analytisk och läser noggrant": ["analys", "förstå", "varför", "noggrant", "detalj"],
    "osäker och behöver bekräftelse": ["trygg", "bekräftelse", "rätt", "hjälp", "stöd"],
    "engagerad och ambitiös": ["utvecklas", "verktyg", "plan", "övning", "framsteg"],
  };

  let score = 0;
  for (const keyword of keywordMap[persona.main_challenge]) {
    if (normalizedText.includes(normalize(keyword))) {
      score += 3;
    }
  }
  for (const keyword of personalityMap[persona.personality]) {
    if (normalizedText.includes(normalize(keyword))) {
      score += 1;
    }
  }
  return score;
}

function chooseHeuristicMatch(candidates: string[], persona: Persona): string {
  if (candidates.length === 0) {
    throw new Error("No candidates were provided.");
  }

  const scored = candidates.map((candidate, index) => ({
    candidate,
    index,
    score: scoreTextForPersona(candidate, persona),
  }));
  scored.sort((left, right) => right.score - left.score || left.index - right.index);
  return scored[0]?.candidate ?? candidates[0];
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

export function createOpenAIClient(): OpenAI | null {
  const apiKey = process.env.OPENAI_API_KEY;

  if (!apiKey) {
    return null;
  }

  return new OpenAI({ apiKey });
}

export async function generatePersona(openai: OpenAI | null): Promise<Persona> {
  const randomId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  if (!openai) {
    return fallbackPersona(randomId);
  }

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
  openai: OpenAI | null;
  persona: Persona;
  question: string;
  options: string[];
  instructions: string;
}): Promise<{ selectedOption: string; rationale: string }> {
  if (!params.openai) {
    const selectedOption = chooseHeuristicMatch(params.options, params.persona);
    return {
      selectedOption,
      rationale: "Valt via lokal fallback-heuristik utifrån persona och nyckelord.",
    };
  }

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
  openai: OpenAI | null;
  persona: Persona;
  items: string[];
  instructions: string;
}): Promise<{ selectedItem: string; rationale: string }> {
  if (!params.openai) {
    const selectedItem = chooseHeuristicMatch(params.items, params.persona);
    return {
      selectedItem,
      rationale: "Valt via lokal fallback-heuristik utifrån persona och nyckelord.",
    };
  }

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
  openai: OpenAI | null;
  persona: Persona;
  prompt: string;
  instructions: string;
  maxSentences?: number;
}): Promise<string> {
  const maxSentences = params.maxSentences ?? 3;
  if (!params.openai) {
    const challengeText: Record<Persona["main_challenge"], string> = {
      utbrott: "Jag märker att det lätt blir starka känslor hemma och jag vill hitta ett lugnare sätt att möta dem.",
      tålamod: "Jag vill reagera lugnare i pressade stunder och inte fastna i stress eller irritation.",
      sömn: "Sömnen påverkar hela familjen just nu och jag försöker hitta rutiner som känns hållbara.",
      uppväxtmönster: "Jag tänker mycket på hur min egen uppväxt påverkar mig och vill bryta sådant jag inte vill föra vidare.",
      kommunikation: "Jag vill förstå hur jag kan prata med mitt barn på ett sätt som skapar mer samarbete än konflikt.",
    };
    const toneText: Record<Persona["personality"], string> = {
      "stressad och söker snabba svar": "Jag behöver något konkret som går att använda direkt i vardagen.",
      "nyfiken och utforskar allt": "Jag är öppen för att prova nya sätt och vill förstå vad som faktiskt hjälper.",
      "analytisk och läser noggrant": "Det hjälper mig när jag förstår varför något fungerar, inte bara vad jag ska göra.",
      "osäker och behöver bekräftelse": "Det vore skönt att känna att jag är på rätt väg och inte gör allt fel.",
      "engagerad och ambitiös": "Jag är motiverad att jobba med det här och vill gärna ta små steg framåt varje dag.",
    };
    return [challengeText[params.persona.main_challenge], toneText[params.persona.personality]]
      .slice(0, maxSentences)
      .join(" ");
  }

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
  openai: OpenAI | null;
  persona: Persona;
}): Promise<string[]> {
  if (!params.openai) {
    const challengeQuestions: Record<Persona["main_challenge"], string[]> = {
      utbrott: [
        "Hur kan jag lugna mitt barn under ett utbrott utan att själv tappa kontrollen?",
        "Vad ska jag göra direkt efter ett utbrott när allt känns spänt hemma?",
        "Hur vet jag om utbrotten är normala eller om jag borde söka mer hjälp?",
        "Kan du ge mig ett enkelt sätt att förebygga utbrott i vardagen?",
      ],
      tålamod: [
        "Hur kan jag märka tidigare att jag är på väg att tappa tålamodet?",
        "Vad kan jag säga till mitt barn när jag känner att jag snart exploderar?",
        "Hur reparerar jag relationen efter att jag har skrikit?",
        "Vilken liten rutin kan hjälpa mig att vara lugnare varje dag?",
      ],
      sömn: [
        "Hur kan jag skapa en kvällsrutin som inte blir en kamp varje kväll?",
        "Vad gör jag när mitt barn vaknar flera gånger och jag själv är helt slut?",
        "Hur vet jag om våra sömnproblem är normala för barnets ålder?",
        "Kan du ge mig ett första steg för lugnare läggningar redan ikväll?",
      ],
      uppväxtmönster: [
        "Hur märker jag om jag upprepar mönster från min egen uppväxt?",
        "Vad gör jag när mitt barns reaktioner triggar gamla känslor i mig?",
        "Hur kan jag bryta negativa mönster utan att bli för hård mot mig själv?",
        "Finns det någon enkel övning för att stanna upp innan jag reagerar automatiskt?",
      ],
      kommunikation: [
        "Hur får jag mitt barn att lyssna utan att jag behöver höja rösten?",
        "Vad kan jag säga i konflikter för att minska tjat och maktkamp?",
        "Hur pratar jag med mitt barn så att hen känner sig förstådd men ändå får en tydlig gräns?",
        "Kan du ge mig ett konkret exempel på bättre kommunikation i vardagen?",
      ],
    };
    return challengeQuestions[params.persona.main_challenge];
  }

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
  openai: OpenAI | null;
  persona: Persona;
  executionLog: string;
}): Promise<string[]> {
  if (!params.openai) {
    const observations = [
      "Flödet känns mest värdefullt när det snabbt leder vidare till ett konkret nästa steg för föräldern.",
      params.executionLog.includes("PAYWALL HIT")
        ? "Paywallen blir extra tydlig när användaren precis har engagerat sig och väntar på analys eller svar."
        : "Det fria innehållet verkar gå att utforska utan att betalväggen stör direkt.",
      params.executionLog.match(/Performance issue/i)
        ? "Långsamma sidladdningar riskerar att bryta känslan av stöd i stunden."
        : "När sidorna svarar snabbt känns tjänsten mer närvarande och trygg.",
      "Den här personan gynnas av ett tydligt språk, synliga nästa steg och återkoppling som känns personlig.",
    ];
    return observations;
  }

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
  openai: OpenAI | null;
  persona: Persona;
  executionLog: string;
}): Promise<string> {
  if (!params.openai) {
    const hasFail = params.executionLog.includes("status=fail");
    const hasPaywall = params.executionLog.includes("PAYWALL HIT");
    return `Testkörningen genomfördes i fallback-läge utan OpenAI-API-nyckel och följde en realistisk svensk föräldrapersona. ${
      hasFail
        ? "Flera steg hade friktion eller fel som behöver undersökas vidare."
        : "De flesta huvudflöden gick att nå och använda."
    } ${hasPaywall ? "Betalvägg eller användningsgräns påverkade delar av upplevelsen." : "Ingen tydlig betalvägg observerades i de centrala stegen."}`;
  }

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
  openai: OpenAI | null;
  persona: Persona;
  executionLog: string;
}): Promise<string> {
  if (!params.openai) {
    const paywallNote = params.executionLog.includes("PAYWALL HIT")
      ? "När något låstes uppstod tvekan kring om nästa steg verkligen var värt att betala för."
      : "Det hjälpte att kunna utforska flera delar utan att stoppas direkt av betalväggar.";
    return `1. Det som kändes mest användbart i gratisversionen var att snabbt få en känsla för vilka problemområden som tjänsten vill hjälpa till med. Jag uppskattade särskilt när innehållet kändes konkret och nära vardagen.\n\n2. Det som var mest frustrerande var när flödet blev otydligt eller krävde flera steg utan tydlig återkoppling. ${paywallNote}\n\n3. Den här personan skulle kunna överväga premium om stödet känns personligt, praktiskt och direkt hjälpsamt i vardagen. Om värdet däremot blir oklart tidigt i flödet minskar viljan att konvertera.\n\n4. Det som mest skulle förbättra upplevelsen vore tydligare guidning till rätt nästa steg utifrån det problem föräldern faktiskt försöker lösa. Då skulle tjänsten kännas mer trygg, relevant och lättare att fortsätta med.`;
  }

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
