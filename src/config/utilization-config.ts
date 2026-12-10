/**
 * Deployment settings of `get_utilization`, shared by the stdio and the Worker
 * configuration.
 *
 * Deliberately only the time zone: everything else the report needs -- who is
 * an employee, who may see the team, which absences are remote work -- is read
 * from Productive at runtime, so nothing org-specific has to be configured.
 */
import { z } from 'zod';

/** The same variable as it arrives in the Worker's env bindings. */
export interface UtilizationEnv {
  /** IANA time zone that decides "today" and `generated_at`. */
  PRODUCTIVE_TIMEZONE?: string;
}

export const DEFAULT_TIMEZONE = 'Europe/Zurich';

export const utilizationConfigShape = {
  PRODUCTIVE_TIMEZONE: z.string().optional(),
};
