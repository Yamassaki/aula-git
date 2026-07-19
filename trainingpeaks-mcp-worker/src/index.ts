import { McpAgent } from "agents/mcp";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

const TP_API_BASE = "https://tpapi.trainingpeaks.com";
const ANALYSIS_API_BASE = "https://api.peakswaresb.com"; // separate domain — used only by tp_analyze_workout

// ---- In-memory token cache (per Worker isolate; good enough for personal use) ----
let cachedToken: { accessToken: string; expiresAt: number } | null = null;
let cachedAthleteId: number | null = null;

interface Env extends Cloudflare.Env {
  TP_AUTH_COOKIE: string; // set via: wrangler secret put TP_AUTH_COOKIE
}

// ---- Step 1: exchange the Production_tpAuth cookie for a short-lived OAuth token ----
async function exchangeCookieForToken(cookie: string) {
  const res = await fetch(`${TP_API_BASE}/users/v3/token`, {
    headers: {
      Cookie: `Production_tpAuth=${cookie}`,
      Accept: "application/json",
    },
  });

  if (res.status === 401) throw new Error("Cookie expired — re-extract Production_tpAuth from browser.");
  if (!res.ok) throw new Error(`Token exchange failed: ${res.status}`);

  const data: any = await res.json();
  if (!data?.success || !data?.token) throw new Error("Invalid token response format");
  return data.token as { access_token: string; expires_in: number };
}

async function getAccessToken(env: Env): Promise<string> {
  const now = Date.now();
  if (cachedToken && cachedToken.expiresAt - 60_000 > now) {
    return cachedToken.accessToken;
  }
  const token = await exchangeCookieForToken(env.TP_AUTH_COOKIE);
  cachedToken = {
    accessToken: token.access_token,
    expiresAt: now + token.expires_in * 1000,
  };
  return cachedToken.accessToken;
}

// ---- Authenticated request helper (mirrors TPClient._request) ----
async function tpRequest(env: Env, method: string, endpoint: string, body?: unknown) {
  const accessToken = await getAccessToken(env);
  const res = await fetch(`${TP_API_BASE}${endpoint}`, {
    method,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  if (res.status === 401) {
    // Token might have expired mid-request — clear cache and retry once
    cachedToken = null;
    const retryToken = await getAccessToken(env);
    const retryRes = await fetch(`${TP_API_BASE}${endpoint}`, {
      method,
      headers: {
        Authorization: `Bearer ${retryToken}`,
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!retryRes.ok) throw new Error(`API error after retry: ${retryRes.status}`);
    return retryRes.json();
  }

  if (!res.ok) throw new Error(`API error: ${res.status}`);
  return res.json();
}

// ---- Resolve athlete ID once (mirrors ensure_athlete_id, simplified for single-athlete accounts) ----
async function ensureAthleteId(env: Env): Promise<number> {
  if (cachedAthleteId) return cachedAthleteId;

  const userResp: any = await tpRequest(env, "GET", "/users/v3/user");
  const userData = userResp.user ?? userResp;
  const personId = userData.personId;
  const athletes = userData.athletes ?? [];

  // Simplified: non-coach account assumption (matches Alan's single-athlete use case)
  const athleteId = personId ?? athletes[0]?.athleteId;
  if (!athleteId) throw new Error("Could not resolve athlete ID from user profile.");

  cachedAthleteId = athleteId;
  return athleteId;
}

function fitnessStatus(tsb: number): string {
  if (tsb > 25) return "Very Fresh (detraining risk)";
  if (tsb > 10) return "Fresh (race ready)";
  if (tsb > 0) return "Neutral (normal training)";
  if (tsb > -10) return "Tired (absorbing training)";
  if (tsb > -25) return "Very Tired (high fatigue)";
  return "Exhausted (overreaching risk)";
}

export class TrainingPeaksMCP extends McpAgent<Env> {
  server = new McpServer({ name: "TrainingPeaks", version: "0.1.0" });

  async init() {
    // ---- tp_get_fitness: CTL/ATL/TSB ----
    this.server.tool(
      "tp_get_fitness",
      {
        days: z.number().default(90),
        atlConstant: z.number().default(7),
        ctlConstant: z.number().default(42),
      },
      async ({ days, atlConstant, ctlConstant }) => {
        const env = this.env;
        const athleteId = await ensureAthleteId(env);

        const end = new Date();
        const start = new Date(end);
        start.setDate(start.getDate() - days);
        const startStr = start.toISOString().split("T")[0];
        const endStr = end.toISOString().split("T")[0];

        const endpoint = `/fitness/v1/athletes/${athleteId}/reporting/performancedata/${startStr}/${endStr}`;
        const data: any = await tpRequest(env, "POST", endpoint, {
          atlConstant,
          atlStart: 0,
          ctlConstant,
          ctlStart: 0,
          workoutTypes: [],
        });

        const dailyData = (data ?? []).map((entry: any) => ({
          date: (entry.workoutDay ?? "").split("T")[0],
          tss: entry.tssActual ?? 0,
          ctl: Math.round((entry.ctl ?? 0) * 10) / 10,
          atl: Math.round((entry.atl ?? 0) * 10) / 10,
          tsb: Math.round((entry.tsb ?? 0) * 10) / 10,
        }));

        const latest = dailyData[dailyData.length - 1];
        const current = latest
          ? { ctl: latest.ctl, atl: latest.atl, tsb: latest.tsb, fitness_status: fitnessStatus(latest.tsb) }
          : null;

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ start_date: startStr, end_date: endStr, current, daily_data: dailyData }),
            },
          ],
        };
      }
    );

    // ---- tp_get_workouts: list workouts in a date range ----
    this.server.tool(
      "tp_get_workouts",
      {
        start_date: z.string(), // YYYY-MM-DD
        end_date: z.string(),
      },
      async ({ start_date, end_date }) => {
        const env = this.env;
        const athleteId = await ensureAthleteId(env);

        const endpoint = `/fitness/v6/athletes/${athleteId}/workouts/${start_date}/${end_date}`;
        const data = await tpRequest(env, "GET", endpoint);

        return {
          content: [{ type: "text", text: JSON.stringify(data) }],
        };
      }
    );

    // ---- tp_auth_status: quick sanity check ----
    this.server.tool("tp_auth_status", {}, async () => {
      const env = this.env;
      try {
        const athleteId = await ensureAthleteId(env);
        return { content: [{ type: "text", text: JSON.stringify({ status: "valid", athlete_id: athleteId }) }] };
      } catch (e: any) {
        return { content: [{ type: "text", text: JSON.stringify({ status: "invalid", message: e.message }) }] };
      }
    });
  }
}

export default TrainingPeaksMCP.mount("/mcp");
