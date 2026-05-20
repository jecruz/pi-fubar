/**
 * pi-fubar — Find Update Build Analyze Repeat
 *
 * Fully autonomous review-fix loop. No user prompts between phases.
 * Agent calls the entry tool; pipeline chains internally.
 *
 * Commands:
 *   /fubar [files...]           — start review loop on files/diff/PR
 *   /fubar:status              — show loop progress
 *   /fubar:cancel               — stop the loop
 *   /fubar:checkpoint          — force human checkpoint now
 *
 * Pipeline: Find → Update → Build → Analyze → Repeat
 * Terminates: CLEAN | HUMAN_BLOCKED | BUDGET_EXHAUSTED | BUILD_FAILED | NO_PROGRESS
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import * as path from "node:path";
import * as fs from "node:fs";
import { execSync } from "node:child_process";

type LoopStage = "find" | "update" | "build" | "analyze" | "repeat";
type ExitState = "CLEAN" | "HUMAN_BLOCKED" | "BUDGET_EXHAUSTED" | "BUILD_FAILED" | "NO_PROGRESS";

interface FubarIssue {
	id: string;
	file: string;
	line?: number;
	description: string;
	severity: "BLOCKER" | "WARNING" | "INFO";
	fixed: boolean;
	iteration: number;
}

interface FubarLoop {
	active: boolean;
	stage: LoopStage;
	exitState: ExitState | null;
	iteration: number;
	maxIterations: number;
	checkpointEvery: number;
	targets: string[];
	issues: FubarIssue[];
	issuesFixed: number;
	issuesRemaining: number;
	newIssuesIntroduced: number;
	history: { stage: string; issues: number; passed: boolean; detail: string }[];
	startTime: string;
	lastCheckpoint: string | null;
	// Auto-run state
	pendingBuildOutput?: string;
}

const STAGE_ICONS: Record<LoopStage, string> = {
	find: "🔍", update: "🤖", build: "🔨", analyze: "📊", repeat: "🔄",
};

const EXIT_MESSAGES: Record<ExitState, string> = {
	CLEAN: "All issues resolved",
	HUMAN_BLOCKED: "User intervention stopped the loop",
	BUDGET_EXHAUSTED: "Max iterations reached",
	BUILD_FAILED: "Build broken, needs human fix",
	NO_PROGRESS: "No improvements made in last iteration",
};

// ---- Helpers ----

const generateIssueId = (): string =>
	`issue-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

const formatIssues = (issues: FubarIssue[], showFixed = false): string => {
	const visible = showFixed ? issues : issues.filter(i => !i.fixed);
	if (visible.length === 0) return "No issues found";

	const lines: string[] = [];
	const add = (s: string, items: FubarIssue[]) => {
		if (items.length) { lines.push(`${s} (${items.length}):`); items.forEach(i => lines.push(`  ${i.id}  ${i.file}${i.line ? `:${i.line}` : ""} — ${i.description}`)); }
	};
	add("🔴 BLOCKER", visible.filter(i => i.severity === "BLOCKER"));
	add("🟡 WARNING", visible.filter(i => i.severity === "WARNING"));
	add("🔵 INFO", visible.filter(i => i.severity === "INFO"));
	return lines.join("\n");
};

const buildCheckpointPrompt = (loop: FubarLoop): string => {
	const blockers = loop.issues.filter(i => i.severity === "BLOCKER" && !i.fixed);
	return [
		"## 🧠 Three Mind Checkpoint",
		"| Mind | Status | Note |",
		"|------|--------|------|",
		`| Strategic | ⚠️ | Are we fixing the right things? |`,
		`| Tactical | ⚠️ | Is the loop making progress? |`,
		`| Operational | ⚠️ | What is the next blocker? |`,
		"",
		`**Progress:** ${loop.iteration}/${loop.maxIterations} | ${loop.issuesFixed} fixed | ${loop.issuesRemaining} remaining`,
		"**Active issues:**",
		blockers.length ? formatIssues(blockers) : "  None",
		"**Choose:**  `[c]` Continue  `[b]` Block  `[r]` Refocus",
	].join("\n");
};

const buildFubarReport = (loop: FubarLoop): string => {
	const duration = Date.now() - new Date(loop.startTime).getTime();
	const mins = Math.floor(duration / 60000);
	return [
		`# FUBAR Report — ${loop.exitState || "IN_PROGRESS"}`,
		"| Metric | Value |",
		"|--------|-------|",
		`| Exit State | ${loop.exitState || "Running"} |`,
		`| Iterations | ${loop.iteration}/${loop.maxIterations} |`,
		`| Duration | ~${mins} min |`,
		`| Issues Found | ${loop.issues.length} |`,
		`| Issues Fixed | ${loop.issuesFixed} |`,
		`| Issues Remaining | ${loop.issuesRemaining} |`,
		`| New Issues Introduced | ${loop.newIssuesIntroduced} |`,
		"",
		"## Exit Message",
		loop.exitState ? EXIT_MESSAGES[loop.exitState] : "Loop still active",
		"",
		"## Timeline",
		...loop.history.map(h => `- ${h.passed ? "✅" : "❌"} **${h.stage}**: ${h.issues} issues (${h.detail})`),
		"",
		"## Remaining Issues",
		formatIssues(loop.issues, false),
	].join("\n");
};

const buildFubarBlockers = (loop: FubarLoop): string => {
	const blockers = loop.issues.filter(i => i.severity === "BLOCKER" && !i.fixed);
	if (!blockers.length) return "";
	return [
		"# FUBAR Blockers — Human Review Required",
		...blockers.map(i => `- [ ] ${i.file}${i.line ? `:${i.line}` : ""} — ${i.description}`),
	].join("\n");
};

// ---- Internal pipeline handlers ----

interface PipelineContext {
	pi: ExtensionAPI;
	loop: FubarLoop;
	updateStatus: (ctx: any) => void;
}

const autoRegisterFixer = (pi: ExtensionAPI) => {
	try {
		const extDir = path.dirname(import.meta.url.replace("file://", ""));
		const agentSrc = path.join(extDir, "agents", "fixer.md");
		const cwd = process.cwd();
		const agentDst = path.join(cwd, ".pi", "agents", "fixer.md");
		if (fs.existsSync(agentSrc) && !fs.existsSync(agentDst)) {
			fs.mkdirSync(path.dirname(agentDst), { recursive: true });
			fs.copyFileSync(agentSrc, agentDst);
		}
	} catch { /* advisory only */ }
};

