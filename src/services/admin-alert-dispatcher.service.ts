import { prisma } from "@/lib/db";
import {
  CRITICAL_ALERT_EVENTS, claimAdminAlert, finishAdminAlert,
  type AdminAlertClaim, type AdminAlertOutcome, type CriticalAlertEvent,
} from "@/services/admin-alert-registry.service";
import { sendTelegramConfirmationRequest } from "@/services/telegram/telegram-confirmation-transport.service";

const MAX_PER_RUN = 3;
const DESCRIPTIONS: Record<CriticalAlertEvent, string> = {
  LOCK_REVIEW_REQUIRED: "Результат запису в Google Sheets потребує перевірки.",
  LOCK_ORPHANED: "Виявлено блокування таблиці без відповідного завдання.",
  LOCK_OWNER_MISMATCH: "Власник блокування таблиці не відповідає завданню.",
  LOCK_STALE_HELD: "Блокування таблиці залишається активним понад допустимий час.",
  JOB_INVALID_CLAIM: "Некоректний стан захоплення завдання синхронізації.",
  TELEGRAM_DELIVERY_REVIEW: "Результат відправлення клієнтського повідомлення потребує перевірки.",
  TELEGRAM_STALE_SENDING: "Виявлено зависле відправлення клієнтського повідомлення.",
  NOVA_POSHTA_KEY_REJECTED: "API-ключ Нової пошти відхилено. Перевірте налаштування школи.",
  LOG_EXPORT_REVIEW_REQUIRED: "Експорт системного журналу потребує перевірки.",
};

type Config = { kind: "disabled" | "invalid" } | { kind: "enabled"; botToken: string; chatId: string; activatedAt: Date };
export function readAdminAlertConfig(env: Record<string, string | undefined>, now = Date.now()): Config {
  if (env.ADMIN_ALERTS_ENABLED !== "true") return { kind: "disabled" };
  const botToken = env.ADMIN_ALERT_BOT_TOKEN ?? "";
  const chatId = env.ADMIN_ALERT_CHAT_ID ?? "";
  const activation = env.ADMIN_ALERTS_START_AT ?? "";
  const activatedAt = new Date(activation);
  if (!/^\d{5,20}:[A-Za-z0-9_-]{20,128}$/.test(botToken) || !/^-?[1-9]\d{0,19}$/.test(chatId) ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(activation) ||
      !Number.isFinite(activatedAt.getTime()) || activatedAt.getTime() > now ||
      activatedAt.toISOString() !== (activation.includes(".") ? activation : activation.replace("Z", ".000Z"))) {
    return { kind: "invalid" };
  }
  return { kind: "enabled", botToken, chatId, activatedAt };
}

export function formatAdminAlert(claim: AdminAlertClaim): string {
  return ["⚠️ CERTIFICATION | КРИТИЧНА ПОМИЛКА", "",
    `Школа (ID): ${claim.schoolScope || "Уся система"}`,
    `Код: ${claim.event}`, DESCRIPTIONS[claim.event],
    `Інцидент: ${claim.incidentId}`, "Перевірте системний журнал. Автоматичне повторення невизначених операцій заборонено.",
  ].join("\n");
}

/** One candidate per scope. Exclude old observations and unresolved incidents before LIMIT. */
async function readCandidates(activatedAt: Date): Promise<{ id: string }[]> {
  return prisma.$queryRaw<{ id: string }[]>`
    WITH eligible AS (
      SELECT DISTINCT ON (l.event, COALESCE(l."schoolId", ''))
        l.id, l."createdAt", l.event, COALESCE(l."schoolId", '') AS scope,
        CASE WHEN a.status = 'retryable' THEN 0 ELSE 1 END AS priority
      FROM public."SystemLog" l
      LEFT JOIN public."AdminAlertIncident" a ON a.event = l.event
        AND a."schoolScope" = COALESCE(l."schoolId", '')
      WHERE l.level = 'critical' AND l."createdAt" >= ${activatedAt.toISOString()}::timestamptz
        AND l.event IN (SELECT jsonb_array_elements_text(${JSON.stringify(CRITICAL_ALERT_EVENTS)}::jsonb))
        AND (l."schoolId" IS NULL OR l."schoolId" ~ '^[A-Za-z0-9_-]{1,128}$')
        AND NOT EXISTS (SELECT 1 FROM public."AdminAlertIncident" paused
          WHERE paused.status = 'retryable' AND paused."nextAttemptAt" > clock_timestamp())
        AND (a.event IS NULL OR
          (a.status = 'retryable' AND a."firstObservedAt" >= ${activatedAt.toISOString()}::timestamptz
            AND a."nextAttemptAt" <= clock_timestamp() AND a."attemptCount" < 5)
          OR (a.status = 'resolved' AND l."createdAt" > a."resolvedAt"))
      ORDER BY l.event, COALESCE(l."schoolId", ''), l."createdAt", l.id
    ) SELECT id FROM eligible ORDER BY priority, "createdAt", id LIMIT ${MAX_PER_RUN}
  `;
}

export type AdminAlertDispatchStats = {
  status: "disabled" | "invalid" | "completed" | "rate_limited" | "review_required" | "infrastructure_error";
  attempted: number; sent: number; deferred: number; needsReview: number;
};

/** Not wired to Cron. No automatic incident resolution, no raw error logging. */
export async function dispatchAdminAlerts(
  env: Record<string, string | undefined> = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<AdminAlertDispatchStats> {
  const config = readAdminAlertConfig(env);
  const stats: AdminAlertDispatchStats = { status: "completed", attempted: 0, sent: 0, deferred: 0, needsReview: 0 };
  if (config.kind !== "enabled") return { ...stats, status: config.kind };
  try {
    const candidates = await readCandidates(config.activatedAt);
    for (const candidate of candidates.slice(0, MAX_PER_RUN)) {
      const claim = await claimAdminAlert(candidate.id);
      if (!claim) continue;
      stats.attempted++;
      const result = await sendTelegramConfirmationRequest(config.botToken, { chat_id: config.chatId, text: formatAdminAlert(claim) }, fetchImpl);
      const outcome: AdminAlertOutcome = result.kind === "sent" ? { kind: "sent" } :
        result.kind === "confirmed_rejection" ? { kind: "rate_limited", retryAt: result.retryAt } : { kind: "unknown" };
      const state = await finishAdminAlert(claim, outcome);
      if (!state) throw new Error("ADMIN_ALERT_OWNERSHIP_LOST");
      if (state.status === "sent") { stats.sent++; continue; }
      if (state.status === "retryable") { stats.deferred++; stats.status = "rate_limited"; }
      else { stats.needsReview++; stats.status = "review_required"; }
      // Stop the whole run after an uncertain response or a rate-limit rejection.
      break;
    }
  } catch {
    console.error("CERTIFICATION_ADMIN_ALERT_DISPATCH_FAILED");
    stats.status = "infrastructure_error";
  }
  return stats;
}
