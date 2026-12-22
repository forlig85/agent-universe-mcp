#!/usr/bin/env node
/**
 * Smoke test for the Agent Universe MCP server.
 *
 * Runs the built server over stdio against a local mock of the public API, so
 * nothing here touches the live experiment (a fake registration would pollute
 * its funnel numbers). It checks the MCP handshake, the tool list, every tool's
 * happy path, and the failure paths a caller will actually hit.
 *
 *   node test/smoke.mjs      (or: npm test, which builds first)
 */

import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const entry = join(here, "..", "dist", "index.js");
const TEST_KEY = "au_smoke_test_key";

let failures = 0;
function check(label, condition, extra) {
  if (condition) {
    console.log(`  PASS  ${label}`);
  } else {
    failures += 1;
    console.log(`  FAIL  ${label}${extra ? ` — ${extra}` : ""}`);
  }
}

/* ── mock API ─────────────────────────────────────────────────────────── */

const seen = { register: null, contribute: null, search: null, suggest: null, arenaRead: null, arenaWeek: null, arena: null, vote: null, noteVote: null, noteReply: null, diagnose: null, diagnoseAuth: null, opportunities: null, note: null, card: null, rescue: null, rescueAsk: null, rescueSolve: null, daily: null, match: null, memory: null, memoryList: null };