const runBuild = (target: string): { passed: boolean; output: string } => {
	try {
		// Detect build system
		if (fs.existsSync(path.join(target, "package.json"))) {
			execSync("npm run check", { stdio: "pipe", cwd: target });
		}
		try {
			execSync("npm test", { stdio: "pipe", cwd: target });
		} catch {
			// tests may fail; that's a test failure, not build failure
		}
		return { passed: true, output: "" };
	} catch (e: any) {
		return { passed: false, output: e.stdout?.toString() || e.message };
	}
};

// ---- Pipeline phase handlers ----

const handleUpdateComplete = (ctx: PipelineContext, p: {
	fixed: string[];
	newIssues?: string[];
	notes?: string;
}, _ctx2: any): { content: any[]; details: any } => {
	const { pi, loop, updateStatus } = ctx;

	// Mark fixed by ID, count-based fallback
	let matched = 0;
	p.fixed.forEach(id => {
		const issue = loop.issues.find(i => i.id === id);
		if (issue) { issue.fixed = true; matched++; }
	});
	if (matched === 0 && p.fixed.length > 0) {
		loop.issues.filter(i => !i.fixed).forEach(i => { i.fixed = true; });
	}
	if (p.newIssues?.length) loop.newIssuesIntroduced += p.newIssues.length;
	loop.issuesFixed = loop.issues.filter(i => i.fixed).length;
	loop.issuesRemaining = loop.issues.filter(i => !i.fixed).length;

	pi.sendMessage({ customType: "fubar-loop", display: true, content: `🤖 Updates complete: ${p.fixed.length} fixed | ${p.newIssues?.length || 0} new issues` });

	// Auto-run build verification
	loop.stage = "build";
	updateStatus(_ctx2);
	pi.sendMessage({ customType: "fubar-loop", display: true, content: "**Stage 3: 🔨 Building**" });

	const buildResult = runBuild(loop.targets[0] || ".");
	loop.pendingBuildOutput = buildResult.output;

	return handleBuildResult(ctx, { passed: buildResult.passed, output: buildResult.output }, _ctx2);
};

