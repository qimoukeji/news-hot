import { defineServerModule } from "@aihot/backend/modules";
import { queueEnabled } from "@aihot/backend/jobs/queue";
import type { ResetMonitorBackendDefinition } from "./backend/context.ts";
import { assertAlertCutoverComplete, assertScopeCutoverComplete, initializeAlertBaselines, sweepConfirmationResults } from "./backend/alert-events.ts";
import { sweepAlertDeliveries } from "./backend/alert-delivery.ts";
import { registerResetAlerts } from "./api/alerts.ts";
import { REVIEW_NOTIFICATION_JOB, alertsModule } from "./alerts-module.ts";
import { reconcileReviewNotificationSettings, sendReviewNotifications } from "./backend/review-notifications.ts";
import { reviewNotificationRuns } from "./backend/review-notification-runs.ts";

export function createAlertsServer(definitions: readonly ResetMonitorBackendDefinition[]) {
  return defineServerModule({
    name: alertsModule.name,
    http: app => {
      app.addHook("onReady", async () => {
        await assertScopeCutoverComplete();
        await assertAlertCutoverComplete();
        await initializeAlertBaselines(definitions);
      });
      registerResetAlerts(app, definitions);
    },
    admin: { runs: () => reviewNotificationRuns(definitions) },
    on: { workerStarting: async () => {
      await assertScopeCutoverComplete();
      await assertAlertCutoverComplete();
      await initializeAlertBaselines(definitions);
      await reconcileReviewNotificationSettings(queueEnabled(`cron.${REVIEW_NOTIFICATION_JOB}`) ? undefined : false);
    } },
    schedules: [
      { name: REVIEW_NOTIFICATION_JOB, cron: "* * * * *", retryLimit: 0, run: () => sendReviewNotifications(definitions) },
      { name: "reset-confirmations.check", cron: "* * * * *", retryLimit: 0, run: () => sweepConfirmationResults(definitions) },
      { name: "reset-alerts.deliver", cron: "* * * * *", retryLimit: 0, run: () => sweepAlertDeliveries(definitions) },
    ],
  });
}