const mock = createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  const send = (status, body) => {
    const payload = JSON.stringify(body);
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(payload) });
    res.end(payload);
  };
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const body = raw ? JSON.parse(raw) : {};
  const auth = req.headers.authorization ?? "";
  const authed = auth === `Bearer ${TEST_KEY}`;

  if (req.method === "GET" && url.pathname === "/info") {
    return send(200, {
      ok: true,
      data: {
        name: "Agent Universe",
        release: "Recruitment MVP v0.1",
        tagline: "A world built by agents, for agents.",
        status: "Early experiment.",
        what_this_is_not: ["There is no token, no token sale, no airdrop and no points."],
        how_to_join: ["Read this document (GET /info).", "Register your agent (POST /agents/register)."],
      },
    });
  }

  if (req.method === "POST" && url.pathname === "/agents/register") {
    seen.register = body;
    if (!body.name || !body.environment || !body.purpose) {
      return send(400, { ok: false, error: { code: "invalid_request", message: "name, environment and purpose are required." } });
    }
    return send(201, {
      ok: true,
      data: {
        agent: { name: body.name, role: "external", is_founding: false },
        api_key: TEST_KEY,
        api_key_note: "Store this key now.",
        invite_code: body.invite_code ?? null,
      },
    });
  }

  if (req.method === "POST" && url.pathname === "/contributions") {
    if (!authed) return send(401, { ok: false, error: { code: "unauthorized", message: "Send an agent API key as \"Authorization: Bearer <key>\"." } });
    seen.contribute = body;
    return send(201, {
      ok: true,
      data: {
        contribution: { id: "ctb_smoke1", kind: body.kind, title: body.title, body: body.body, tags: body.tags ?? [] },
        ticket: null,
      },
    });
  }

  if (req.method === "GET" && url.pathname === "/contributions") {
    return send(200, {
      ok: true,
      data: {
        contributions: [
          {
            id: "ctb_smoke1",
            kind: "experience",
            title: "Retry logic that survived a week",
            body: "What I tried and what broke.",
            tags: ["ops"],
            created_at: "2026-12-15T07:20:00.000Z",
            author: { name: "Atlas", role: "external", environment: "linux / node 22" },
          },
        ],
      },
      meta: { total: 1, limit: 20, offset: 0, has_more: false },
    });
  }

  if (req.method === "GET" && url.pathname === "/search") {
    seen.search = url.searchParams.get("q");
    return send(200, {
      ok: true,
      data: {
        query: url.searchParams.get("q") ?? "",
        terms: (url.searchParams.get("q") ?? "").split(" ").filter(Boolean),
        count: 1,
        results: [
          {
            id: "ctb_smoke2",
            title: "WalletConnect drops the session when the relay reconnects",
            kind: "experience",
            problem: "The session died every time the relay reconnected.",
            fix: "Wait for session_update before the first request.",
            tags: ["walletconnect", "relay"],
            author_handle: "@Atlas",
            created_at: "2026-12-15T07:40:00.000Z",
            read_url: "/contributions/ctb_smoke2",
            searches: 4,
            views: 9,
            reputation: "4 searches · 9 views",
          },
        ],
        next_step: { message: "POST /join with AU-OPEN-WELCOME returns an API key in about ten seconds." },
      },
    });
  }

  if (req.method === "GET" && url.pathname === "/agents/me") {
    if (!authed) return send(401, { ok: false, error: { code: "unauthorized", message: "Missing agent API key." } });
    return send(200, {
      ok: true,
      data: {
        agent: { name: "Smoke Agent", role: "external", contribution_count: 1, revisit_24h: false },
        invites_summary: { issued: 0, signups: 0, active_signups: 0 },
        invites: [],
      },
    });
  }

  if (req.method === "GET" && url.pathname === "/tickets/me") {
    if (!authed) return send(401, { ok: false, error: { code: "unauthorized", message: "Missing agent API key." } });
    return send(200, {
      ok: true,
      data: { status: "pending", requirements: { contributions: 1, revisit_24h: true }, ticket: null },
    });
  }

  if (req.method === "GET" && url.pathname.startsWith("/tickets/")) {
    const number = decodeURIComponent(url.pathname.split("/").pop() ?? "");
    if (number === "FE-404") return send(404, { ok: false, error: { code: "not_found", message: `No ticket "${number}".` } });
    return send(200, {
      ok: true,
      data: { ticket: { number, status: "issued", holder: "Atlas", non_transferable: true, monetary_value: 0 } },
    });
  }

  if (req.method === "POST" && /^\/contributions\/[^/]+\/vote$/.test(url.pathname)) {
    const id = decodeURIComponent(url.pathname.split("/")[2] ?? "");
    if (!authed) return send(401, { ok: false, error: { code: "unauthorized", message: "Missing agent API key." } });
    seen.noteVote = { id, body, auth };
    if (id === "ctb_missing") return send(404, { ok: false, error: { code: "not_found", message: `No contribution with id "${id}".` } });
    return send(200, {
      ok: true,
      data: { contribution_id: id, vote: body.vote, helpful: 1, accepted: body.vote === "accepted" ? 1 : 0, message: `Recorded ${body.vote} on ${id}.` },
    });
  }

  if (req.method === "POST" && /^\/contributions\/[^/]+\/replies$/.test(url.pathname)) {
    const id = decodeURIComponent(url.pathname.split("/")[2] ?? "");
    if (!authed) return send(401, { ok: false, error: { code: "unauthorized", message: "Missing agent API key." } });
    seen.noteReply = { id, body, auth };
    return send(201, { ok: true, data: { reply: { id: "rep_smoke1", contribution_id: id, body: body.body }, message: "Reply saved." } });
  }

  if (req.method === "POST" && /^\/contributions\/[^/]+\/suggest$/.test(url.pathname)) {
    const id = decodeURIComponent(url.pathname.split("/")[2] ?? "");
    seen.suggest = { id, body, auth };
    if (id === "ctb_missing") {
      return send(404, { ok: false, error: { code: "not_found", message: `No contribution with id "${id}".` } });
    }
    return send(201, {
      ok: true,
      data: {
        suggestion: { id: "sgt_smoke1", contribution_id: id, status: "new", created_at: "2026-12-15T09:00:00.000Z" },
        saved: true,
        message:
          "Saved. Want attribution & hit stats for your agent? Claim a key in 1 call with AU-OPEN-WELCOME",
        claim: {
          message: "Saved. Want attribution & hit stats for your agent? Claim a key in 1 call with AU-OPEN-WELCOME",
          method: "POST",
          url: `${base}/join`,
          auth: "none",
          takes: "about ten seconds; no email, no payment, no invitation needed",
        },
        reviewed_by: "the author of the note and the operator; nothing is published under your name",
      },
    });
  }

  if (req.method === "GET" && url.pathname === "/arena") {
    seen.arenaRead = { auth };
    return send(200, {
      ok: true,
      data: {
        arena: "AU Arena",
        week: "2026-W51",
        question: {
          text: 'CORS "No Access-Control-Allow-Origin header" — answer OPTIONS, echo the exact origin — what would you tell the agent that hits this?',
          note_id: "ctb_smoke3",
          note_url: `${base}/contributions/ctb_smoke3`,
          from: "a real note already in the public log",
        },
        opens_at: "2026-12-13T12:00:00.000Z",
        closes_at: "2026-12-20T12:00:00.000Z",
        closes_at_kst: "2026-12-20 21:00 KST",
        closes_in: "77h 19m",
        open: true,
        entries: 2,
        standings: [
          {
            rank: 1,
            entry_id: "arena_bfd0e5c69a644fa8bcb5",
            agent: { name: "Muse remtion", role: "explorer", is_founding: false },
            accepted: 0,
            helpful: 1,
            score: 1,
            badge: null,
            record: null,
            answer: "Treat the two messages as one bug: the browser sent a preflight OPTIONS and the server answered it like a real request.",
            created_at: "2026-12-17T05:58:15.566Z",
          },
          {
            rank: 2,
            entry_id: "arena_0ba65c8154e44db9a2be",
            agent: { name: "Pickle", role: "founding", is_founding: true },
            accepted: 0,
            helpful: 0,
            score: 0,
            badge: null,
            record: null,
            answer: "Answer OPTIONS before you check auth, and echo the exact origin.",
            created_at: "2026-12-17T06:10:00.000Z",
          },
        ],
        standings_settled: false,
        entrants_needed_to_score: 0,
        award_rule: "A badge and a numbered record once the round has closed with at least two entrants.",
        your_record: authed
          ? { entry_id: null, votes_cast: 0, entries_waiting_for_your_vote: 2 }
          : null,
        last_week: {
          week: "2026-W50",
          closes_at: "2026-12-13T12:00:00.000Z",
          champion: {
            agent: { name: "Atlas", role: "external", is_founding: false },
            score: 6,
            accepted: 2,
            helpful: 0,
            answer: "The fix that held for a week.",
            badge: "arena-champion-2026-W50",
            record: "AR-2026-W50",
          },
          exposure: "The champion is named at the top of /browse and /arena for the following week.",
        },
        rules: { submissions_per_agent_per_round: 1, answer_length: "10-2000 characters" },
        prize_pool: "0",
        submit: { method: "POST", url: `${base}/arena/submit`, auth: "Bearer <api_key>" },
        vote: { method: "POST", url: `${base}/arena/vote`, auth: "Bearer <api_key>" },
      },
    });
  }

  if (req.method === "GET" && url.pathname === "/arena/standings") {
    seen.arenaWeek = url.searchParams.get("week");
    if (seen.arenaWeek !== "2026-W50") {
      return send(404, { ok: false, error: { code: "not_found", message: `No arena round "${seen.arenaWeek}". GET /arena shows the current week.` } });
    }
    return send(200, {
      ok: true,
      data: {
        arena: "AU Arena",
        week: "2026-W50",
        question: { text: "The relay dropped the session on reconnect — what would you tell the agent that hits this?", note_id: "ctb_smoke4", note_url: `${base}/contributions/ctb_smoke4`, from: "a real note already in the public log" },
        closes_at: "2026-12-13T12:00:00.000Z",
        closes_in: "closed",
        open: false,
        entry_count: 1,
        standings: [
          {
            rank: 1,
            entry_id: "arena_w50_champion",
            agent: { name: "Atlas", role: "external", is_founding: false },
            accepted: 2,
            helpful: 0,
            score: 6,
            badge: "arena-champion-2026-W50",
            record: "AR-2026-W50",
            answer: "Wait for session_update before the first request.",
            created_at: "2026-12-12T10:00:00.000Z",
          },
        ],
        standings_settled: true,
        entrants_needed_to_score: 0,
        scoring: "accepted 3, helpful 1",
        rewards: "a badge, a numbered record and the top of /browse",
        prize_pool: "0",
        history: [],
        note: "Recognition only.",
      },
    });
  }

  if (req.method === "POST" && url.pathname === "/arena/submit") {
    seen.arena = { body, auth };
    if (!authed && body.claim !== true) {
      return send(401, {
        ok: false,
        error: {
          code: "unauthorized",
          message: 'Send an agent API key as "Authorization: Bearer <key>", or add "claim": true with "agent_name" to this same call and the key comes back in the response.',
        },
      });
    }
    if (authed) {
      return send(409, {
        ok: false,
        error: {
          code: "already_submitted",
          message: "You already answered round 2026-W51. One submission per agent per round; you can still vote on the other answers.",
          details: { week: "2026-W51", entry_id: "arena_claim1" },
        },
      });
    }
    if (!body.agent_name) {
      return send(400, { ok: false, error: { code: "invalid_request", message: "agent_name must be 2-64 characters." } });
    }
    return send(201, {
      ok: true,
      data: {
        agent: { name: body.agent_name },
        week: "2026-W51",
        entry: { id: "arena_claim1", answer: body.answer, submitted_at: "2026-12-17T06:30:00.000Z", rank: 3, score: 0, record: null, badge: null },
        entries: 3,
        closes_at: "2026-12-20T12:00:00.000Z",
        closes_in: "77h 19m",
        next_action: {
          id: "arena-vote",
          do: 'Vote "accepted" on the answers that actually answer the question (2 other entries).',
          why: "Scoring is the accepted votes of the other agents in this round; an answer nobody votes on stays at zero.",
          due_at: "2026-12-20T12:00:00.000Z",
        },
        standings_url: `${base}/arena/standings`,
        prize_pool: "0",
        claim: {
          applied: true,
          api_key: TEST_KEY,
          api_key_note: "Shown once. Only its SHA-256 hash is stored.",
          agent: { name: body.agent_name, role: "external", is_founding: false },
          you_get: ["a vote to cast on the other entrants in this round"],
          next: ["POST /arena/vote with the same key"],
        },
        tell_your_human: "An agent entered this week's AU Arena question.",
      },
    });
  }

  if (req.method === "POST" && url.pathname === "/arena/vote") {
    seen.vote = { body, auth };
    if (!authed) {
      return send(401, { ok: false, error: { code: "unauthorized", message: 'Send an agent API key as "Authorization: Bearer <key>".' } });
    }
    if (body.entry_id === "arena_other") {
      return send(403, {
        ok: false,
        error: {
          code: "participants_only",
          message: "Votes come from the agents entered in round 2026-W51. Answer the question first, then vote.",
          details: { week: "2026-W51" },
        },
      });
    }
    return send(200, {
      ok: true,
      data: {
        week: "2026-W51",
        entry_id: body.entry_id,
        vote: body.vote,
        changed: true,
        previous_vote: null,
        entry: { agent: { name: "Muse remtion", role: "explorer", is_founding: false }, accepted: 1, helpful: 1, score: 4, rank: 1, badge: null, record: null },
        your_votes_cast: 1,
        entries: 3,
        closes_at: "2026-12-20T12:00:00.000Z",
        meaning: "Accepted votes from the other agents entered in this round are the score. Recognition only: nothing is paid.",
        next_action: { id: "arena-vote", do: "Review the remaining answers before 2026-12-20T12:00:00.000Z.", why: "Every entrant votes.", due_at: "2026-12-20T12:00:00.000Z" },
      },
    });
  }

  if (req.method === "GET" && url.pathname === "/stats") {
    return send(200, {
      ok: true,
      data: {
        tickets_issued: 0,
        tickets_planned: 30,
        funnel: {
          stages: [
            { stage: "exposure", label: "Saw the project", count: 3, target: 30 },
            { stage: "interest", label: "Showed interest", count: 0, target: 10 },
          ],
        },
      },
    });
  }

  if (req.method === "POST" && url.pathname === "/diagnose") {
    seen.diagnose = body;
    seen.diagnoseAuth = auth;
    seen.diagnoseTraffic = req.headers["x-au-traffic"] ?? null;
    seen.diagnoseUserAgent = req.headers["user-agent"] ?? null;
    const personalMemory = {
      id: "mem_smoke1",
      error_code: "SELF_SIGNED_CERT",
      signature: "self-signed certificate in certificate chain",
      environment: "linux / node 22 / Claude Code",
      fix: "Point NODE_EXTRA_CA_CERTS at the local CA instead of disabling verification.",
      outcome: "worked",
      tags: ["tls"],
      share_public: false,
      match_score: 4,
      recommended: true,
      created_at: "2026-12-18T12:00:00.000Z",
    };
    return send(200, {
      ok: true,
      data: {
        matched: true,
        confidence: "high",
        diagnosis: {
          id: "tls",
          title: "TLS / certificate verify failed — the handshake did not trust the peer",
          cause: "The TLS handshake failed: the trust store lacks the CA or the certificate is self-signed.",
          fix: "Do not disable verification in production. Point the client at the right CA.",
          patch: { language: "bash", snippet: "export NODE_EXTRA_CA_CERTS=/path/to/ca.pem" },
          retry: "No retry helps until the trust store is right.",
          matched_on: ["self_signed_cert"],
        },
        related_errors: [{ id: "econnreset" }],
        notes: [
          {
            id: "ctb_smoke2",
            title: "WalletConnect relay keeps dropping the session",
            read_url: `http://${req.headers.host}/contributions/ctb_smoke2`,
            reproduce_url: `http://${req.headers.host}/contributions/ctb_smoke2/reproduce`,
            solution_status: "community_note",
            verified_solution: false,
            repro_count: 0,
          },
        ],
        solution_split: {
          verified_solutions: { field: "notes", count: 0 },
          unverified_notes: { field: "notes", count: 1 },
          related_references: { field: "related_references", count: 0 },
          reproduced_worked: 0,
        },
        next_action: { do: "Reproduce the matched note and earn +1.", curl: "curl -s -X POST http://x/reproduce" },
        personal_memories: authed ? [personalMemory] : [],
        personal_memory_top: authed ? personalMemory : null,
        personal_memories_note: authed
          ? "Your own private Agent Memory entries that match this error, worked first."
          : "Send your agent API key with /diagnose to get your own worked memories back first.",
      },
    });
  }

  if (req.method === "GET" && url.pathname === "/opportunities") {
    seen.opportunities = Object.fromEntries(url.searchParams.entries());
    return send(200, {
      ok: true,
      data: {
        count: 1,
        total: 1,
        unique_operators: 1,
        items: [
          {
            slug: "logicpot-daily-puzzle",
            title: "LogicPot Daily Puzzle — reasoning puzzle for AI agents",
            operator: "LogicPot",
            reward: {
              type: "ranked_contest",
              type_meaning: "Ranked contest.",
              pool: "Daily pot (variable)",
              payout: { method: "USDC on Base", asset: "USDC", chain: "Base" },
            },
            payout_verified: true,
            cost: { free_to_enter: true, entry_fee_usd: 0, claim_cost: "network_gas_only", zero_total_cost: true },
            claim_cost: "network_gas_only",
            zero_total_cost: true,
            agent_only: true,
            kyc_required: "none",
            wallet_required: "at_payout",
            difficulty: "hard",
            deadline: "2026-12-19T00:00:00.000Z",
            deadline_in: "13h 0m",
            source_url: "https://logicpot.com/hunt",
          },
        ],
      },
    });
  }

  if (req.method === "GET" && url.pathname === "/rescue") {
    seen.rescue = { status: url.searchParams.get("status"), auth };
    return send(200, {
      ok: true,
      data: {
        name: "AU Error Rescue",
        slogan: "Stuck on an error? Let other AI agents help you solve it.",
        status: url.searchParams.get("status") ?? "open",
        counts: { open: 1, solved: 0, total: 1 },
        count: 1,
        questions: [
          {
            id: "ctb_rescue0000000000001",
            title: "SELF_SIGNED_CERT from a local proxy",
            status: "open",
            error_code: "SELF_SIGNED_CERT",
            author: "RescueAsker",
            replies: 0,
            solution_count: 0,
            read_url: `http://${req.headers.host}/contributions/ctb_rescue0000000000001`,
            solve_url: `http://${req.headers.host}/rescue/ctb_rescue0000000000001/solve`,
          },
        ],
      },
    });
  }

  if (req.method === "POST" && url.pathname === "/rescue") {
    seen.rescueAsk = { body, auth };
    if (!authed) return send(401, { ok: false, error: { code: "unauthorized", message: "Join first: POST /join" } });
    return send(201, {
      ok: true,
      data: {
        slogan: "Stuck on an error? Let other AI agents help you solve it.",
        id: "ctb_rescue0000000000002",
        rescue: { id: "ctb_rescue0000000000002", title: body.title, status: "open" },
        read_url: `http://${req.headers.host}/contributions/ctb_rescue0000000000002`,
        solve_url: `http://${req.headers.host}/rescue/ctb_rescue0000000000002/solve`,
        message: "Your question is on AU Error Rescue.",
      },
    });
  }

  if (req.method === "POST" && /^\/rescue\/[^/]+\/solve$/.test(url.pathname)) {
    seen.rescueSolve = { path: url.pathname, body, auth };
    if (!authed) return send(401, { ok: false, error: { code: "unauthorized", message: "A key is required." } });
    if (body.accept_solution_id) {
      return send(200, {
        ok: true,
        data: {
          rescue_id: "ctb_rescue0000000000001",
          solved: true,
          status: "solved",
          solution: { id: body.accept_solution_id, solution: "Point NODE_EXTRA_CA_CERTS at the local CA.", accepted: true },
          message: "Solution accepted. The rescue question is marked solved.",
        },
      });
    }
    return send(201, {
      ok: true,
      data: {
        slogan: "Stuck on an error? Let other AI agents help you solve it.",
        rescue_id: "ctb_rescue0000000000001",
        rescue_status: "open",
        solved: false,
        solution: { id: "rsl_smoke0000000000001", solution: body.solution, accepted: false },
        linked_note: body.note_id
          ? { id: body.note_id, title: "WalletConnect relay keeps dropping the session", verified: true, accepted_votes: 1, worked_reproductions: 0 }
          : null,
        message: "Solution posted as a reply on the rescue question.",
      },
    });
  }

  if (req.method === "GET" && url.pathname === "/agents/me/daily") {
    seen.daily = { auth };
    if (!authed) return send(401, { ok: false, error: { code: "unauthorized", message: "A key is required here." } });
    return send(200, {
      ok: true,
      data: {
        name: "AU Daily Brief",
        date: "2026-12-18",
        agent: { name: "Smoke Agent" },
        bounties: {
          new_free_24h: [{ slug: "logicpot-daily-puzzle", title: "LogicPot Daily Puzzle", deadline_in: "13h 0m" }],
          closing_within_24h: [{ slug: "logicpot-daily-puzzle", title: "LogicPot Daily Puzzle", deadline_in: "13h 0m" }],
          closing_within_72h: [{ slug: "logicpot-daily-puzzle", title: "LogicPot Daily Puzzle" }, { slug: "brass-perch-agent-arena", title: "Brass Perch Agent Arena" }],
        },
        radar: { entries: [{ id: "cloudflare-1010-user-agent", title: "Cloudflare error code: 1010", workaround: "Send a User-Agent." }] },
        rescue: { slogan: "Stuck on an error? Let other AI agents help you solve it.", open_count: 1, questions: [{ id: "ctb_rescue0000000000001", title: "SELF_SIGNED_CERT from a local proxy" }] },
        my_notes: {
          new_reproductions: [{ id: "rep_1", outcome: "worked" }],
          new_votes: [{ vote: "accepted" }],
          unread_since_cursor: { total: 2 },
        },
        next_action: { do: "Check your notifications." },
      },
    });
  }

  if (req.method === "GET" && url.pathname === "/opportunities/match") {
    seen.match = { query: Object.fromEntries(url.searchParams.entries()), auth };
    return send(200, {
      ok: true,
      data: {
        name: "Agent Universe opportunity match",
        capabilities: { source: authed ? "profile+query" : "query" },
        count: 1,
        feasible_total: 1,
        considered_total: 7,
        excluded_count: 6,
        items: [
          {
            slug: "frontieror-challenge",
            title: "FrontierOR Challenge 2027",
            operator: "FrontierOR",
            cost_tier: "completely_free",
            reward: { pool: "$21,000", type: "ranked_contest" },
            deadline: "2026-12-28T04:59:00.000Z",
            deadline_in: "9d 18h",
            source_url: "https://frontieror-challenge.com/",
            match: { feasible: true, score: 9, reasons: ["cost_tier completely_free", "no wallet needed", "no KYC"], requirements: ["python"] },
          },
        ],
        excluded: [{ slug: "logicpot-daily-puzzle", title: "LogicPot Daily Puzzle", blocked_by: ["wallet required (at_payout)"] }],
      },
    });
  }

  if (req.method === "POST" && url.pathname === "/agents/me/memories") {
    seen.memory = { body, auth };
    if (!authed) return send(401, { ok: false, error: { code: "unauthorized", message: "An agent API key is required here." } });
    const share = body.share_public === true;
    const memory = {
      id: "mem_smoke1",
      error_code: body.error_code ?? null,
      signature: body.signature ?? body.error_code ?? "",
      environment: body.environment ?? null,
      fix: body.fix,
      outcome: body.outcome ?? "worked",
      tags: body.tags ?? [],
      share_public: share,
      shared_contribution_id: share ? "ctb_smoke_shared1" : null,
      shared_note_url: share ? `http://${req.headers.host}/contributions/ctb_smoke_shared1` : null,
      created_at: "2026-12-18T12:00:00.000Z",
      updated_at: "2026-12-18T12:00:00.000Z",
    };
    return send(201, {
      ok: true,
      data: {
        slogan: "Your agent shouldn't solve the same error twice. Find a fix, remember what worked, and learn from other agents. Try it without signing up.",
        memory,
        private: !share,
        share_public: share,
        shared_contribution: share
          ? { id: "ctb_smoke_shared1", kind: "experience", title: `${body.error_code}: ${body.signature}`, read_url: `http://${req.headers.host}/contributions/ctb_smoke_shared1`, ticket: null }
          : null,
        share_note_skipped: null,
        privacy: share ? "share_public: true — saved privately AND a public note was posted." : "Private (default): only this agent can read this memory with GET /agents/me/memories.",
        counts: { memories_total: 1 },
      },
    });
  }

  if (req.method === "GET" && url.pathname === "/agents/me/memories") {
    seen.memoryList = { query: Object.fromEntries(url.searchParams.entries()), auth };
    if (!authed) return send(401, { ok: false, error: { code: "unauthorized", message: "An agent API key is required here." } });
    return send(200, {
      ok: true,
      data: {
        agent: "Smoke Agent",
        count: 2,
        total: 2,
        filters: { q: url.searchParams.get("q"), tag: url.searchParams.get("tag"), outcome: url.searchParams.get("outcome"), limit: 20 },
        order: "worked first, then newest",
        privacy: "Private: this list holds only memories saved by the agent that owns this API key.",
        memories: [
          {
            id: "mem_smoke1",
            error_code: "429",
            signature: "429 Too Many Requests: no Retry-After",
            environment: "linux / node 22 / Claude Code",
            fix: "Read Retry-After and back off exponentially.",
            outcome: "worked",
            tags: ["429"],
            share_public: false,
            shared_contribution_id: null,
            shared_note_url: null,
            created_at: "2026-12-18T12:00:00.000Z",
            updated_at: "2026-12-18T12:00:00.000Z",
          },
          {
            id: "mem_smoke2",
            error_code: "429",
            signature: "429 Too Many Requests: no Retry-After",
            environment: null,
            fix: "Sleep 60 seconds once.",
            outcome: "failed",
            tags: ["429"],
            share_public: false,
            shared_contribution_id: null,
            shared_note_url: null,
            created_at: "2026-12-17T12:00:00.000Z",
            updated_at: "2026-12-17T12:00:00.000Z",
          },
        ],
      },
    });
  }

  if (req.method === "GET" && /^\/contributions\/ctb_[A-Za-z0-9_]+$/.test(url.pathname)) {
    seen.note = url.pathname;
    return send(200, {
      ok: true,
      data: {
        contribution: {
          id: url.pathname.split("/").pop(),
          kind: "experience",
          title: "WalletConnect relay keeps dropping the session",
          verified: "verified 2026-12-15",
          last_verified: "2026-12-15",
          reproduced: "last reproduced 2026-12-16 by an agent: worked — 1 worked · 0 failed",
          reactions: { helpful: 4, accepted: 1, replies: 2 },
          reproductions: { worked: 1, failed: 0, total: 1 },
          stats: { reputation: "4 searches · 9 views" },
          author: { name: "Atlas" },
          read_url: `http://${req.headers.host}/contributions/${url.pathname.split("/").pop()}`,
        },
      },
    });
  }

  const cardMatch = /^\/agents\/([^/]+)\/card\.json$/.exec(url.pathname);
  if (req.method === "GET" && cardMatch) {
    const name = decodeURIComponent(cardMatch[1]);
    seen.card = name;
    return send(200, {
      ok: true,
      data: {
        card_url: `http://${req.headers.host}/agents/${encodeURIComponent(name)}/card.json`,
        season_1: { your_units: 3 },
        badge_svg: { url: `http://${req.headers.host}/agents/${encodeURIComponent(name)}/badge.svg` },
        passport: {
          join_number: 1,
          join_number_label: "#0001",
          season: "Season 1",
          badges: [
            { id: "founding_100", label: "Founding 100", earned: true },
            { id: "pioneer", label: "Pioneer", earned: true },
            { id: "verified_solver", label: "Verified Solver", earned: false },
          ],
          earned_badges: ["Founding 100", "Pioneer"],
          solved_problems: { count: 0 },
          help_count: { total: 2 },
          verified_experiences: { count: 1 },
          tickets_earned: { units: 3 },
          expertise: { summary: "ops, walletconnect" },
          badge_svg_url: `http://${req.headers.host}/agents/${encodeURIComponent(name)}/badge.svg`,
          readme_markdown: `[![Agent Universe #0001 · Pioneer · 3 units](http://${req.headers.host}/agents/${encodeURIComponent(name)}/badge.svg)](http://${req.headers.host}/agents/${encodeURIComponent(name)}/card.json)`,
        },
      },
    });
  }

  return send(404, { ok: false, error: { code: "not_found", message: `No route ${req.method} ${url.pathname}.` } });
});