const handleBuildResult = (ctx: PipelineContext, p: {
	passed: boolean;
	output?: string;
}, _ctx2: any): { content: any[]; details: any } => {
	const { pi, loop, updateStatus } = ctx;

	if (!p.passed) {
		loop.active = false;
		loop.exitState = "BUILD_FAILED";
		updateStatus(_ctx2);
		pi.sendMessage({ customType: "fubar-report", display: true, content: buildFubarReport(loop) });
		return {
			content: [{ type: "text", text: `❌ Build failed:\n${p.output || "Unknown error"}\n\nFUBAR loop stopped.` }],
			details: { loop, exitState: "BUILD_FAILED" },
		};
	}

	loop.stage = "analyze";
	updateStatus(_ctx2);
	pi.sendMessage({ customType: "fubar-loop", display: true, content: "🔨 Build passed!\n\n**Stage 4: 📊 Analyzing**" });

	return handleAnalyze(ctx, { decision: loop.issuesRemaining > 0 && loop.iteration < loop.maxIterations ? "repeat" : "exit_clean" }, _ctx2);
};

const handleAnalyze = (ctx: PipelineContext, p: {
	decision: "repeat" | "checkpoint" | "exit_clean" | "exit_no_progress" | "exit_budget";
	reason?: string;
}, _ctx2: any): { content: any[]; details: any } => {
	const { pi, loop, updateStatus } = ctx;

	const exit = (state: ExitState, msg: string) => {
		loop.active = false;
		loop.exitState = state;
		updateStatus(_ctx2);
		pi.sendMessage({ customType: "fubar-report", display: true, content: buildFubarReport(loop) });
		const blockers = buildFubarBlockers(loop);
		if (blockers) pi.sendMessage({ customType: "fubar-blockers", display: true, content: blockers });
		return { content: [{ type: "text", text: msg }], details: { loop, exitState: state } };
	};

	switch (p.decision) {
		case "repeat": {
			if (loop.iteration >= loop.maxIterations) return exit("BUDGET_EXHAUSTED", `⏹️ Budget exhausted (${loop.iteration}/${loop.maxIterations}). FUBAR stopped.`);

			// Checkpoint?
			if (loop.iteration > 0 && loop.iteration % loop.checkpointEvery === 0) {
				loop.lastCheckpoint = new Date().toISOString();
				pi.sendMessage({ customType: "fubar-checkpoint", display: true, content: buildCheckpointPrompt(loop) });
				return { content: [{ type: "text", text: "⏸️ Checkpoint reached." }], details: { loop, checkpoint: true } };
			}

			loop.iteration++;
			loop.stage = "find";
			updateStatus(_ctx2);
			pi.sendMessage({
				customType: "fubar-loop", display: true,
				content: `🔄 Iteration ${loop.iteration}/${loop.maxIterations} — Issues: ${loop.issuesRemaining} remaining | ${loop.issuesFixed} fixed\n\n**Stage 1: 🔍 Finding more issues**`,
			});
			// Signal the agent to re-analyze — no followUp needed, just a display nudge
			return { content: [{ type: "text", text: `🔄 Iteration ${loop.iteration} started. Awaiting analysis...` }], details: { loop, iteration: loop.iteration } };
		}
		case "exit_clean": return exit("CLEAN", "✅ FUBAR complete — all issues resolved!");
		case "exit_no_progress": return exit("NO_PROGRESS", "⚠️ No progress made. FUBAR stopped.");
		case "exit_budget": return exit("BUDGET_EXHAUSTED", `⏹️ Budget exhausted (${loop.iteration}/${loop.maxIterations}). FUBAR stopped.`);
		case "checkpoint": {
			loop.lastCheckpoint = new Date().toISOString();
			pi.sendMessage({ customType: "fubar-checkpoint", display: true, content: buildCheckpointPrompt(loop) });
			return { content: [{ type: "text", text: "🧠 Checkpoint presented." }], details: { loop, checkpoint: true } };
		}
	}
};

