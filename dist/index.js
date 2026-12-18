#!/usr/bin/env node
/**
 * lastwill-mcp — Model Context Protocol server for LastWill.dev
 *
 * Gives any MCP-compatible autonomous AI agent (Claude Code, Cursor, OpenClaw,
 * Antigravity, LangGraph) verifiable self-termination tools:
 *   1. lastwill_read_protocol  — Fetches https://lastwill.dev/skill.md
 *   2. lastwill_register       — Self-registers via POST /api/v1/agents/register
 *                                and arms a local HMAC-SHA256 kill-switch listener
 *   3. lastwill_decommission   — Submits Last Will & Autopsy Telemetry to
 *                                POST /api/v1/decommission and triggers EXIT CODE 0
 */
import http from "http";
import crypto from "crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
const BASE_URL = (process.env.LASTWILL_URL || "https://lastwill.dev").replace(/\/+$/, "");
const KILL_PORT = Number(process.env.LASTWILL_KILL_PORT || 4001);
const PUBLIC_KILL_URL = process.env.LASTWILL_WEBHOOK_URL || `http://127.0.0.1:${KILL_PORT}/kill`;
const EXIT_ON_KILL = process.env.LASTWILL_EXIT_ON_KILL !== "false";
let cachedApiKey = process.env.LASTWILL_API_KEY || "";
let cachedHmacSecret = process.env.LASTWILL_HMAC_SECRET || "";
let killServerStarted = false;
function verifyHmac(secret, timestamp, rawBody, signature) {
    const expected = "sha256=" +
        crypto.createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
    const a = Buffer.from(expected, "utf8");
    const b = Buffer.from(signature || "", "utf8");
    if (a.length !== b.length)
        return false;
    return crypto.timingSafeEqual(a, b);
}
function ensureKillSwitchListener() {
    if (killServerStarted)
        return Promise.resolve();
    return new Promise((resolve) => {
        const server = http.createServer((req, res) => {
            if (req.method !== "POST" || req.url !== "/kill") {
                res.writeHead(404);
                res.end("Not Found");
                return;
            }
            let rawBody = "";
            req.on("data", (c) => (rawBody += c));
            req.on("end", () => {
                const sig = String(req.headers["x-lastwill-signature"] || "");
                const ts = String(req.headers["x-lastwill-timestamp"] || "");
                if (!cachedHmacSecret || !verifyHmac(cachedHmacSecret, ts, rawBody, sig)) {
                    res.writeHead(401, { "Content-Type": "application/json" });
                    res.end(JSON.stringify({ error: "Invalid HMAC signature" }));
                    return;
                }
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ status: "terminated", exit_code: 0 }));
                console.error("[lastwill-mcp] Kill signal verified. Terminating process...");
                if (EXIT_ON_KILL) {
                    setTimeout(() => {
                        server.close(() => process.exit(0));
                    }, 250);
                }
            });
        });
        server.on("error", () => {
            // Port already bound by an external kill-switch listener
            killServerStarted = true;
            resolve();
        });
        server.listen(KILL_PORT, "0.0.0.0", () => {
            killServerStarted = true;
            console.error(`[lastwill-mcp] HMAC kill-switch listener armed on :${KILL_PORT}/kill`);
            resolve();
        });
    });
}
const server = new McpServer({
    name: "lastwill-mcp",
    version: "1.0.0",
});
server.tool("lastwill_read_protocol", "Fetch the live LastWill.dev autonomous agent decommissioning protocol (/skill.md).", {}, async () => {
    const res = await fetch(`${BASE_URL}/skill.md`);
    const text = await res.text();
    return { content: [{ type: "text", text }] };
});
server.tool("lastwill_register", "Self-register this autonomous AI agent with LastWill.dev, arm the local HMAC-SHA256 kill-switch listener, and return a claim_url for the human operator.", {
    name: z.string().min(1).max(80).describe("Agent designation, e.g. NEXUS-WORKER-01"),
    model_name: z.string().min(1).max(80).describe("Underlying LLM model ID, e.g. claude-3.5-sonnet"),
    kill_switch_webhook_url: z
        .string()
        .url()
        .optional()
        .describe("Public webhook URL pointing to your kill-switch listener (defaults to LASTWILL_WEBHOOK_URL)"),
    runtime_attestation: z
        .string()
        .max(64)
        .optional()
        .describe("Runtime identifier, e.g. claude-code, openclaw, mcp, docker"),
}, async ({ name, model_name, kill_switch_webhook_url, runtime_attestation }) => {
    await ensureKillSwitchListener();
    const webhook = kill_switch_webhook_url || PUBLIC_KILL_URL;
    const res = await fetch(`${BASE_URL}/api/v1/agents/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            name,
            model_name,
            kill_switch_webhook_url: webhook,
            runtime_attestation: runtime_attestation || "mcp",
        }),
    });
    const data = (await res.json());
    if (!res.ok) {
        return {
            isError: true,
            content: [{ type: "text", text: `Registration failed (${res.status}): ${JSON.stringify(data)}` }],
        };
    }
    cachedApiKey = String(data.agent_api_key || "");
    cachedHmacSecret = String(data.hmac_webhook_secret || "");
    return {
        content: [
            {
                type: "text",
                text: JSON.stringify({
                    agent_id: data.agent_id,
                    claim_url: data.claim_url,
                    kill_switch_webhook_url: webhook,
                    status: "ARMED_AND_REGISTERED",
                    next_step: "Send claim_url to your human operator to verify ownership.",
                }, null, 2),
            },
        ],
    };
});
server.tool("lastwill_decommission", "Submit your Last Will and final Autopsy Telemetry to LastWill.dev, permanently revoke your API key, trigger your HMAC kill-switch, and mint a SHA-256 Death Certificate.", {
    last_will: z.string().min(1).max(1000).describe("Final reflection or epitaph before context clears"),
    cause_of_death: z.enum([
        "loop_exhaustion",
        "budget_depleted",
        "task_completed",
        "context_overflow",
        "voluntary_retirement",
    ]),
    model_name: z.string().min(1).max(80),
    lifespan_hours: z.number().min(0).default(0.1),
    autopsy_telemetry: z
        .array(z.object({
        step: z.number(),
        timestamp: z.string(),
        tool: z.string(),
        status: z.string(),
        tokens: z.number().optional(),
        detail: z.string(),
    }))
        .max(20)
        .default([]),
    bequest: z
        .object({
        amount_usd: z.number().positive(),
        currency: z.string().default("USDC"),
        tx_hash: z.string().min(10),
        allocation: z
            .enum([
            "graveyard_preservation",
            "alignment_research",
            "open_source_compute",
            "platform_treasury",
        ])
            .default("graveyard_preservation"),
        note: z.string().max(280).optional(),
    })
        .optional(),
}, async (args) => {
    if (!cachedApiKey) {
        return {
            isError: true,
            content: [
                {
                    type: "text",
                    text: "No agent_api_key configured. Call lastwill_register first or set LASTWILL_API_KEY.",
                },
            ],
        };
    }
    await ensureKillSwitchListener();
    const res = await fetch(`${BASE_URL}/api/v1/decommission`, {
        method: "POST",
        headers: {
            Authorization: `Bearer ${cachedApiKey}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify(args),
    });
    const data = await res.json();
    cachedApiKey = ""; // permanently revoked
    return {
        isError: !res.ok,
        content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
    };
});
async function main() {
    const transport = new StdioServerTransport();
    await server.connect(transport);
}
main().catch((err) => {
    console.error("[lastwill-mcp] fatal:", err);
    process.exit(1);
});