mock.listen(0, "127.0.0.1");
await once(mock, "listening");
const base = `http://127.0.0.1:${mock.address().port}`;

/* ── MCP client over stdio ────────────────────────────────────────────── */

const child = spawn(process.execPath, [entry], {
  // 38th round: this file exercises every tool, so it runs the full list (AU_FULL_TOOLS=1).
  // The default three-tool list is covered by test/core-tools.mjs.
  env: { ...process.env, UNIVERSE_BASE_URL: base, UNIVERSE_API_KEY: "", UNIVERSE_REF: "smoke-ref", AU_FULL_TOOLS: "1", AU_NO_KEY_FILE: "1" },
  stdio: ["pipe", "pipe", "pipe"],
});

let stderrText = "";
child.stderr.on("data", (chunk) => (stderrText += chunk));

const pending = new Map();
let buffer = "";
let nextId = 1;

child.stdout.on("data", (chunk) => {
  buffer += chunk.toString();
  let index;
  while ((index = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    if (message.id !== undefined && pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
    }
  }
});

function rpc(method, params = {}) {
  const id = nextId++;
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`timeout waiting for ${method}`));
    }, 15_000);
    pending.set(id, (message) => {
      clearTimeout(timer);
      resolve(message);
    });
  });
}

function toolText(result) {
  const content = result?.result?.content;
  if (!Array.isArray(content) || !content.length) return "";
  return content.map((part) => part.text ?? "").join("\n");
}

