/**
 * The shortest gap between two starts of a cron expression (Issue #2002).
 *
 * The runner's hard time limit defaults to twice this number: a job that is
 * still running when the NEXT tick would have started is already skipping
 * ticks, and one that outlives the tick after that is not slow, it is stuck.
 * The shortest gap (not the longest) is the right base for an irregular
 * expression such as `0 2,14 * * *`, because the shortest gap is where the
 * `flock -n` skips would begin.
 *
 * Pure, and it models exactly the expressions the schedule registry accepts
 * (`expressionSlots` refuses day/month/weekday restrictions).
 */
import { expressionSlots } from "./jobs-connection-budget";

const SECONDS_PER_MINUTE = 60;
const MINUTES_PER_DAY = 24 * 60;

export function minimumIntervalSeconds(expression: string): number {
  const minutes = expressionSlots(expression)
    .map((slot) => {
      const [hour = "0", minute = "0"] = slot.split(":");
      return Number(hour) * 60 + Number(minute);
    })
    .sort((a, b) => a - b);

  const first = minutes[0];
  const last = minutes[minutes.length - 1];

  if (first === undefined || last === undefined) {
    throw new Error(`"${expression}" never fires.`);
  }

  // One start per day: the gap is the whole day (wrap-around included).
  let gap = first + MINUTES_PER_DAY - last;
  for (let i = 1; i < minutes.length; i += 1) {
    gap = Math.min(gap, (minutes[i] as number) - (minutes[i - 1] as number));
  }

  return gap * SECONDS_PER_MINUTE;
}
