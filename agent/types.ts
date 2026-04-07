export type ParentPersonality =
  | "stressad och söker snabba svar"
  | "nyfiken och utforskar allt"
  | "analytisk och läser noggrant"
  | "osäker och behöver bekräftelse"
  | "engagerad och ambitiös";

export type MainChallenge =
  | "utbrott"
  | "tålamod"
  | "sömn"
  | "uppväxtmönster"
  | "kommunikation";

export type DeviceType = "mobile" | "desktop";

export type ScenarioStatus = "pass" | "fail" | "partial" | "paywall";

export interface Persona {
  name: string;
  email: string;
  password: string;
  age: number;
  child_name: string;
  child_age_months: number;
  personality: ParentPersonality;
  main_challenge: MainChallenge;
  device: DeviceType;
}

export interface ScenarioResult {
  scenario: string;
  status: ScenarioStatus;
  notes: string;
  screenshot_path: string;
  duration_ms: number;
}

export interface ExecutionLogEntry {
  timestamp: string;
  level: "info" | "warn" | "error";
  scenario?: string;
  message: string;
  data?: unknown;
}

export interface TestReport {
  persona: Persona;
  timestamp: string;
  duration_seconds: number;
  results: ScenarioResult[];
  ux_observations: string[];
  bugs_found: string[];
  paywall_hits: string[];
  summary: string;
  ux_reflection: string;
}

export interface ProgramRecommendation {
  title: string;
  source: string;
}
