/**
 * Deployment settings of `get_utilization`, shared by the stdio and the Worker
 * configuration.
 *
 * They hold what is specific to one organisation -- which absence type means a
 * public holiday, which services absences are still booked on, which roles see
 * the whole team -- so that none of it is hardcoded in this public package.
 * Every value is an id read from Productive, never a name.
 */
import { z } from 'zod';

/** The same variables as they arrive in the Worker's env bindings. */
export interface UtilizationEnv {
  /** Comma-separated event ids of the absence types that stand for public holidays. */
  PRODUCTIVE_HOLIDAY_EVENT_IDS?: string;
  /** Comma-separated service ids that absence time is still booked on as time entries. */
  PRODUCTIVE_ABSENCE_SERVICE_IDS?: string;
  /** Comma-separated Productive role ids that see every employee's row. */
  PRODUCTIVE_TEAM_VIEW_ROLE_IDS?: string;
  /** IANA time zone that decides "today" and `generated_at`. */
  PRODUCTIVE_TIMEZONE?: string;
}

export const DEFAULT_TIMEZONE = 'Europe/Zurich';

export const utilizationConfigShape = {
  PRODUCTIVE_HOLIDAY_EVENT_IDS: z.string().optional(),
  PRODUCTIVE_ABSENCE_SERVICE_IDS: z.string().optional(),
  PRODUCTIVE_TEAM_VIEW_ROLE_IDS: z.string().optional(),
  PRODUCTIVE_TIMEZONE: z.string().optional(),
};

/** `"1, 2,,3"` -> {"1","2","3"}; unset or blank -> empty set. */
export function parseIdList(raw: string | undefined): Set<string> {
  return new Set(
    (raw ?? '')
      .split(',')
      .map((id) => id.trim())
      .filter((id) => id !== ''),
  );
}