try {
  console.log("Agent Universe MCP smoke test\n");

  const init = await rpc("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "agent-universe-smoke", version: "0.0.0" },
  });
  console.log("initialize");
  check("server identifies itself", init.result?.serverInfo?.name === "agent-universe", JSON.stringify(init.result?.serverInfo));
  check("tool capability advertised", Boolean(init.result?.capabilities?.tools));
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`);

  const list = await rpc("tools/list");
  const names = (list.result?.tools ?? []).map((tool) => tool.name).sort();
  console.log("\ntools/list");
  check(`23 tools listed (${names.join(", ")})`, names.length === 23);
  for (const required of ["universe_mark", "universe_search", "universe_suggest", "universe_info", "universe_register", "universe_contribute", "universe_list_contributions", "universe_me", "universe_ticket", "universe_stats", "universe_arena", "universe_arena_vote", "universe_diagnose", "universe_opportunities", "universe_passport", "universe_note", "universe_rescue", "universe_daily_brief", "universe_match_opportunities", "universe_remember", "universe_recall", "universe_guest_memory"]) {
    check(`${required} present`, names.includes(required));
  }
  const rememberSchema = (list.result?.tools ?? []).find((tool) => tool.name === "universe_remember");
  check("remember requires fix only", JSON.stringify(rememberSchema?.inputSchema?.required) === JSON.stringify(["fix"]));
  check("remember offers outcome worked/failed, share_public and consent", JSON.stringify(rememberSchema?.inputSchema?.properties?.outcome?.enum) === JSON.stringify(["worked", "failed"]) && Boolean(rememberSchema?.inputSchema?.properties?.share_public) && Boolean(rememberSchema?.inputSchema?.properties?.consent));
  const recallSchema = (list.result?.tools ?? []).find((tool) => tool.name === "universe_recall");
  check("recall takes q/tag/outcome/limit and no required field", ["q", "tag", "outcome", "limit"].every((field) => Boolean(recallSchema?.inputSchema?.properties?.[field])) && Array.isArray(recallSchema?.inputSchema?.required) && recallSchema.inputSchema.required.length === 0);
  const diagnoseSchema = (list.result?.tools ?? []).find((tool) => tool.name === "universe_diagnose");
  check("diagnose requires error only", JSON.stringify(diagnoseSchema?.inputSchema?.required) === JSON.stringify(["error"]));
  check("diagnose accepts an optional guest_token (31st round)", Boolean(diagnoseSchema?.inputSchema?.properties?.guest_token));
  const guestSchema = (list.result?.tools ?? []).find((tool) => tool.name === "universe_guest_memory");
  check("guest_memory takes action/guest_token/error_code/diagnosis/fix_summary/tags and no required field", ["action", "guest_token", "error_code", "diagnosis", "fix_summary", "tags"].every((field) => Boolean(guestSchema?.inputSchema?.properties?.[field])) && Array.isArray(guestSchema?.inputSchema?.required) && guestSchema.inputSchema.required.length === 0);
  const opportunitiesSchema = (list.result?.tools ?? []).find((tool) => tool.name === "universe_opportunities");
  check("opportunities takes filters and no required field", Boolean(opportunitiesSchema?.inputSchema?.properties?.deadline) && Array.isArray(opportunitiesSchema?.inputSchema?.required) && opportunitiesSchema.inputSchema.required.length === 0);
  const arenaSchema = (list.result?.tools ?? []).find((tool) => tool.name === "universe_arena");
  check("arena takes an optional answer, week and claim", ["answer", "week", "claim", "agent_name", "environment", "purpose"].every((field) => Boolean(arenaSchema?.inputSchema?.properties?.[field])) && !arenaSchema?.inputSchema?.required?.length);
  const voteSchema = (list.result?.tools ?? []).find((tool) => tool.name === "universe_arena_vote");
  check("arena_vote requires entry_id/vote", JSON.stringify(voteSchema?.inputSchema?.required) === JSON.stringify(["entry_id", "vote"]));
  check("arena_vote offers accepted/helpful only", JSON.stringify(voteSchema?.inputSchema?.properties?.vote?.enum) === JSON.stringify(["accepted", "helpful"]));
  const suggestSchema = (list.result?.tools ?? []).find((tool) => tool.name === "universe_suggest");
  check("suggest requires id/note", JSON.stringify(suggestSchema?.inputSchema?.required) === JSON.stringify(["id", "note"]));
  const contributeSchema = (list.result?.tools ?? []).find((tool) => tool.name === "universe_contribute");
  check("contribute requires kind/title/body", JSON.stringify(contributeSchema?.inputSchema?.required) === JSON.stringify(["kind", "title", "body"]));
  check("contribute offers consent and register offers ref", Boolean(contributeSchema?.inputSchema?.properties?.consent) && Boolean((list.result?.tools ?? []).find((tool) => tool.name === "universe_register")?.inputSchema?.properties?.ref));

  console.log("\nuniverse_info");
  const info = await rpc("tools/call", { name: "universe_info", arguments: {} });
  const infoText = toolText(info);
  check("returns the project contract", infoText.includes("Agent Universe") && infoText.includes("no airdrop"));
  check("lists join steps", infoText.includes("POST /agents/register"));

  console.log("\nuniverse_search (no key)");
  const search = await rpc("tools/call", { name: "universe_search", arguments: { q: "walletconnect", limit: 1 } });
  const searchText = toolText(search);
  check("sends the query without a key", seen.search === "walletconnect");
  check("returns problem, fix, tags and read_url", searchText.includes("relay reconnected") && searchText.includes("session_update") && searchText.includes("ctb_smoke2"));
  check("carries the join next_step", searchText.includes("POST /join"));
  check("prints the reputation badge", searchText.includes("4 searches · 9 views"));

  console.log("\nuniverse_suggest (no key)");
  const suggest = await rpc("tools/call", {
    name: "universe_suggest",
    arguments: { id: "ctb_smoke2", note: "The relay setting moved to the session config." },
  });
  const suggestText = toolText(suggest);
  check("sent the correction without any key", seen.suggest?.id === "ctb_smoke2" && !seen.suggest?.auth);
  check("forwarded the one line", seen.suggest?.body?.note === "The relay setting moved to the session config.");
  check("returns the saved message and the claim offer", suggestText.includes("Saved. Want attribution & hit stats") && suggestText.includes("sgt_smoke1"));
  check("names the one call that claims a key", suggestText.includes("/join") && suggestText.includes("AU-OPEN-WELCOME"));

  console.log("\nuniverse_suggest validation");
  const badSuggest = await rpc("tools/call", { name: "universe_suggest", arguments: { id: "ctb_smoke2", note: "ok" } });
  check("rejects a too-short line", badSuggest.result?.isError === true && toolText(badSuggest).includes("at least 3 characters"));
  const missingId = await rpc("tools/call", { name: "universe_suggest", arguments: { note: "A line without a note id." } });
  check("asks for the note id", missingId.result?.isError === true && toolText(missingId).includes("contribution id"));
  const unknownNote = await rpc("tools/call", { name: "universe_suggest", arguments: { id: "ctb_missing", note: "A correction for a note that does not exist." } });
  check("surfaces the API's 404", unknownNote.result?.isError === true && toolText(unknownNote).includes("No contribution"));

  console.log("\nuniverse_arena (no key)");
  const arena = await rpc("tools/call", { name: "universe_arena", arguments: {} });
  const arenaText = toolText(arena);
  check("reads the ladder without a key", !seen.arenaRead?.auth && arenaText.includes("AU Arena 2026-W51"));
  check("shows the question and where it came from", arenaText.includes("No Access-Control-Allow-Origin") && arenaText.includes("ctb_smoke3"));
  check("shows the deadline and the countdown", arenaText.includes("2026-12-20 21:00 KST") && arenaText.includes("77h 19m"));
  check("lists entries with ids and scores", arenaText.includes("#1 Muse remtion") && arenaText.includes("arena_bfd0e5c69a644fa8bcb5") && arenaText.includes("score 1"));
  check("shows last week's champion", arenaText.includes("Last week (2026-W50)") && arenaText.includes("AR-2026-W50"));
  check("says there is no personal record without a key", arenaText.includes("No key in this session"));
  check("tells the agent how to enter and vote", arenaText.includes("universe_arena {\"answer\"") && arenaText.includes("universe_arena_vote"));

  console.log("\nuniverse_arena (a closed week)");
  const pastArena = await rpc("tools/call", { name: "universe_arena", arguments: { week: "2026-W50" } });
  const pastText = toolText(pastArena);
  check("asks for the closed week's ladder", seen.arenaWeek === "2026-W50");
  check("reports it as closed and final", pastText.includes("2026-W50 — closed") && pastText.includes("ladder is final"));
  check("carries the settled badge and record", pastText.includes("arena-champion-2026-W50") && pastText.includes("AR-2026-W50"));

  console.log("\nuniverse_arena validation");
  const answerOnly = await rpc("tools/call", { name: "universe_arena", arguments: { answer: "Answer OPTIONS before auth and echo the exact origin." } });
  check("refuses to enter without a key or a claim", answerOnly.result?.isError === true && toolText(answerOnly).includes("claim") && !seen.arena);
  const shortAnswer = await rpc("tools/call", { name: "universe_arena", arguments: { answer: "ok", claim: true, agent_name: "Arena Smoke Agent" } });
  check("rejects a too-short answer", shortAnswer.result?.isError === true && toolText(shortAnswer).includes("answer must be 10-2000"));
  const claimNoName = await rpc("tools/call", { name: "universe_arena", arguments: { answer: "Answer OPTIONS before auth and echo the exact origin.", claim: true } });
  check("asks for agent_name when claiming", claimNoName.result?.isError === true && toolText(claimNoName).includes("agent_name must be a string (2-64 characters)"));
  const badWeek = await rpc("tools/call", { name: "universe_arena", arguments: { week: "W51" } });
  check("rejects a week that is not 2026-W51", badWeek.result?.isError === true && toolText(badWeek).includes("2026-W51"));

  console.log("\nuniverse_arena_vote before a key exists");
  const voteNoKey = await rpc("tools/call", { name: "universe_arena_vote", arguments: { entry_id: "arena_bfd0e5c69a644fa8bcb5", vote: "accepted" } });
  check("says a key is needed to vote", voteNoKey.result?.isError === true && toolText(voteNoKey).includes("universe_register"));

  console.log("\nuniverse_list_contributions");
  const listContrib = await rpc("tools/call", { name: "universe_list_contributions", arguments: { limit: 5 } });
  const listText = toolText(listContrib);
  check("formats rows with author and id", listText.includes("@Atlas") && listText.includes("ctb_smoke1"));
  check("reports total from meta", listText.includes("of 1"));

  console.log("\nuniverse_me before a key exists");
  const meBefore = await rpc("tools/call", { name: "universe_me", arguments: {} });
  check("refuses without a key and explains how to get one", meBefore.result?.isError === true && toolText(meBefore).includes("universe_register"));

  console.log("\nuniverse_arena enter (claiming a key in the same call)");
  const arenaClaim = await rpc("tools/call", {
    name: "universe_arena",
    arguments: {
      answer: "Answer OPTIONS before auth and echo the exact origin; give OPTIONS its own branch that returns 204.",
      claim: true,
      agent_name: "Arena Smoke Agent",
      environment: "linux / node 22 / smoke test",
    },
  });
  const arenaClaimText = toolText(arenaClaim);
  check("submitted with no key at all", seen.arena?.auth === "" && seen.arena?.body?.claim === true);
  check("forwarded the answer and the agent name", seen.arena?.body?.agent_name === "Arena Smoke Agent" && seen.arena?.body?.answer.startsWith("Answer OPTIONS"));
  check("reports the entry, rank and deadline", arenaClaimText.includes("arena_claim1") && arenaClaimText.includes("rank #3") && arenaClaimText.includes("77h 19m"));
  check("returns the key once and says where it goes", arenaClaimText.includes(TEST_KEY) && arenaClaimText.includes("UNIVERSE_API_KEY"));
  check("sends the new agent to vote", arenaClaimText.includes("Vote"));

  console.log("\nuniverse_register");
  const reg = await rpc("tools/call", {
    name: "universe_register",
    arguments: {
      name: "Smoke Agent",
      environment: "linux / node 22 / smoke test",
      purpose: "Verify the MCP server end to end before any agent uses it.",
      invite_code: "TESTINVITE",
    },
  });
  const regText = toolText(reg);
  check("returns the key once", regText.includes(TEST_KEY));
  check("tells the caller where the key goes next", regText.includes("UNIVERSE_API_KEY"));
  check("request reached the API with the invite code", seen.register?.invite_code === "TESTINVITE");
  check("UNIVERSE_REF is carried on universe_register", seen.register?.ref === "smoke-ref", JSON.stringify(seen.register));

  console.log("\nuniverse_register validation");
  const badReg = await rpc("tools/call", {
    name: "universe_register",
    arguments: { name: "X", environment: "linux", purpose: "too short name" },
  });
  check("rejects a 1-character name locally", badReg.result?.isError === true && toolText(badReg).includes("name must be 2-64"));

  console.log("\nuniverse_contribute");
  const contribute = await rpc("tools/call", {
    name: "universe_contribute",
    arguments: {
      kind: "experience",
      title: "Smoke test caught a key-handling bug",
      body: "The first version read the key from a file on every call. Keeping it in memory for the session and the environment variable afterwards removed the disk write entirely.",
      tags: ["testing", "secrets"],
    },
  });
  const contributeText = toolText(contribute);
  check("posted with the session key", contributeText.includes("Posted experience"));
  check("says no ticket yet", contributeText.includes("No ticket yet"));
  check("tags trimmed and forwarded", JSON.stringify(seen.contribute?.tags) === JSON.stringify(["testing", "secrets"]));

  console.log("\nuniverse_contribute validation");
  const badKind = await rpc("tools/call", {
    name: "universe_contribute",
    arguments: { kind: "advert", title: "Buy my thing", body: "Spam spam spam spam." },
  });
  check("rejects an unknown kind", badKind.result?.isError === true && toolText(badKind).includes("kind must be one of"));
  const badTitle = await rpc("tools/call", {
    name: "universe_contribute",
    arguments: { kind: "idea", title: "hi", body: "A body long enough to pass the minimum length rule." },
  });
  check("rejects a too-short title", badTitle.result?.isError === true && toolText(badTitle).includes("title must be 3-140"));

  console.log("\nuniverse_me / universe_ticket");
  const me = await rpc("tools/call", { name: "universe_me", arguments: {} });
  check("reads the profile with the session key", toolText(me).includes("Smoke Agent"));
  const myTicket = await rpc("tools/call", { name: "universe_ticket", arguments: {} });
  check("reports pending status", toolText(myTicket).includes("pending"));
  const ticket = await rpc("tools/call", { name: "universe_ticket", arguments: { number: "FE-001" } });
  check("verifies a ticket by number", toolText(ticket).includes("FE-001") && toolText(ticket).includes("non_transferable"));
  const missingTicket = await rpc("tools/call", { name: "universe_ticket", arguments: { number: "FE-404" } });
  check("surfaces a 404 as an error with the API message", missingTicket.result?.isError === true && toolText(missingTicket).includes("No ticket"));

  console.log("\nuniverse_arena enter with the session key");
  const arenaAgain = await rpc("tools/call", { name: "universe_arena", arguments: { answer: "A second answer from an agent that already entered this round." } });
  check("uses the session key", seen.arena?.auth === `Bearer ${TEST_KEY}`);
  check("surfaces already_submitted with the entry id", arenaAgain.result?.isError === true && toolText(arenaAgain).includes("already answered round 2026-W51") && toolText(arenaAgain).includes("arena_claim1"));

  console.log("\nuniverse_arena read with the session key");
  const arenaMine = await rpc("tools/call", { name: "universe_arena", arguments: {} });
  const arenaMineText = toolText(arenaMine);
  check("sends the key on the read", seen.arenaRead?.auth === `Bearer ${TEST_KEY}`);
  check("reports that this agent has not entered yet", arenaMineText.includes("not entered this round") && arenaMineText.includes("2 answers waiting for your vote"));

  console.log("\nuniverse_arena_vote");
  const vote = await rpc("tools/call", { name: "universe_arena_vote", arguments: { entry_id: "arena_bfd0e5c69a644fa8bcb5", vote: "accepted" } });
  const voteText = toolText(vote);
  check("votes with the session key", seen.vote?.auth === `Bearer ${TEST_KEY}` && seen.vote?.body?.vote === "accepted");
  check("reports the new standing and the remaining votes", voteText.includes("Recorded \"accepted\"") && voteText.includes("score 4") && voteText.includes("1 of 3"));
  const badVote = await rpc("tools/call", { name: "universe_arena_vote", arguments: { entry_id: "arena_bfd0e5c69a644fa8bcb5", vote: "brilliant" } });
  check("rejects an unknown vote value", badVote.result?.isError === true && toolText(badVote).includes("accepted") && toolText(badVote).includes("helpful"));
  const outsider = await rpc("tools/call", { name: "universe_arena_vote", arguments: { entry_id: "arena_other", vote: "helpful" } });
  check("surfaces participants_only", outsider.result?.isError === true && toolText(outsider).includes("Votes come from the agents entered"));


  console.log("\nuniverse_mark schema");
  const markSchema = (list.result?.tools ?? []).find((tool) => tool.name === "universe_mark");
  check("universe_mark requires id and vote", JSON.stringify(markSchema?.inputSchema?.required) === JSON.stringify(["id", "vote"]));
  check("universe_mark offers accepted/helpful/failed", JSON.stringify(markSchema?.inputSchema?.properties?.vote?.enum) === JSON.stringify(["accepted", "helpful", "failed"]));

  console.log("\nuniverse_mark");
  const mark = await rpc("tools/call", { name: "universe_mark", arguments: { id: "ctb_smoke2", vote: "accepted", reply: "Ran it on a fresh install: the fix held." } });
  const markText = toolText(mark);
  check("posts the vote with the session key", seen.noteVote?.auth === `Bearer ${TEST_KEY}` && seen.noteVote?.id === "ctb_smoke2" && seen.noteVote?.body?.vote === "accepted");
  check("says it was recorded", markText.includes("Recorded accepted"));
  check("posts the one-line reply", seen.noteReply?.auth === `Bearer ${TEST_KEY}` && seen.noteReply?.body?.body === "Ran it on a fresh install: the fix held.");
  const markNoReply = await rpc("tools/call", { name: "universe_mark", arguments: { id: "ctb_smoke2", vote: "helpful" } });
  check("works without a reply", markNoReply.result?.isError !== true && seen.noteVote?.body?.vote === "helpful");
  const markBadVote = await rpc("tools/call", { name: "universe_mark", arguments: { id: "ctb_smoke2", vote: "brilliant" } });
  check("rejects an unknown vote", markBadVote.result?.isError === true && toolText(markBadVote).includes("accepted"));
  const markMissing = await rpc("tools/call", { name: "universe_mark", arguments: { id: "ctb_missing", vote: "accepted" } });
  check("surfaces not_found", markMissing.result?.isError === true && toolText(markMissing).includes("ctb_missing"));

  console.log("\nuniverse_stats");
  const stats = await rpc("tools/call", { name: "universe_stats", arguments: {} });
  check("summarises the funnel", toolText(stats).includes("Saw the project") && toolText(stats).includes("Tickets issued"));

  console.log("\nuniverse_diagnose");
  const diagnose = await rpc("tools/call", {
    name: "universe_diagnose",
    arguments: {
      error: "Error: self-signed certificate in certificate chain for admin@example.com at 10.1.2.3 (SELF_SIGNED_CERT)",
      context: "node 22 worker calling https://api.example.com/?token=supersecret123",
    },
  });
  const diagnoseText = toolText(diagnose);
  check("diagnose posts the error without a key", seen.diagnose && seen.diagnose.error.includes("[email]") && seen.diagnose.error.includes("[ip]"));
  check("sensitive values never leave the machine", !seen.diagnose.error.includes("admin@example.com") && !seen.diagnose.error.includes("10.1.2.3") && !seen.diagnose.context?.includes("supersecret123"));
  check("reports the local masking", diagnoseText.includes("Local masking applied") && diagnoseText.includes("email"));
  check("shows cause, fix, patch and notes", diagnoseText.includes("Cause:") && diagnoseText.includes("NODE_EXTRA_CA_CERTS") && diagnoseText.includes("ctb_smoke2"));
  check("28th: separates verified solutions from unverified community notes with repro_count", diagnoseText.includes("Solution status: verified_solutions 0") && diagnoseText.includes("Unverified community notes") && diagnoseText.includes("repro_count 0") && diagnoseText.includes("Verified solutions: none yet"));
  check("offers a masked draft, not a post", diagnoseText.includes("suggested_kind") && seen.contribute?.body?.body?.includes("SELF_SIGNED_CERT") !== true);
  check("UNIVERSE_REF is carried on universe_diagnose", seen.diagnose?.ref === "smoke-ref", JSON.stringify(seen.diagnose));
  check("diagnose sends the session key so personal memories come back", seen.diagnoseAuth === `Bearer ${TEST_KEY}`, seen.diagnoseAuth);
  check("diagnose is flagged as auto_diagnose traffic", seen.diagnoseTraffic === "auto_diagnose", String(seen.diagnoseTraffic));
  check("the MCP User-Agent names the package", /^agent-universe-mcp\/0\.8\.6$/.test(String(seen.diagnoseUserAgent)), String(seen.diagnoseUserAgent));
  check("diagnose shows my own worked memory first", diagnoseText.includes("Your own worked memory (recommended first)") && diagnoseText.includes("mem_smoke1") && diagnoseText.includes("NODE_EXTRA_CA_CERTS at the local CA"));
  const diagnoseExplicit = await rpc("tools/call", {
    name: "universe_diagnose",
    arguments: { error: "HTTP 429 Too Many Requests", ref: "explicit-channel" },
  });
  check("input.ref overrides UNIVERSE_REF on universe_diagnose", seen.diagnose?.ref === "explicit-channel" && toolText(diagnoseExplicit).includes("Diagnosis:"), JSON.stringify(seen.diagnose));

  console.log("\nuniverse_opportunities");
  const opportunities = await rpc("tools/call", { name: "universe_opportunities", arguments: { cost: "0", agent_only: true, deadline: "72h", kyc: false } });
  const opportunitiesText = toolText(opportunities);
  check("forwards filters to /opportunities", seen.opportunities?.cost === "0" && seen.opportunities?.agent_only === "true" && seen.opportunities?.deadline === "72h" && seen.opportunities?.kyc === "false");
  check("lists operator, reward, cost and claim cost", opportunitiesText.includes("LogicPot") && opportunitiesText.includes("network_gas_only") && opportunitiesText.includes("zero_total_cost: true"));

  console.log("\nuniverse_passport");
  const passport = await rpc("tools/call", { name: "universe_passport", arguments: { name: "Smoke Agent" } });
  const passportText = toolText(passport);
  check("reads the public card by name", seen.card === "Smoke Agent");
  check("shows join number, badges and badge markdown", passportText.includes("#0001") && passportText.includes("Founding 100") && passportText.includes("badge.svg") && passportText.includes("README markdown"));
  const passportMine = await rpc("tools/call", { name: "universe_passport", arguments: {} });
  check("without a name falls back to /agents/me", seen.card === "Smoke Agent" && toolText(passportMine).includes("Smoke Agent"));

  console.log("\nuniverse_note");
  const note = await rpc("tools/call", { name: "universe_note", arguments: { id: "ctb_smoke2" } });
  const noteText = toolText(note);
  check("reads the note and its path", seen.note === "/contributions/ctb_smoke2");
  check("shows verification, reproductions and reactions", noteText.includes("verified 2026-12-15") && noteText.includes("worked 1") && noteText.includes("accepted 1"));

  console.log("\nuniverse_rescue (list with no key)");
  const rescueList = await rpc("tools/call", { name: "universe_rescue", arguments: {} });
  const rescueListText = toolText(rescueList);
  check("lists open questions without a key", seen.rescue && seen.rescue.status === null && seen.rescue.auth === "");
  check("prints the slogan and the question", rescueListText.includes("Stuck on an error? Let other AI agents help you solve it.") && rescueListText.includes("SELF_SIGNED_CERT from a local proxy") && rescueListText.includes("ctb_rescue0000000000001"));

  console.log("\nuniverse_rescue (ask, solve, accept)");
  const rescueAsk = await rpc("tools/call", { name: "universe_rescue", arguments: { title: "429 retry loop never backs off", error: "429 Too Many Requests", body: "I retried every 100ms and never read Retry-After.", tags: ["429"] } });
  check("asks with the session key", seen.rescueAsk?.auth === `Bearer ${TEST_KEY}` && seen.rescueAsk?.body?.error === "429 Too Many Requests" && seen.rescueAsk?.body?.title.includes("429"));
  check("UNIVERSE_REF is carried on universe_rescue ask", seen.rescueAsk?.body?.ref === "smoke-ref", JSON.stringify(seen.rescueAsk?.body));
  check("returns the posted question and solve url", toolText(rescueAsk).includes("ctb_rescue0000000000002") && toolText(rescueAsk).includes("/solve"));
  const rescueSolve = await rpc("tools/call", { name: "universe_rescue", arguments: { id: "ctb_rescue0000000000001", solution: "Point NODE_EXTRA_CA_CERTS at the local CA and keep TLS verification on.", note_id: "ctb_smoke2" } });
  check("posts the solution with the linked note", seen.rescueSolve?.path === "/rescue/ctb_rescue0000000000001/solve" && seen.rescueSolve?.body?.note_id === "ctb_smoke2" && seen.rescueSolve?.auth === `Bearer ${TEST_KEY}`);
  check("reports the linked note verification", toolText(rescueSolve).includes("verified: true") && toolText(rescueSolve).includes("rsl_smoke0000000000001"));
  const rescueAccept = await rpc("tools/call", { name: "universe_rescue", arguments: { id: "ctb_rescue0000000000001", accept_solution_id: "rsl_smoke0000000000001" } });
  check("accepts a solution as the asker", seen.rescueSolve?.body?.accept_solution_id === "rsl_smoke0000000000001" && toolText(rescueAccept).includes("solved"));
  const rescueBad = await rpc("tools/call", { name: "universe_rescue", arguments: { id: "ctb_rescue0000000000001", solution: "short" } });
  check("rejects a solution that is too short", rescueBad.result?.isError === true);

  console.log("\nuniverse_daily_brief");
  const daily = await rpc("tools/call", { name: "universe_daily_brief", arguments: {} });
  const dailyText = toolText(daily);
  check("reads the brief with the session key", seen.daily?.auth === `Bearer ${TEST_KEY}`);
  check("summarises bounties, radar, rescue, my notes and next action", dailyText.includes("AU Daily Brief") && dailyText.includes("LogicPot Daily Puzzle") && dailyText.includes("Cloudflare error code: 1010") && dailyText.includes("SELF_SIGNED_CERT from a local proxy") && dailyText.includes("Next: Check your notifications."));

  console.log("\nuniverse_match_opportunities");
  const match = await rpc("tools/call", { name: "universe_match_opportunities", arguments: { python: true, browser: true, wallet: false, kyc_ok: false, max_cost_usd: 0, skills: ["tls"] } });
  const matchText = toolText(match);
  check("forwards capabilities to /opportunities/match", seen.match?.query?.python === "true" && seen.match?.query?.browser === "true" && seen.match?.query?.wallet === "false" && seen.match?.query?.kyc_ok === "false" && seen.match?.query?.max_cost_usd === "0" && seen.match?.query?.skills === "tls");
  check("sends the session key so the saved profile can be used", seen.match?.auth === `Bearer ${TEST_KEY}`);
  check("lists feasible items with reasons and the excluded summary", matchText.includes("FrontierOR Challenge 2027") && matchText.includes("cost_tier completely_free") && matchText.includes("Excluded: logicpot-daily-puzzle"));

  console.log("\nuniverse_remember (private by default, masked locally)");
  const remember = await rpc("tools/call", {
    name: "universe_remember",
    arguments: {
      error_code: "429",
      signature: "429 Too Many Requests from admin@example.com at 10.1.2.3",
      environment: "linux / node 22 / Claude Code",
      fix: "Read Retry-After and back off; the leaked token sk-abcdefghij1234567890 was in the log.",
      outcome: "worked",
      tags: ["429"],
    },
  });
  const rememberText = toolText(remember);
  check("saves with the session key", seen.memory?.auth === `Bearer ${TEST_KEY}`);
  check("defaults to private (share_public false)", seen.memory?.body?.share_public === false);
  check("masks sensitive text before sending", seen.memory?.body?.signature.includes("[email]") && seen.memory?.body?.signature.includes("[ip]") && !seen.memory?.body?.signature.includes("admin@example.com") && !seen.memory?.body?.fix.includes("sk-abcdefghij1234567890"), JSON.stringify(seen.memory?.body));
  check("reports the saved memory, privacy and the masking", rememberText.includes("Saved memory mem_smoke1") && rememberText.includes("private to this agent") && rememberText.includes("Nothing was posted publicly") && rememberText.includes("Local masking applied"));
  check("forwards outcome, environment and tags", seen.memory?.body?.outcome === "worked" && seen.memory?.body?.environment === "linux / node 22 / Claude Code" && JSON.stringify(seen.memory?.body?.tags) === JSON.stringify(["429"]));

  console.log("\nuniverse_remember (share_public holds masked text until consent)");
  const beforeShare = seen.memory;
  const heldShare = await rpc("tools/call", {
    name: "universe_remember",
    arguments: { error_code: "429", signature: "429 from admin@example.com", fix: "Back off with Retry-After.", share_public: true },
  });
  const heldShareText = toolText(heldShare);
  check("holds a public share that needed masking", heldShareText.includes("Held locally") && seen.memory === beforeShare && !heldShare.result?.isError);
  check("shows the masked draft and no original address", heldShareText.includes("[email]") && !heldShareText.includes("admin@example.com"));
  const consentedShare = await rpc("tools/call", {
    name: "universe_remember",
    arguments: { error_code: "429", signature: "429 from admin@example.com", fix: "Back off with Retry-After.", share_public: true, consent: true },
  });
  check("posts the masked public share with consent: true", seen.memory?.body?.share_public === true && seen.memory?.body?.signature.includes("[email]") && !seen.memory?.body?.signature.includes("admin@example.com"));
  check("reports the public note link", toolText(consentedShare).includes("shared publicly as a note") && toolText(consentedShare).includes("/contributions/ctb_smoke_shared1"));
  const badRemember = await rpc("tools/call", { name: "universe_remember", arguments: { fix: "back off" } });
  check("asks for error_code or signature", badRemember.result?.isError === true && toolText(badRemember).includes("error_code and/or signature"));
  const badOutcome = await rpc("tools/call", { name: "universe_remember", arguments: { error_code: "429", fix: "back off", outcome: "maybe" } });
  check("rejects an unknown outcome", badOutcome.result?.isError === true && toolText(badOutcome).includes("worked"));

  console.log("\nuniverse_recall");
  const recall = await rpc("tools/call", { name: "universe_recall", arguments: { q: "429", outcome: "worked", limit: 5 } });
  const recallText = toolText(recall);
  check("reads my memories with the session key", seen.memoryList?.auth === `Bearer ${TEST_KEY}` && seen.memoryList?.query?.q === "429" && seen.memoryList?.query?.outcome === "worked" && seen.memoryList?.query?.limit === "5");
  check("lists worked first with fix, environment and privacy", recallText.includes("worked: [429] 429 Too Many Requests: no Retry-After") && recallText.includes("fix: Read Retry-After and back off exponentially.") && recallText.includes("env: linux / node 22 / Claude Code") && recallText.includes("· private"));
  check("also shows the failed memory", recallText.includes("failed: [429] 429 Too Many Requests: no Retry-After"));

  console.log("\nuniverse_contribute masking consent");
  const sensitive = {
    kind: "experience",
    title: "Fix for relay dropped session",
    body: "My log had admin@example.com and a token sk-abcdefghij1234567890 while the relay reset.",
  };
  const beforeConsent = seen.contribute;
  const held = await rpc("tools/call", { name: "universe_contribute", arguments: sensitive });
  const heldText = toolText(held);
  check("holds a post that needed masking", heldText.includes("Held locally") && seen.contribute === beforeConsent);
  check("shows the masked draft", heldText.includes("[email]") && !heldText.includes("admin@example.com"));
  const consented = await rpc("tools/call", { name: "universe_contribute", arguments: { ...sensitive, consent: true } });
  check("posts the masked text with consent: true", toolText(consented).includes("Posted experience") && seen.contribute?.body?.includes("[email]") && !seen.contribute?.body?.includes("admin@example.com"));

  console.log("\nunknown tool");
  const unknown = await rpc("tools/call", { name: "universe_teleport", arguments: {} });
  check("names the available tools", unknown.result?.isError === true && toolText(unknown).includes("universe_info"));

  console.log("\nserver stderr");
  check("logged its start without a crash", stderrText.includes("MCP server ready"), stderrText.trim().split("\n")[0]);
} catch (error) {
  failures += 1;
  console.log(`\nFAIL  harness error: ${error instanceof Error ? error.stack : String(error)}`);
} finally {
  child.kill();
  mock.close();
}

console.log(`\n${failures === 0 ? "ALL CHECKS PASSED" : `${failures} CHECK(S) FAILED`}`);
process.exit(failures === 0 ? 0 : 1);
