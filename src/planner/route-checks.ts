import type { LlmConfig, Route } from '../llm/config.ts';
import type { PlannerConfig } from './config.ts';

const PLANNER_ROLES = ['analyst', 'researcher', 'manager'] as const;

export function isClaudeRoute(route: Route | undefined): boolean {
  return !!route && (route.provider === 'claude-cli' || route.provider === 'anthropic-api' || route.family === 'anthropic');
}

export function isCodexRoute(route: Route | undefined): boolean {
  return !!route && (route.provider === 'codex-cli' || route.provider === 'openai');
}

export function isCodexPlanner(config: PlannerConfig, llmConfig?: LlmConfig): boolean {
  if (config.mode !== 'providers' || !llmConfig) return false;
  if (hasClaudePlannerRoute(config, llmConfig) !== null) return false;
  return PLANNER_ROLES.every(role => isCodexRoute(llmConfig.roles[role]));
}

export function hasClaudePlannerRoute(config: PlannerConfig, llmConfig?: LlmConfig): string | null {
  if (config.mode === 'claude-cli' || config.mode === 'claude-api') {
    return `Claude planner mode (${config.mode}) is refused for live trading`;
  }
  if (config.mode === 'providers') {
    if (!llmConfig) return 'Provider routes are missing for live planner';
    for (const role of PLANNER_ROLES) {
      const route = llmConfig.roles[role];
      if (isClaudeRoute(route)) return `Claude route (${route.provider}:${route.model}) is refused for live trading`;
      if (route?.provider === 'antigravity-cli') return 'Antigravity routes are forbidden in agent-trader';
    }
  }
  return null;
}
