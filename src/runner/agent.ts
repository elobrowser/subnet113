/**
 * The reference agent. It is a fixture: same model, same prompt and same loop for every
 * agent layer, so that differences in the result come from the agent layer only.
 */
import type { ExecResult } from "./browser-command.ts";

export interface AgentUsage {
  modelCalls: number;
  inputTokens: number;
  outputTokens: number;
}

export interface AgentContext {
  instruction: string;
  startUrl: string;
  /** The agent layer's own usage guide (its SKILL.md), shown to the model. Throws if the agent layer ships none. */
  guide(): string;
  /** Aborted when the run's time limit passes. */
  signal: AbortSignal;
  /** Unique task-space name for this run. */
  spaceName: string;
  /** Run one script with the agent layer. Rejects once the run's time limit has passed. */
  exec(script: string): Promise<ExecResult>;
}

export interface Agent {
  run(context: AgentContext): Promise<AgentUsage>;
}

export interface ModelConfig {
  /** OpenAI-compatible endpoint, e.g. https://host/v1 */
  baseUrl: string;
  apiKey: string;
  model: string;
  maxRounds: number;
  /** Script output shown back to the model is cut to this many characters. */
  maxOutputChars: number;
}

export const SYSTEM_RULES = `You complete one task in a web browser by writing JavaScript that runs with the browser helpers described in the guide below.

Rules:
- Each reply is either exactly one fenced code block (\`\`\`js ... \`\`\`) holding a complete script, or the single word DONE when the task is finished. Nothing else.
- The script is run for you and its output is returned as the next message. Variables do not survive between scripts.
- Work in the task space named in the task. Use console.log for anything you need to read.
- Do exactly what the task says and stop where it says to stop.`;

interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

interface ChatResponse {
  choices?: Array<{ message?: { content?: string } }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

export function extractScript(reply: string): string | null {
  const match = reply.match(/```(?:js|javascript)?\s*\n([\s\S]*?)```/);
  return match ? (match[1] as string) : null;
}

export function createModelAgent(config: ModelConfig): Agent {
  return {
    async run(context) {
      const usage: AgentUsage = { modelCalls: 0, inputTokens: 0, outputTokens: 0 };
      const messages: ChatMessage[] = [
        { role: "system", content: `${SYSTEM_RULES}\n\n# Guide\n\n${context.guide()}` },
        {
          role: "user",
          content: `Task space name: ${context.spaceName}\nStart page: ${context.startUrl}\n\nTask: ${context.instruction}`,
        },
      ];
      for (let round = 0; round < config.maxRounds; round++) {
        const response = await fetch(`${config.baseUrl.replace(/\/$/, "")}/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${config.apiKey}` },
          body: JSON.stringify({ model: config.model, temperature: 0, messages }),
          signal: context.signal,
        });
        if (!response.ok) throw new Error(`model endpoint answered ${response.status}`);
        const body = (await response.json()) as ChatResponse;
        usage.modelCalls += 1;
        usage.inputTokens += body.usage?.prompt_tokens ?? 0;
        usage.outputTokens += body.usage?.completion_tokens ?? 0;
        const reply = body.choices?.[0]?.message?.content ?? "";
        messages.push({ role: "assistant", content: reply });
        const script = extractScript(reply);
        if (script === null) break;
        const result = await context.exec(script);
        const output = `${result.stdout}${result.stderr ? `\n[stderr]\n${result.stderr}` : ""}`.slice(0, config.maxOutputChars);
        messages.push({ role: "user", content: output || "(no output)" });
      }
      return usage;
    },
  };
}

/** An agent that runs fixed scripts and uses no model. For the screening stage and for tests. */
export function createScriptedAgent(scripts: (context: AgentContext) => string[]): Agent {
  return {
    async run(context) {
      for (const script of scripts(context)) await context.exec(script);
      return { modelCalls: 0, inputTokens: 0, outputTokens: 0 };
    },
  };
}