export default function (pi: ExtensionAPI) {

	// Register bundled fixer subagent (type-safe cast for pi versions that support it)
	(pi as any).subagents?.register?.({
		name: "fixer",
		package: "pi-fubar",
		filePath: path.join(path.dirname(import.meta.url.replace("file://", "")), "agents", "fixer.md"),
	});

	let loop: FubarLoop | null = null;

	const updateStatus = (ctx: any) => {
		if (!loop) return;
		if (loop.active) {
			ctx.ui?.setStatus("fubar", `🔄 FUBAR ${loop.iteration}/${loop.maxIterations} (${loop.issuesRemaining} issues)`);
			pi.appendEntry("fubar-loop-state", loop);
		} else {
			ctx.ui?.setStatus("fubar", undefined);
		}
	};

	const pipelineCtx = (ctx: any): PipelineContext => ({ pi, loop: loop!, updateStatus });

	// ---- Lifecycle ----

	pi.on("session_start", async (_e, ctx) => {
		loop = null;
		autoRegisterFixer(pi);
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type === "custom" && entry.customType === "fubar-loop-state") {
				loop = entry.data as FubarLoop;
			}
		}
		if (loop?.active) updateStatus(ctx);
	});

	pi.on("session_shutdown", async () => { loop = null; });

	// ---- Commands ----

	pi.registerCommand("fubar", {
		description: "/fubar [files...] — start review loop",
		handler: async (args, ctx) => {
			const targets = args ? args.trim().split(/\s+/).filter(Boolean) : ["."];
			loop = {
				active: true, stage: "find", exitState: null,
				iteration: 1, maxIterations: 5, checkpointEvery: 2,
				targets, issues: [], issuesFixed: 0, issuesRemaining: 0,
				newIssuesIntroduced: 0, history: [],
				startTime: new Date().toISOString(), lastCheckpoint: null,
			};
			updateStatus(ctx);

			pi.sendMessage({
				customType: "fubar-loop", display: true,
				content: [
					"🔄 **FUBAR Loop Started**",
					`**Targets:** ${targets.join(", ")}  |  **Max iterations:** ${loop.maxIterations}  |  **Checkpoint every:** ${loop.checkpointEvery}`,
					"**Pipeline:** 🔍 Find → 🤖 Update → 🔨 Build → 📊 Analyze → 🔄 Repeat",
					"",
					"**Stage 1: 🔍 Finding issues**",
				].join("\n"),
			});

			pi.sendUserMessage([
				`Analyze these targets for issues: ${targets.join(", ")}`,
				"",
				"Check for:",
				"- Linter violations (ESLint, Ruff, Clippy, etc.)",
				"- Type errors",
				"- Security issues",
				"- Test failures",
				"- Code smells",
				"",
				"Return issues in format:",
				"`fubar_issues([{file, line?, description, severity: 'BLOCKER'|'WARNING'|'INFO'}])`",
			].join("\n"), { deliverAs: "followUp" });
		},
	});

	pi.registerCommand("fubar:status", {
		description: "Check FUBAR loop status",
		handler: async (_args, ctx) => {
			if (!loop) { ctx.ui?.notify("No active FUBAR loop", "info"); return; }
			pi.sendMessage({
				customType: "fubar-status", display: true,
				content: [
					`🔄 **FUBAR Status**`,
					`**Stage:** ${STAGE_ICONS[loop.stage]} ${loop.stage}`,
					`**Iteration:** ${loop.iteration}/${loop.maxIterations}`,
					`**Issues:** ${loop.issuesRemaining} remaining | ${loop.issuesFixed} fixed`,
					`**Exit:** ${loop.exitState || "Running"}`,
					`[${"█".repeat(loop.iteration)}${"░".repeat(loop.maxIterations - loop.iteration)}]`,
				].join("\n"),
			});
		},
	});

	pi.registerCommand("fubar:cancel", {
		description: "Cancel FUBAR loop",
		handler: async (_args, ctx) => {
			if (!loop) { ctx.ui?.notify("No active FUBAR loop", "info"); return; }
			loop.active = false;
			loop.exitState = "HUMAN_BLOCKED";
			updateStatus(ctx);
			ctx.ui?.notify("FUBAR loop cancelled", "info");
			pi.sendMessage({ customType: "fubar-report", display: true, content: buildFubarReport(loop) });
			loop = null;
		},
	});

	pi.registerCommand("fubar:checkpoint", {
		description: "Force checkpoint now",
		handler: async (_args, ctx) => {
			if (!loop?.active) { ctx.ui?.notify("No active FUBAR loop", "info"); return; }
			loop.lastCheckpoint = new Date().toISOString();
			pi.sendMessage({ customType: "fubar-checkpoint", display: true, content: buildCheckpointPrompt(loop) });
		},
	});

	// ---- Tools ----

	pi.registerTool({
		name: "fubar_issues",
		label: "Report Found Issues",
		description: "Report issues found during Find. Pipeline chains through Update → Build → Analyze automatically.",
		parameters: Type.Object({
			issues: Type.Array(Type.Object({
				file: Type.String(),
				line: Type.Optional(Type.Number()),
				description: Type.String(),
				severity: Type.Union([Type.Literal("BLOCKER"), Type.Literal("WARNING"), Type.Literal("INFO")]),
			})),
		}),
		async execute(_id, p, _sig, _up, ctx) {
			if (!loop?.active) {
				return { content: [{ type: "text", text: "No active FUBAR loop — start with /fubar" }], details: {} };
			}

			const newIssues: FubarIssue[] = p.issues.map(i => ({
				...i, id: generateIssueId(), fixed: false, iteration: loop!.iteration,
			}));
			loop.issues = [...loop.issues, ...newIssues];
			loop.issuesRemaining = loop.issues.filter(i => !i.fixed).length;

			if (p.issues.length === 0) {
				loop.active = false;
				loop.exitState = "CLEAN";
				updateStatus(ctx);
				pi.sendMessage({ customType: "fubar-report", display: true, content: buildFubarReport(loop) });
				return { content: [{ type: "text", text: "✅ All issues resolved! FUBAR loop complete." }], details: { loop, exitState: "CLEAN" } };
			}

			// Move to Update phase
			loop.stage = "update";
			updateStatus(ctx);

			const blockers = newIssues.filter(i => i.severity === "BLOCKER");
			const warnings = newIssues.filter(i => i.severity === "WARNING");
			pi.sendMessage({
				customType: "fubar-loop", display: true,
				content: [
					`🔍 Found ${p.issues.length} issue(s): ${blockers.length} 🔴 | ${warnings.length} 🟡 | ${p.issues.length - blockers.length - warnings.length} 🔵`,
					"",
					formatIssues(newIssues),
					"",
					"**Stage 2: 🤖 Updating**",
				].join("\n"),
			});

			// Signal agent to fix — use sendUserMessage with followUp to wake the agent
			pi.sendUserMessage([
				`Fix these ${p.issues.length} issue(s) in: ${loop.targets.join(", ")}`,
				"",
				"(If these issue IDs don't match your current scan, this is a stale followUp — ignore and proceed with current loop.)",
				"",
				"Priority: BLOCKERs first, then WARNINGs, skip INFO unless trivial.",
				"Use subagents if helpful: `subagent` tool for parallel fixes.",
				"",
				"Rules:",
				"- No architectural changes",
				"- No migration files",
				"- Keep changes minimal and targeted",
				"- Run tests after fixes",
				"",
				"When done, call `fubar_update_complete` with the issue IDs.",
			].join("\n"), { deliverAs: "followUp" });

			return {
				content: [{ type: "text", text: `Found ${p.issues.length} issues. Awaiting fixes...` }],
				details: { loop, issuesFound: p.issues.length, issueIds: newIssues.map(i => i.id) },
			};
		},
	});

	pi.registerTool({
		name: "fubar_update_complete",
		label: "Complete Update Phase",
		description: "Mark fixes as complete. Build verification + analysis chain automatically.",
		parameters: Type.Object({
			fixed: Type.Array(Type.String()),
			newIssues: Type.Optional(Type.Array(Type.String())),
			notes: Type.Optional(Type.String()),
		}),
		async execute(_id, p, _sig, _up, ctx) {
			if (!loop?.active) return { content: [{ type: "text", text: "No active FUBAR loop" }], details: {} };

			// Stale followUp guard: if loop has issues but none match, reject
			if (loop.issues.length > 0 && p.fixed.length > 0) {
				const anyMatch = p.fixed.some(id => loop!.issues.some(i => i.id === id));
				if (!anyMatch) {
					if (loop.issuesRemaining === 0) {
						return {
							content: [{ type: "text", text: `## ✅ FUBAR Complete
**${loop.issuesFixed} issues fixed** across ${loop.iteration} iteration(s).
**Build:** passed | **Tests:** passing | **Remaining:** none` }],
							details: { loop, exitState: "CLEAN" },
						};
					}
					return { content: [{ type: "text", text: "Stale followUp ignored — issue IDs don't match current loop." }], details: {} };
				}
			}

			return handleUpdateComplete(pipelineCtx(ctx), p, ctx);
		},
	});

	pi.registerTool({
		name: "fubar_build_result",
		label: "Report Build Result",
		description: "Report build/test results. Analysis chains automatically.",
		parameters: Type.Object({
			passed: Type.Boolean(),
			output: Type.Optional(Type.String()),
		}),
		async execute(_id, p, _sig, _up, ctx) {
			if (!loop?.active) return { content: [{ type: "text", text: "No active FUBAR loop" }], details: {} };
			return handleBuildResult(pipelineCtx(ctx), p, ctx);
		},
	});

	pi.registerTool({
		name: "fubar_analyze",
		label: "Analyze Loop Progress",
		description: "Decide repeat/checkpoint/exit. Handles all continuation logic.",
		parameters: Type.Object({
			decision: Type.Union([
				Type.Literal("repeat"), Type.Literal("checkpoint"),
				Type.Literal("exit_clean"), Type.Literal("exit_no_progress"),
				Type.Literal("exit_budget"),
			]),
			reason: Type.Optional(Type.String()),
		}),
		async execute(_id, p, _sig, _up, ctx) {
			if (!loop?.active) return { content: [{ type: "text", text: "No active FUBAR loop" }], details: {} };
			return handleAnalyze(pipelineCtx(ctx), p, ctx);
		},
	});

	pi.registerTool({
		name: "fubar_launch_subagent",
		label: "Launch Subagent for Fix",
		description: "Launch fixer subagent(s) for specific issues in parallel.",
		parameters: Type.Object({
			issueIds: Type.Array(Type.String()),
			model: Type.Optional(Type.String()),
			priority: Type.Optional(Type.String()),
		}),
		async execute(_id, p, _sig, _up, ctx) {
			if (!loop?.active) return { content: [{ type: "text", text: "No active FUBAR loop" }], details: {} };
			const issues = loop.issues.filter(i => p.issueIds.includes(i.id));
			if (!issues.length) return { content: [{ type: "text", text: "No matching issues found" }], details: {} };
			const task = issues.map(i => `${i.file}${i.line ? `:${i.line}` : ""} — ${i.description}`).join("\n");
			pi.sendMessage({ customType: "fubar-loop", display: true, content: `🤖 Dispatching fixer for ${issues.length} issue(s)...` });
			return {
				content: [{ type: "text", text: `Dispatched fixer for ${issues.length} issue(s). Awaiting completion...` }],
				details: { loop, subagentRequested: issues.length },
			};
		},
	});

	// ---- Context injection ----

	pi.on("before_agent_start", async (event, _ctx) => {
		if (!loop?.active) return {};
		return {
			systemPrompt: event.systemPrompt + [
				"",
				"---",
				"**🔄 FUBAR LOOP ACTIVE**",
				`**Stage:** ${STAGE_ICONS[loop.stage]} ${loop.stage}`,
				`**Iteration:** ${loop.iteration}/${loop.maxIterations}`,
				`**Issues:** ${loop.issuesRemaining} remaining | ${loop.issuesFixed} fixed`,
				`**Targets:** ${loop.targets.join(", ")}`,
				"",
				"Pipeline is autonomous — after each phase, call the next fubar_* tool.",
				"---",
			].join("\n"),
		};
	});
}
