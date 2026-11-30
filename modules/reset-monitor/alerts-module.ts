import { defineModule } from "@aihot/contracts/modules";

export const REVIEW_NOTIFICATION_JOB = "reset-review.notify";
export const alertsModule = defineModule({
  name: "reset-monitor",
  pages: [{ path: "reset-alerts/email/confirm", file: "web/alert-confirmation.tsx" }],
  apiPaths: [/^\/api\/reset-alerts(?:\/.*)?$/],
});
